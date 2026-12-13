import { Asset, GSplatData, Quat } from 'playcanvas';

import { Events } from '../events';
import { validateGSplatData } from '../io';
import type { MotionLayout } from '../motion-sort';
import { Scene } from '../scene';
import { FrameData, FrameSource } from '../sequence';
import type { Splat, SplatMotion } from '../splat';
import { columnNames, GsvStream, StreamUnit } from './gsv-stream';

/**
 * A GSV played by time window (gsv-stream.ts) rather than loaded whole: a
 * FrameSource played on the GPU like TghFrameSource, whose object holds
 * the resident span only.
 *
 * The object's data is built once, as large as the largest span, and its
 * rows are slots: each block in the span holds some of them. When the span
 * moves on, the blocks that left it give their slots back, and the blocks
 * that came in are read, converted and written into free slots - the
 * columns, the motion, and the GPU textures of those rows only
 * (Splat.updateStreamedRows). The sort worker is given the new layout,
 * which says which slots each block holds. Nothing else is copied or
 * rebuilt, so a swap costs about what its new rows cost, and memory stays
 * one span.
 *
 * The row a gaussian has is therefore not stable. What works on that:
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
 * streamed object, with the offer to load the model whole (stream-gate.ts,
 * `stream.loadWhole`), rather than left to act on the wrong gaussians.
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
 * none is set: an eighth of what the device says it has (navigator.
 * deviceMemory, which browsers cap at 8 GB), between 512 MB and 1 GB. The
 * span's rows are held more than once besides (GPU textures and the
 * engine's copies of them, the sort workers), so the tab takes a few times
 * the budget.
 */
const defaultBudgetMB = () => {
    const gb = (navigator as any).deviceMemory as number | undefined;
    return Math.round(Math.min(1024, Math.max(512, ((gb ?? 8) * 1024) / 8)));
};

type Ranges = [number, number][];

/** What is resident: the slots each unit holds, and the free ones. */
type Resident = {
    k: number;
    from: number;
    to: number;
    capacity: number;
    // the units in, by key, and the slot ranges each holds
    units: Map<string, StreamUnit>;
    slots: Map<string, Ranges>;
    free: Ranges;
    // the data's own columns (the GSplatData's storage), and the motion
    columns: Map<string, Float32Array>;
    velocityTime: Float32Array;
    falloff: Float32Array;
};

// take `count` slots from the free ranges, first fit, splitting as needed
const takeSlots = (free: Ranges, count: number): Ranges => {
    const out: Ranges = [];
    while (count > 0) {
        const range = free[0];
        if (!range) throw new Error('GSV stream: no free rows left in the resident set');
        const n = Math.min(count, range[1]);
        out.push([range[0], n]);
        if (n === range[1]) free.shift(); else free[0] = [range[0] + n, range[1] - n];
        count -= n;
    }
    return out;
};

// give slots back, keeping the free list sorted and merged
const giveSlots = (free: Ranges, ranges: Ranges) => {
    free.push(...ranges);
    free.sort((a, b) => a[0] - b[0]);
    for (let i = free.length - 1; i > 0; i--) {
        if (free[i - 1][0] + free[i - 1][1] === free[i][0]) {
            free[i - 1] = [free[i - 1][0], free[i - 1][1] + free[i][1]];
            free.splice(i, 1);
        }
    }
};

const rowsOf = (ranges: Ranges) => {
    const rows = new Uint32Array(ranges.reduce((sum, [, c]) => sum + c, 0));
    let o = 0;
    for (const [start, count] of ranges) {
        for (let i = 0; i < count; i++) rows[o++] = start + i;
    }
    return rows;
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
    private resident: Resident | null = null;
    // the span wanted next, and whether one is being read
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

    /** The first span, the one frame `index` is in, in data as large as the largest. */
    async getFrame(index: number): Promise<FrameData> {
        const k = this.stream.spanAt(index / this.frames);
        this.time = index / this.frames;
        const span = await this.stream.buildSpan(k, this.stream.spanRows, () => this.destroyed, (done, total) => {
            this.events.fire('progressUpdate', { text: `${Math.round(done / 1e5) / 10}M / ${Math.round(total / 1e5) / 10}M`, progress: 100 * done / Math.max(1, total) });
        });
        if (!span) throw new Error('GSV stream closed');
        const capacity = span.falloff.length;
        this.resident = {
            k,
            from: span.from,
            to: span.to,
            capacity,
            units: new Map(span.units.map(u => [u.key, u])),
            slots: new Map<string, Ranges>(span.units.map(u => [u.key, [[span.offsets.get(u.key), u.count]]])),
            free: span.rows < capacity ? [[span.rows, capacity - span.rows]] : [],
            columns: span.columns,
            velocityTime: span.velocityTime,
            falloff: span.falloff
        };
        return { asset: this.assetOf(this.resident), rotation: this.rotation };
    }

    showFrame(splat: Splat, index: number) {
        if (this.splat !== splat) {
            this.splat = splat;
            splat.stream = this;
        }
        if (!splat.motion && this.resident) {
            splat.setMotion(this.motionOf(this.resident));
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
        const cur = this.resident;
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

    // read the wanted span's new blocks, put them in, and go on while another is wanted
    private async pump() {
        this.busy = true;
        try {
            while (!this.destroyed && this.resident && this.wanted !== null && this.wanted !== this.resident.k) {
                const k = this.wanted;
                const want = this.stream.unitsOf(k);
                const add = want.filter(u => !this.resident.units.has(u.key));
                this.progress = 0;
                this.fireState();
                let shown = 0;
                const read = await this.stream.readUnits(add, () => this.destroyed || this.wanted !== k, (done, total) => {
                    this.progress = done / Math.max(1, total);
                    // the timeline redraws for it: a few times a second is enough
                    if (performance.now() - shown > 200) {
                        shown = performance.now();
                        this.fireState();
                    }
                });
                if (!read || this.destroyed) continue;
                this.apply(k, want, read);
                if (this.wanted === k) this.wanted = null;
                this.progress = null;
                // the playhead may have moved on meanwhile
                this.seek(this.time);
                this.fireState();
                // let a frame draw between two swaps
                await new Promise((resolve) => {
                    setTimeout(resolve, 0);
                });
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

    // span k in place of the resident one: units that left give their
    // slots back, the units read take free ones
    private apply(k: number, want: StreamUnit[], read: Map<string, { columns: Float32Array[], velocityTime: Float32Array, falloff: Float32Array }>) {
        const r = this.resident;
        const wanted = new Set(want.map(u => u.key));
        for (const [key, ranges] of [...r.slots]) {
            if (!wanted.has(key)) {
                giveSlots(r.free, ranges);
                r.slots.delete(key);
                r.units.delete(key);
            }
        }
        const columns = columnNames(this.stream.K).map(n => r.columns.get(n));
        const changed: Ranges = [];
        for (const unit of want) {
            const rows = read.get(unit.key);
            if (!rows || r.slots.has(unit.key)) continue;
            const ranges = takeSlots(r.free, unit.count);
            let o = 0;
            for (const [start, count] of ranges) {
                for (let i = 0; i < columns.length; i++) {
                    columns[i].set(rows.columns[i].subarray(o, o + count), start);
                }
                r.velocityTime.set(rows.velocityTime.subarray(o * 4, (o + count) * 4), start * 4);
                r.falloff.set(rows.falloff.subarray(o, o + count), start);
                changed.push([start, count]);
                o += count;
            }
            r.slots.set(unit.key, ranges);
            r.units.set(unit.key, unit);
        }
        const { from, to } = this.stream.spanRange(k);
        r.k = k;
        r.from = from;
        r.to = to;
        if (this.splat?.scene) {
            this.splat.updateStreamedRows(this.motionOf(r), changed);
        }
    }

    private fireState() {
        if (!this.splat || !this.resident) return;
        const state: StreamState = {
            splat: this.splat,
            from: Math.max(0, this.resident.from),
            to: Math.min(1, this.resident.to),
            buffering: this.buffering,
            progress: this.progress
        };
        this.events.fire('stream.state', state);
    }

    /** Whether the playhead is outside the resident span (playback holds while it is). */
    get isBuffering() {
        return this.buffering;
    }

    private assetOf(r: Resident): Asset {
        const gsplatData = new GSplatData([{
            name: 'vertex',
            count: r.capacity,
            properties: [...r.columns.entries()].map(([name, storage]) => ({ type: 'float', name, storage, byteSize: 4 }))
        }]);
        validateGSplatData(gsplatData);
        return this.scene.assetLoader.createGSplatAsset(gsplatData, this.name);
    }

    // the resident set's motion: its blocks, by the slots they hold, as the
    // sort worker's layout
    private motionOf(r: Resident): SplatMotion {
        const { levels } = this.stream;
        // one block per (level, segment); the static set and the global
        // blocks are all of level -1
        const bySegment = new Map<string, { level: number, segment: number, ranges: Ranges }>();
        const always: Ranges = [];
        for (const [key, unit] of r.units) {
            const ranges = r.slots.get(key);
            if (unit.level < 0) {
                always.push(...ranges);
                continue;
            }
            const id = `${unit.level}:${unit.segment}`;
            const entry = bySegment.get(id) ?? { level: unit.level, segment: unit.segment, ranges: [] };
            entry.ranges.push(...ranges);
            bySegment.set(id, entry);
        }
        const blocks: MotionLayout['blocks'] = [];
        if (always.length) {
            blocks.push({ level: -1, segment: 0, rows: rowsOf(always) });
        }
        for (const { level, segment, ranges } of bySegment.values()) {
            blocks.push({ level, segment, rows: rowsOf(ranges) });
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

        // a snapshot of the slots: the debug view asks after the fact
        const owners = [...r.units.values()].map(u => ({ unit: u, ranges: r.slots.get(u.key) }));
        let hierarchy: { level: Int8Array, still: Uint8Array } | null = null;
        return {
            velocityTime: r.velocityTime,
            falloff: r.falloff,
            activeAt,
            layout: () => layout,
            hierarchy: () => {
                if (!hierarchy) {
                    const level = new Int8Array(r.capacity);
                    const still = new Uint8Array(r.capacity);
                    for (const { unit, ranges } of owners) {
                        for (const [start, count] of ranges) {
                            level.fill(unit.level, start, start + count);
                            if (unit.isStatic) still.fill(1, start, start + count);
                        }
                    }
                    hierarchy = { level, still };
                }
                return hierarchy;
            }
        };
    }

    destroy() {
        this.destroyed = true;
        this.stream.close();
        if (this.splat?.stream === this) this.splat.stream = null;
        this.splat = null;
        this.resident = null;
    }
}

export { GsvStreamSource, defaultBudgetMB, MB, type StreamState };
