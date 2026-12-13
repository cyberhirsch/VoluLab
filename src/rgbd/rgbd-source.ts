import { GSplatData, Quat } from 'playcanvas';

import { validateGSplatData } from '../io';
import type { Scene } from '../scene';
import type { FrameData, FrameSource } from '../sequence';
import type { Splat } from '../splat';
import { State } from '../splat-state';
import { backproject, gaussianProps, PointBuffer, VoxelFuser } from './backproject';
import { halves, PackedVideoReader } from './packed-video';
import { COLUMNS, rowsOf, type FrameBuffers, type FrameJob, type FrameResult } from './rgbd-frame-worker';
import type { RgbdPointsOp } from './rgbd-ops';
import { PackedFrameStream, reuseTransfer } from './rgbd-stream';
import type { RgbdFrame, RgbdReader } from './rgbd-types';

/**
 * Where an RGB-D import came from, kept whole for the project: the files
 * of a sequence, a zip, a packed video (and its metadata), a Record3D file.
 */
type RgbdOrigin =
    { kind: 'files', name: string, files: { name: string, data: Blob }[] } |
    { kind: 'zip', name: string, blob: Blob } |
    { kind: 'video', name: string, file: Blob, meta?: { name: string, data: Blob } } |
    { kind: 'r3d', name: string, blob: Blob };

/** what a points node's last frame came to, for its panel */
type RgbdFrameStats = {
    read: boolean;
    decodeMs: number;
    buildMs: number;
    gaussians: number;
    sampled: number;
    noDepth: number;
    clipped: number;
    edges: number;
    lowConfidence: number;
    minDepth: number;
    maxDepth: number;
};

const emptyStats = (): RgbdFrameStats => ({
    read: false, decodeMs: 0, buildMs: 0, gaussians: 0, sampled: 0, noDepth: 0, clipped: 0, edges: 0, lowConfidence: 0, minDepth: 0, maxDepth: 0
});

/** how many decoded frames are kept, the one shown and the ones around it */
const CACHE_FRAMES = 4;

/**
 * A points node's object as a frame source. In frames mode each frame of
 * the timeline is the recording's frame, back-projected on demand from a
 * small cache of decoded frames (the next is decoded ahead), so a long
 * recording never sits in memory whole. In fused mode it is one frame:
 * every n-th frame placed by its pose and merged in a voxel grid.
 *
 * It plays beside whatever else the scene has (`beside`). What it reads
 * is what is wired into the node (rgbd-ops.ts); a new wire or setting
 * makes a new reader (`refresh`) and the object is made again
 * (`sequence.reload`).
 */
class RgbdFrameSource implements FrameSource {
    readonly beside = true;
    readonly op: RgbdPointsOp;
    reader: RgbdReader | null;
    name: string;

    /**
     * The last frame: decode and conversion times, ms, what it kept and
     * what it dropped, and why. `read` is false until a frame is in.
     */
    stats: RgbdFrameStats = emptyStats();
    /** fused mode: how far the fuse is, 0..1, while it runs */
    progress: number | null = null;
    /** why the last frame did not come in; null when it did */
    error: string | null = null;
    /**
     * Called when what the panel shows of it changes in kind: the first
     * frame in, a frame failing or coming back, a frame with nothing in
     * it. Not for every frame, so playing does not rebuild the panel.
     */
    onChange: (() => void) | null = null;
    private shown = '';

    private scene: Scene;
    private rotation = new Quat().setFromEulerAngles(0, 0, 180);
    private cache = new Map<number, Promise<RgbdFrame>>();
    private fused: { key: string, points: PointBuffer } | null = null;
    private destroyed = false;
    private epoch = 0;

    // real-time playback of a packed video (rgbd-stream.ts): the decoder
    // and workers, the frames asked for, buffers to write the next into,
    // and the object it plays into in place
    private stream: Promise<PackedFrameStream | null> | null = null;
    private streamFile: Blob | null = null;
    private results = new Map<number, Promise<FrameResult>>();
    // the frames asked for that are in
    private ready = new Set<number>();
    private spare: FrameBuffers[] = [];
    private inPlace: { splat: Splat, asset: unknown, rows: number, texWidth: number, texHeight: number } | null = null;
    private lastShown = -1;
    private nextId = 1;
    /** the object's columns are of an earlier frame (played without them): read again on stop */
    columnsStale = false;
    /** what real-time playback took, for the panel and for measuring: ms, and frames shown */
    perf = { waitMs: 0, readMs: 0, depthMs: 0, rowsMs: 0, swapMs: 0, workers: 0, shown: 0 };

    constructor(scene: Scene, op: RgbdPointsOp, name: string) {
        this.scene = scene;
        this.op = op;
        this.name = name;
        this.reader = op.reader();
    }

    get settings() {
        return this.op.settings;
    }

    get frameCount() {
        return this.settings.mode === 'fused' || !this.reader ? 1 : this.reader.info.frameCount;
    }

    /** the wires or an upstream setting changed: read anew */
    refresh() {
        this.reader?.destroy();
        this.reader = this.op.reader();
        this.cache.clear();
        this.fused = null;
        this.epoch++;
        this.forgetResults();
    }

    // ---- real time --------------------------------------------------------

    /**
     * Played through the decoder and the workers: a packed video in frames
     * mode, its colour and cameras its own (wired otherwise - colour from
     * another node, cameras from a pose node - it goes the way above).
     */
    private get streamable() {
        const op = this.op, d = op.depthOp;
        return this.settings.mode === 'frames' && !!this.reader && d?.reader instanceof PackedVideoReader &&
            d.origin.kind === 'video' && op.rgbOp === d && (!op.camerasOp || op.camerasOp === d);
    }

    private streamFor(): Promise<PackedFrameStream | null> {
        const d = this.op.depthOp;
        const file = d.origin.kind === 'video' ? d.origin.file : null;
        if (this.stream && this.streamFile === file) return this.stream;
        this.stream?.then(s => s?.destroy());
        this.streamFile = file;
        const info = this.reader.info;
        this.stream = PackedFrameStream.open(file, info.fps, info.frameCount).catch((): null => null);
        return this.stream;
    }

    // a result nobody will show, or one let go of: its buffers write a
    // later frame (a frame's worth is tens of MB; allocating it anew each
    // time costs the worker the zeroing and the tab the garbage)
    private recycle(buffers: FrameBuffers | null | undefined) {
        if (buffers && buffers.color.length && this.spare.length < 4) this.spare.push(buffers);
    }

    private forgetResults() {
        this.results.forEach(p => p.then(r => this.recycle(r.buffers), (): void => undefined));
        this.results.clear();
        this.ready.clear();
        this.lastShown = -1;
        this.stream?.then(s => s?.drop(() => false));
    }

    /** the job for a decoded frame: how it is packed, turned and turned into gaussians */
    private jobFor(frame: VideoFrame, rotation: number, fullWidth: number, fullHeight: number, reuse?: FrameBuffers): FrameJob {
        const s = this.settings;
        const p = this.op.depthOp.packing;
        const k = this.reader.info.intrinsics;
        const { w, h, depth, color } = halves(p.layout, fullWidth, fullHeight);
        const turned = p.rotate === 90 || p.rotate === 270;
        const rows = rowsOf(turned ? h : w, turned ? w : h, Math.max(1, Math.round(s.stride)));
        const fits = this.inPlace?.rows === rows;
        // the columns only where something reads them now (rgbd-frame-worker.ts)
        const events = this.scene.events;
        const columns = !fits || !events.invoke('timeline.playing') || !!events.invoke('edit.standsOn', this.op.output);
        return {
            id: this.nextId++,
            frame,
            rotation,
            fullWidth,
            fullHeight,
            depthAt: depth as [number, number],
            colorAt: color as [number, number],
            width: w,
            height: h,
            encoding: p.encoding,
            rangeNear: p.rangeNear,
            rangeFar: p.rangeFar,
            rotate: p.rotate,
            flip: p.flip,
            fx: k.fx,
            fy: k.fy,
            cx: k.cx,
            cy: k.cy,
            stride: s.stride,
            near: s.near,
            far: s.far,
            edge: s.edge,
            shape: s.shape,
            size: s.size,
            texWidth: fits ? this.inPlace.texWidth : 0,
            texHeight: fits ? this.inPlace.texHeight : 0,
            deleted: State.deleted,
            columns,
            ...(fits && reuse ? { reuse } : {})
        };
    }

    private request(stream: PackedFrameStream, index: number) {
        let result = this.results.get(index);
        if (result) return result;
        const reuse = this.spare.pop();
        let handed = false;
        result = stream.frame(index, (frame, rotation, fullWidth, fullHeight) => {
            handed = true;
            const job = this.jobFor(frame, rotation, fullWidth, fullHeight, reuse);
            return { job, transfer: job.reuse ? reuseTransfer(job.reuse) : [] };
        });
        const mine = result;
        result.then(() => {
            if (this.results.get(index) === mine) this.ready.add(index);
        }, () => {
            if (!handed) this.recycle(reuse);
            if (this.results.get(index) === mine) this.results.delete(index);
        });
        this.results.set(index, result);
        return result;
    }

    // let go of the frames asked for that `keep` does not want
    private release(stream: PackedFrameStream, keep: (index: number) => boolean) {
        this.results.forEach((p, i) => {
            if (keep(i)) return;
            this.results.delete(i);
            this.ready.delete(i);
            p.then(r => this.recycle(r.buffers), (): void => undefined);
        });
        stream.drop(i => this.results.has(i));
    }

    /**
     * Which frame to show for the playhead at `target`, with the frames
     * after it asked for. Scrubbing or stepping, it is `target` itself.
     * Playing, the decoder only walks forward (going back means seeking
     * to a key frame): frames are asked for from the playhead on, as many
     * as there are workers and at the pace the playhead has been taking
     * between frames shown, and the newest one in that is not past the
     * playhead is shown, or else the first to come in. A frame that would
     * be late is dropped; the timeline never waits.
     */
    private pick(stream: PackedFrameStream, target: number) {
        const playing = !!this.scene.events.invoke('timeline.playing');
        if (!playing || this.lastShown < 0 || target < this.lastShown) {
            this.release(stream, i => i === target);
            this.request(stream, target);
            return target;
        }
        const step = Math.max(1, Math.min(8, target - this.lastShown));
        const from = Math.max(target, stream.position);
        const count = this.reader.info.frameCount;
        for (let k = 0; k <= stream.workers; k++) {
            const i = from + k * step;
            if (i < count) this.request(stream, i);
        }
        let chosen = -1;
        this.ready.forEach((i) => {
            if (i <= target && i > chosen) chosen = i;
        });
        if (chosen < 0) {
            // nothing in yet: the one asked for first comes in first
            chosen = Infinity;
            this.results.forEach((_, i) => {
                if (i > this.lastShown && i < chosen) chosen = i;
            });
        }
        if (!Number.isFinite(chosen)) {
            this.request(stream, target);
            chosen = target;
        }
        // what lies behind it will not be shown
        this.release(stream, i => i >= chosen);
        return chosen;
    }

    /**
     * Show frame `index` in `splat` through the workers, in place: the
     * first frame at a size makes the object's data once (replaceData),
     * every later one only swaps rows in (Splat.swapRows). False where
     * this recording does not play this way (the sequence then reads the
     * frame the other way, getFrame).
     */
    async playInto(splat: Splat, index: number, alive: () => boolean): Promise<boolean> {
        if (!this.streamable) return false;
        const stream = await this.streamFor();
        if (!stream || !this.streamable) return false;
        const epoch = this.epoch;
        const t0 = performance.now();
        let result: FrameResult;
        let shown: number;
        try {
            shown = this.pick(stream, index);
            result = await this.results.get(shown);
        } catch (error) {
            this.failed(error);
            throw error;
        } finally {
            this.results.delete(shown);
            this.ready.delete(shown);
        }
        const t1 = performance.now();
        if (!alive() || epoch !== this.epoch) {
            this.recycle(result.buffers);
            return true;
        }
        const b = result.buffers;
        const hasColumns = b.columns.length === COLUMNS.length;
        const columns = new Map(hasColumns ? COLUMNS.map((name, i) => [name, b.columns[i]]) : []);
        const at = this.inPlace;
        if (at && at.splat === splat && at.asset === splat.asset && at.rows === result.rows && b.color.length) {
            const old = splat.swapRows({ ...b, columns, mapping: result.mapping, sortCenters: result.sortCenters, bound: result.bound });
            this.columnsStale = !hasColumns || shown !== index;
            this.recycle({
                color: old.color,
                transformA: old.transformA,
                transformB: old.transformB,
                centers: old.centers,
                state: b.state,
                columns: hasColumns ? COLUMNS.map(n => old.columns.get(n)) : []
            });
        } else {
            // the first frame at this size: the object's data made from the
            // columns once, then its empty rows deleted and the sort told
            const data = new GSplatData([{
                name: 'vertex',
                count: result.rows,
                properties: COLUMNS.map((name, i) => ({ type: 'float', name, storage: b.columns[i], byteSize: 4 }))
            }]);
            const asset = this.scene.assetLoader.createGSplatAsset(data, this.name);
            await splat.replaceData(asset);
            splat.swapRows({ centers: b.centers, columns: new Map(), state: b.state, mapping: result.mapping, sortCenters: result.sortCenters, bound: result.bound });
            const size = (asset.resource as any).textureDimensions;
            this.inPlace = { splat, asset, rows: result.rows, texWidth: size.x, texHeight: size.y };
            this.columnsStale = false;
        }
        const t2 = performance.now();
        this.lastShown = shown;
        const st = result.stats;
        this.stats = {
            read: true,
            decodeMs: result.readMs + result.depthMs,
            buildMs: result.rowsMs,
            gaussians: result.kept,
            sampled: st.sampled,
            noDepth: st.noDepth,
            clipped: st.clipped,
            edges: st.edges,
            lowConfidence: 0,
            minDepth: st.minDepth,
            maxDepth: st.maxDepth
        };
        this.perf = {
            waitMs: t1 - t0,
            readMs: result.readMs,
            depthMs: result.depthMs,
            rowsMs: result.rowsMs,
            swapMs: t2 - t1,
            workers: stream.workers,
            shown: this.perf.shown + 1
        };
        this.error = null;
        this.changed();
        return true;
    }

    /** a decoded frame, from the cache or read now; the cache keeps the newest few */
    readFrame(index: number): Promise<RgbdFrame> {
        let frame = this.cache.get(index);
        if (frame) {
            // most recently used last
            this.cache.delete(index);
        } else {
            frame = this.reader.readFrame(index);
            frame.catch(() => this.cache.delete(index));
        }
        this.cache.set(index, frame);
        while (this.cache.size > CACHE_FRAMES) {
            this.cache.delete(this.cache.keys().next().value);
        }
        return frame;
    }

    private asset(points: PointBuffer) {
        const { count, props } = gaussianProps(points);
        const gsplatData = new GSplatData([{
            name: 'vertex',
            count,
            properties: [...props.entries()].map(([name, storage]) => ({ type: 'float', name, storage, byteSize: 4 }))
        }]);
        validateGSplatData(gsplatData);
        return this.scene.assetLoader.createGSplatAsset(gsplatData, this.name);
    }

    /** one frame's gaussians */
    async framePoints(index: number) {
        const t0 = performance.now();
        const frame = await this.readFrame(index);
        const t1 = performance.now();
        // decode the next one while this one is shown
        if (index + 1 < this.reader.info.frameCount) this.readFrame(index + 1).catch((): void => undefined);
        const points = new PointBuffer();
        const result = backproject(frame, this.reader.info.intrinsics, this.settings, points);
        this.stats = {
            ...result,
            read: true,
            decodeMs: t1 - t0,
            buildMs: performance.now() - t1,
            gaussians: points.count,
            minDepth: Number.isFinite(result.minDepth) ? result.minDepth : 0
        };
        return points;
    }

    /** the fused cloud of every n-th frame, worked out once per setting */
    async fusedPoints() {
        const s = this.settings;
        const key = JSON.stringify([this.epoch, s.stride, s.near, s.far, s.shape, s.size, s.edge, s.confidence, s.voxel, s.every, s.usePoses]);
        if (this.fused?.key === key) return this.fused.points;
        const t0 = performance.now();
        const fuser = new VoxelFuser(s.voxel);
        const reader = this.reader;
        const total = reader.info.frameCount;
        const step = Math.max(1, s.every);
        for (let i = 0; i < total && !this.destroyed && reader === this.reader; i += step) {
            this.progress = i / total;
            // read directly: the frames of a fuse would only crowd the cache
            const frame = await reader.readFrame(i);
            const points = new PointBuffer();
            backproject(frame, reader.info.intrinsics, s, points, true);
            fuser.add(points);
        }
        this.progress = null;
        const points = fuser.build(s.size);
        this.stats = { ...emptyStats(), read: true, decodeMs: performance.now() - t0, gaussians: points.count };
        this.fused = { key, points };
        return points;
    }

    async getFrame(index: number): Promise<FrameData> {
        try {
            // nothing wired into depth: an empty object, waiting for a wire
            const points = !this.reader ? new PointBuffer() :
                (this.settings.mode === 'fused' ? await this.fusedPoints() : await this.framePoints(index));
            const data = { asset: this.asset(points), rotation: this.rotation };
            this.error = null;
            this.changed();
            return data;
        } catch (error) {
            this.progress = null;
            this.failed(error);
            throw error;
        }
    }

    /** a frame did not come in, or could not be shown: said in the panel, not only the console */
    failed(error: unknown) {
        this.error = String((error as Error)?.message ?? error) || 'error';
        this.changed();
    }

    // tell the panel when what it shows changes in kind
    private changed() {
        const s = this.stats;
        const shown = JSON.stringify([this.error, !!this.reader, s.read, s.gaussians > 0, s.maxDepth > 0]);
        if (shown === this.shown) return;
        this.shown = shown;
        this.onChange?.();
    }

    destroy() {
        this.destroyed = true;
        this.forgetResults();
        this.stream?.then(s => s?.destroy());
        this.stream = null;
        this.cache.clear();
        this.fused = null;
        this.reader?.destroy();
    }
}

export { RgbdFrameSource, type RgbdFrameStats, type RgbdOrigin };
