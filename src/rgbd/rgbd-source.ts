import { GSplatData, Quat } from 'playcanvas';

import { validateGSplatData } from '../io';
import type { Scene } from '../scene';
import type { FrameData, FrameSource } from '../sequence';
import { backproject, gaussianProps, PointBuffer, VoxelFuser } from './backproject';
import type { RgbdPointsOp } from './rgbd-ops';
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
        this.cache.clear();
        this.fused = null;
        this.reader?.destroy();
    }
}

export { RgbdFrameSource, type RgbdFrameStats, type RgbdOrigin };
