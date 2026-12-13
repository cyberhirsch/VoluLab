import { Asset, GSplatData, Quat } from 'playcanvas';

import { Events } from '../events';
import { validateGSplatData } from '../io';
import type { MotionLayout } from '../motion-sort';
import { Scene } from '../scene';
import { FrameData, FrameSource } from '../sequence';
import type { Splat, SplatMotion } from '../splat';
import { GsvStream, Span } from './gsv-stream';

/**
 * A GSV played by time window (gsv-stream.ts) rather than loaded whole: a
 * FrameSource played on the GPU like TghFrameSource, whose object holds
 * the resident span only and is given the next one as the playhead moves.
 *
 * The object's rows are the span's, so they change at every swap; the
 * row a gaussian has is not stable. What works on that:
 *
 * - playback, scrubbing, seeking, reverse and the time nodes (they act on
 *   the time the object is shown at, which is what drives the stream);
 * - what acts on the object as a whole: its transform, the motion scale
 *   and blur nodes, the camera and the render;
 * - the bounds, focus and the debug views, of the resident rows.
 *
 * Everything that keeps rows - selections, deletions, the looks, measure,
 * relight, the inspect nodes, exports and the project - would hold the
 * rows of one span and apply them to another's. Those are refused on a
 * streamed object, with the offer to load the model whole (editHistory's
 * gate, `stream.loadWhole`), rather than left to act on the wrong
 * gaussians.
 */

// how the resident set is going, for the timeline: which span of normalised
// time is in, whether the playhead is outside it, and how far a load is
type StreamState = {
    splat: Splat;
    // the normalised time the resident span covers
    from: number;
    to: number;
    buffering: boolean;
    // the span being read, 0..1, or null when none is
    progress: number | null;
};

const MB = 1024 * 1024;

/**
 * The memory budget a streamed model's resident span may take, in MB, when
 * none is set: a quarter of what the device says it has (navigator.
 * deviceMemory, which browsers cap at 8 GB), between 512 MB and 2 GB.
 */
const defaultBudgetMB = () => {
    const gb = (navigator as any).deviceMemory as number | undefined;
    return Math.round(Math.min(2048, Math.max(512, ((gb ?? 8) * 1024) / 4)));
};

class GsvStreamSource implements FrameSource {
    readonly stream: GsvStream;
    readonly name: string;
    // the file read, for loading the model whole when an edit needs it
    readonly blob: Blob | null;
    readonly url: string | null;

    private frames: number;
    private scene: Scene;
    private events: Events;
    private rotation: Quat;

    private splat: Splat | null = null;
    private current: Span | null = null;
    // the span wanted next, and whether one is being built
    private wanted: number | null = null;
    private busy = false;
    private time = 0;
    private buffering = false;
    private progress: number | null = null;
    private destroyed = false;

    constructor(stream: GsvStream, frameCount: number, scene: Scene, events: Events, name: string, origin: { blob?: Blob, url?: string }) {
        this.stream = stream;
        this.frames = Math.max(1, Math.floor(frameCount));
        this.scene = scene;
        this.events = events;
        this.name = name;
        this.blob = origin.blob ?? null;
        this.url = origin.url ?? null;
        this.rotation = stream.meta.space?.up === 'z' ?
            new Quat().setFromEulerAngles(-90, 0, 0) :
            new Quat().setFromEulerAngles(0, 0, 180);
    }

    get frameCount() {
        return this.frames;
    }

    /** The first span: the one frame `index` is in. */
    async getFrame(index: number): Promise<FrameData> {
        const k = this.stream.spanAt(index / this.frames);
        this.time = index / this.frames;
        const span = await this.stream.buildSpan(k, null, () => this.destroyed, (done, total) => {
            this.events.fire('progressUpdate', { text: `${Math.round(done / 1e5) / 10}M / ${Math.round(total / 1e5) / 10}M`, progress: 100 * done / Math.max(1, total) });
        });
        if (!span) throw new Error('GSV stream closed');
        this.current = span;
        return { asset: this.assetOf(span), rotation: this.rotation };
    }

    showFrame(splat: Splat, index: number) {
        if (this.splat !== splat) {
            this.splat = splat;
            splat.stream = this;
        }
        if (!splat.motion && this.current) {
            splat.setMotion(this.motionOf(this.current));
        }
        // through the object's time nodes; they call seek with the model's time
        splat.showFrame(index, this.frames);
        this.fireState();
    }

    /**
     * The object shows normalised time t: the span it is in is made
     * resident, and the one after it (before it, playing backwards) read
     * ahead once the playhead is in the second window of the span.
     */
    seek(t: number) {
        if (this.destroyed) return;
        const backwards = t < this.time;
        this.time = t;
        const { stream } = this;
        const cur = this.current;
        const covered = !!cur && t >= cur.from && t < cur.to;
        const at = stream.spanAt(t);
        let target: number | null = null;
        if (!covered) {
            // playing backwards, the span that has t in its second window
            target = backwards ? Math.max(0, at - 1) : at;
        } else if (!backwards && at === cur.k + 1) {
            target = at;
        } else if (backwards && at === cur.k && cur.k > 0 && t < cur.from + stream.W) {
            target = cur.k - 1;
        }
        if (this.buffering !== !covered) {
            this.buffering = !covered;
            this.fireState();
        }
        if (target !== null && target !== cur?.k) {
            this.wanted = target;
            if (!this.busy) this.pump();
        }
    }

    // build the wanted span, swap it in, and go on while another is wanted
    private async pump() {
        this.busy = true;
        try {
            while (!this.destroyed && this.wanted !== null && this.wanted !== this.current?.k) {
                const k = this.wanted;
                this.progress = 0;
                this.fireState();
                let shown = 0;
                const span = await this.stream.buildSpan(k, this.current, () => this.destroyed || this.wanted !== k, (done, total) => {
                    this.progress = done / Math.max(1, total);
                    // the timeline redraws for it: a few times a second is enough
                    if (performance.now() - shown > 200) {
                        shown = performance.now();
                        this.fireState();
                    }
                });
                if (!span || this.destroyed) continue;
                const splat = this.splat;
                if (splat?.scene) {
                    await splat.replaceData(this.assetOf(span), this.motionOf(span));
                    // nothing stood on the old rows that has to run again
                    this.events.fire('splat.settled', splat);
                }
                this.current = span;
                if (this.wanted === k) this.wanted = null;
                this.progress = null;
                // the playhead may have moved on meanwhile
                this.seek(this.time);
                this.fireState();
            }
        } catch (error) {
            console.error(error);
            this.events.fire('stream.error', this, error);
        } finally {
            this.busy = false;
            this.progress = null;
            this.fireState();
        }
    }

    private fireState() {
        if (!this.splat || !this.current) return;
        const state: StreamState = {
            splat: this.splat,
            from: Math.max(0, this.current.from),
            to: Math.min(1, this.current.to),
            buffering: this.buffering,
            progress: this.progress
        };
        this.events.fire('stream.state', state);
    }

    /** Whether the playhead is outside the resident span (playback holds while it is). */
    get isBuffering() {
        return this.buffering;
    }

    private assetOf(span: Span): Asset {
        let count = span.rows;
        const props = new Map(span.columns);
        if (count === 0) {
            // nothing resident still needs valid data: one transparent point
            count = 1;
            props.forEach((_, key) => props.set(key, new Float32Array(1)));
            ['opacity', 'scale_0', 'scale_1', 'scale_2'].forEach(key => props.get(key).fill(-20));
            props.get('rot_0').fill(1);
        }
        const gsplatData = new GSplatData([{
            name: 'vertex',
            count,
            properties: [...props.entries()].map(([name, storage]) => ({ type: 'float', name, storage, byteSize: 4 }))
        }]);
        validateGSplatData(gsplatData);
        return this.scene.assetLoader.createGSplatAsset(gsplatData, this.name);
    }

    // the span's motion: the resident blocks as the sort worker's layout
    private motionOf(span: Span): SplatMotion {
        const { levels } = this.stream;
        const range = (start: number, count: number) => {
            const rows = new Uint32Array(count);
            for (let i = 0; i < count; i++) rows[i] = start + i;
            return rows;
        };
        // one block per (level, segment); the static set and the global
        // blocks are all of level -1, first in the span
        const bySegment = new Map<string, { level: number, segment: number, parts: [number, number][] }>();
        for (const unit of span.units) {
            if (unit.level < 0 || unit.count === 0) continue;
            const key = `${unit.level}:${unit.segment}`;
            const entry = bySegment.get(key) ?? { level: unit.level, segment: unit.segment, parts: [] };
            entry.parts.push([span.offsets.get(unit.key), unit.count]);
            bySegment.set(key, entry);
        }
        const blocks: MotionLayout['blocks'] = [];
        if (span.numAlways > 0) {
            blocks.push({ level: -1, segment: 0, rows: range(0, span.numAlways) });
        }
        for (const { level, segment, parts } of bySegment.values()) {
            const rows = new Uint32Array(parts.reduce((sum, [, c]) => sum + c, 0));
            let o = 0;
            for (const [start, count] of parts) {
                rows.set(range(start, count), o);
                o += count;
            }
            blocks.push({ level, segment, rows });
        }
        const layout: MotionLayout = { levels, blocks };

        // the active set, as TghFrameSource keeps it: the same array while
        // the set is the same
        let last: { key: string, rows: Uint32Array } | null = null;
        const activeAt = (t: number) => {
            const key = Array.from(levels, len => Math.floor(t / len)).join(',');
            if (last?.key !== key) {
                const pieces = blocks.filter(b => b.level < 0 || Math.floor(t / levels[b.level]) === b.segment);
                const rows = new Uint32Array(pieces.reduce((sum, b) => sum + b.rows.length, 0));
                let o = 0;
                for (const b of pieces) {
                    rows.set(b.rows, o);
                    o += b.rows.length;
                }
                last = { key, rows };
            }
            return last.rows;
        };

        let hierarchy: { level: Int8Array, still: Uint8Array } | null = null;
        return {
            velocityTime: span.velocityTime,
            falloff: span.falloff,
            activeAt,
            layout: () => layout,
            hierarchy: () => {
                if (!hierarchy) {
                    const level = new Int8Array(span.rows);
                    const still = new Uint8Array(span.rows);
                    for (const unit of span.units) {
                        const at = span.offsets.get(unit.key);
                        level.fill(unit.level, at, at + unit.count);
                        if (unit.isStatic) still.fill(1, at, at + unit.count);
                    }
                    hierarchy = { level, still };
                }
                return hierarchy;
            }
        };
    }

    /** Resident rows and the bytes they take, for the info panels. */
    get resident() {
        return { rows: this.current?.rows ?? 0, bytes: (this.current?.rows ?? 0) * this.stream.bytesPerRow };
    }

    destroy() {
        this.destroyed = true;
        if (this.splat?.stream === this) this.splat.stream = null;
        this.splat = null;
        this.current = null;
    }
}

export { GsvStreamSource, defaultBudgetMB, MB, type StreamState };
