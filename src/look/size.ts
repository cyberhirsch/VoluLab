import { FloatPacking } from 'playcanvas';

import { type FieldNode, type FieldSpec, type LookSpec } from './fields';
import { GradeRowsOp } from './grade-rows';
import { scopeRows } from './measure';
import { CleanupOp, DecimateOp, EditOp, MultiOp, ScopedColorOp, SetSplatColorAdjustmentOp, StateOp, TransformNodeOp } from '../edit-ops';
import { Scene } from '../scene';
import { AttributeSelectOp } from '../select-nodes';
import { Splat } from '../splat';

type SizeMode = 'rescale' | 'absolute';

/** factor slider ends: a log slider, so it is stepped in log2 */
const FACTOR_MIN = 0.05;
const FACTOR_MAX = 10;

/** at most this many rows are measured for the median shown as a hint */
const MEDIAN_SAMPLES = 65536;

/**
 * exp(v) as a half float's bits, for the scale texture: 2^x split into its
 * exponent and a polynomial for the fraction, which is well inside a half's
 * precision and several times faster than Math.exp and a conversion, which
 * a drag on millions of rows feels. Values a half holds only as subnormal
 * or not at all take the slow way.
 */
const expHalf = (v: number) => {
    const x = v * Math.LOG2E;
    const xi = Math.floor(x);
    const e = xi + 15;
    if (e < 1 || e > 29) return FloatPacking.float2Half(Math.exp(v));
    const f = x - xi;
    // 2^f - 1 on [0, 1): its series to the 6th power, off by under 2e-5
    const m = f * (0.6931471805599453 + f * (0.2402265069591007 + f * (0.0555041086648216 + f * (0.0096181291076285 + f * (0.0013333558146428 + f * 0.0001540353039338)))));
    return (e << 10) + ((m * 1024 + 0.5) | 0);
};

type SizeParams = {
    mode: SizeMode;
    factor: number;
    size: number;
    stretch: number;
    min: number;
    max: number;
};

/**
 * Size: the extent of each gaussian, its position left where it is (the
 * transform node scales both together). On the selection, or the whole
 * object when nothing is selected.
 *
 * Works on the three log scales of each gaussian; g is their geometric
 * mean. Rescale multiplies all three by a factor; absolute sets g to a size,
 * the axis ratios kept. Then, in both, the clamps hold g between a min and
 * a max (0: off), and the stretch takes each axis toward g (0: round) or
 * away from it (above 1) with g kept: s_i = g * (s_i / g)^stretch.
 *
 * The node rewrites the scale columns of the object's data and the scale
 * texels of the gaussians it changes, rather than adding a shader stage:
 * export, measures and later nodes read the data and see the new sizes with
 * nothing else to know, and a drag only redoes this node's rows (see
 * `show`). A 4D model's temporal scale and motion are elsewhere
 * (Splat.motion) and untouched.
 */
class SizeOp implements EditOp, FieldNode {
    name = 'sizeNode';
    splat: Splat;
    bypassed?: boolean;

    mode: SizeMode = 'rescale';
    factor = 1;
    /** g in absolute mode, in the object's units; 0 until set: the input's median */
    size = 0;
    stretch = 1;
    /** clamps on g, 0: off */
    min = 0;
    max = 0;

    affected = -1;
    /** the input's median g over the rows in scope, when it last applied */
    median = 0;
    /** whether it acted on a selection, when it last applied */
    scoped = false;

    // the rows it changed and their three scales as they were (as stored)
    private rows: Uint32Array | null = null;
    private before: Float32Array | null = null;
    // the object's data these were taken from: a frame swap replaces it
    private data: unknown = null;

    constructor(splat: Splat, settings: Partial<SizeParams> = {}) {
        this.splat = splat;
        this.settings = settings;
    }

    set settings(s: Partial<SizeParams>) {
        const num = (v: unknown, lo: number, hi: number, fallback: number) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v as number)) : fallback);
        if (s.mode === 'rescale' || s.mode === 'absolute') this.mode = s.mode;
        this.factor = num(s.factor, FACTOR_MIN, FACTOR_MAX, this.factor);
        this.size = num(s.size, 0, Infinity, this.size);
        this.stretch = num(s.stretch, 0, 3, this.stretch);
        this.min = num(s.min, 0, Infinity, this.min);
        this.max = num(s.max, 0, Infinity, this.max);
    }

    get settings(): SizeParams {
        const { mode, factor, size, stretch, min, max } = this;
        return { mode, factor, size, stretch, min, max };
    }

    get sourceLabel() {
        const g = this.mode === 'absolute' ? `= ${+this.size.toPrecision(3)}` : `× ${+this.factor.toFixed(2)}`;
        return this.stretch === 1 ? g : `${g}, ~${+this.stretch.toFixed(2)}`;
    }

    private columns() {
        const data = this.splat?.splatData;
        const cols = ['scale_0', 'scale_1', 'scale_2'].map(n => data?.getProp(n) as Float32Array);
        return cols.every(Boolean) ? cols : null;
    }

    /** the texture holding each gaussian's linear scales in .xyz, as halves */
    private texture() {
        const resource = this.splat?.entity?.gsplat?.instance?.resource as any;
        return resource?.getTexture?.('transformB') ?? null;
    }

    do() {
        const { splat } = this;
        const cols = this.columns();
        this.affected = 0;
        if (!cols) return;
        const { rows, scoped } = scopeRows(splat);
        this.scoped = scoped;
        if (!rows.length) return;

        const n = rows.length;
        const before = new Float32Array(n * 3);
        for (let k = 0; k < n; ++k) {
            const r = rows[k];
            before[k * 3] = cols[0][r];
            before[k * 3 + 1] = cols[1][r];
            before[k * 3 + 2] = cols[2][r];
        }
        this.rows = rows;
        this.before = before;
        this.data = splat.splatData;
        this.median = this.measureMedian();
        if (this.size <= 0) this.size = this.median;
        this.write(this.settings);
    }

    undo() {
        const { rows, before } = this;
        this.rows = null;
        this.before = null;
        const cols = this.columns();
        if (!rows || !cols || this.splat.splatData !== this.data) return;
        const tex = this.texture();
        const half = tex?.lock() as Uint16Array | undefined;
        const activated = (this.splat.splatData as any).activated;
        for (let k = 0; k < rows.length; ++k) {
            const r = rows[k];
            for (let a = 0; a < 3; ++a) {
                const v = before[k * 3 + a];
                cols[a][r] = v;
                if (half) half[r * 4 + a] = activated ? FloatPacking.float2Half(v) : expHalf(v);
            }
        }
        tex?.unlock();
        this.changed();
    }

    destroy() {
        this.splat = null;
        this.rows = null;
        this.before = null;
    }

    /**
     * Show `params` on the rows it applied to, in place of what it shows
     * now - a slider being dragged, a keyed value - without a replay.
     * Whether it could: only while nothing after it on the object reads or
     * changes the sizes.
     */
    show(params: Partial<SizeParams>, later: EditOp[]) {
        if (!this.rows || this.splat.splatData !== this.data || !SizeOp.leavesSizes(this.splat, later)) return false;
        this.write({ ...this.settings, ...params });
        return true;
    }

    /**
     * The ops after one on `splat` leave its sizes as they are: on other
     * objects, or ones that only colour, place, select, hide or delete it.
     */
    static leavesSizes(splat: Splat, later: EditOp[]) {
        return later.every((outer) => {
            const parts = outer instanceof MultiOp ? outer.ops : [outer];
            return parts.every((op) => {
                if ((op as any).splat !== splat) return true;
                if (op instanceof AttributeSelectOp || op instanceof DecimateOp || op instanceof CleanupOp) return false;
                return op instanceof StateOp || op instanceof GradeRowsOp || op instanceof ScopedColorOp ||
                    op instanceof SetSplatColorAdjustmentOp || op instanceof TransformNodeOp;
            });
        });
    }

    /**
     * Its rows back to the scales they came in with while a project is
     * written (doc-looks.ts), and `putBack` them as it left them: the
     * project stores the node and it applies again on open.
     */
    lift() {
        const { rows, before } = this;
        const cols = this.columns();
        if (!rows || !cols || this.splat.splatData !== this.data) return false;
        for (let k = 0; k < rows.length; ++k) {
            const r = rows[k];
            cols[0][r] = before[k * 3];
            cols[1][r] = before[k * 3 + 1];
            cols[2][r] = before[k * 3 + 2];
        }
        return true;
    }

    putBack() {
        this.write(this.settings);
    }

    /** The scales the node would give its rows, written to the data and the texture. */
    private write(p: SizeParams) {
        const { rows, before } = this;
        const cols = this.columns();
        if (!rows || !cols) return;
        const tex = this.texture();
        const half = tex?.lock() as Uint16Array | undefined;
        const activated = (this.splat.splatData as any).activated;
        const lnFactor = Math.log(Math.max(1e-12, p.factor));
        const lnSize = Math.log(Math.max(1e-12, p.size || this.median || 1));
        const lnMin = p.min > 0 ? Math.log(p.min) : -Infinity;
        const lnMax = p.max > 0 ? Math.log(p.max) : Infinity;
        const absolute = p.mode === 'absolute';
        const { stretch } = p;
        const [c0, c1, c2] = cols;
        // a texture-less object still gets its data written
        const out = half ?? new Uint16Array(4);
        const at = half ? 4 : 0;
        const ln = (v: number) => (activated ? Math.log(Math.max(1e-30, v)) : v);
        const lin = (v: number) => (activated ? Math.exp(v) : v);
        for (let k = 0; k < rows.length; ++k) {
            const r = rows[k];
            const o = k * 3;
            const l0 = ln(before[o]);
            const l1 = ln(before[o + 1]);
            const l2 = ln(before[o + 2]);
            const mean = (l0 + l1 + l2) / 3;
            let g = absolute ? lnSize : mean + lnFactor;
            if (g < lnMin) g = lnMin;
            if (g > lnMax) g = lnMax;
            const v0 = g + (l0 - mean) * stretch;
            const v1 = g + (l1 - mean) * stretch;
            const v2 = g + (l2 - mean) * stretch;
            c0[r] = lin(v0);
            c1[r] = lin(v1);
            c2[r] = lin(v2);
            const t = r * at;
            out[t] = expHalf(v0);
            out[t + 1] = expHalf(v1);
            out[t + 2] = expHalf(v2);
        }
        tex?.unlock();
        this.affected = rows.length;
        this.changed();
    }

    private changed() {
        const { splat } = this;
        if (!splat?.scene) return;
        if (splat.debugViews?.length) splat.updateDebugView?.();
        splat.scene.forceRender = true;
    }

    /** the median g of the rows in scope, as they came in (a sample of them on a large object) */
    private measureMedian() {
        const { rows, before } = this;
        if (!rows?.length) return 0;
        const activated = (this.splat.splatData as any).activated;
        const step = Math.max(1, Math.floor(rows.length / MEDIAN_SAMPLES));
        const gs = new Float32Array(Math.ceil(rows.length / step));
        let m = 0;
        for (let k = 0; k < rows.length; k += step) {
            const o = k * 3;
            gs[m++] = activated ?
                Math.cbrt(before[o] * before[o + 1] * before[o + 2]) :
                Math.exp((before[o] + before[o + 1] + before[o + 2]) / 3);
        }
        const sorted = gs.subarray(0, m).sort();
        return sorted[m >> 1];
    }

    fields(_scene: Scene): FieldSpec[] {
        const show = (params: Partial<SizeParams>) => (later: EditOp[]) => this.show(params, later);
        const fmtSize = (v: number) => (v > 0 ? `${+v.toPrecision(3)}` : '-');
        const specs: FieldSpec[] = [
            { kind: 'choice',
                label: 'node.size.mode',
                value: this.mode,
                options: [['rescale', 'node.size.rescale'], ['absolute', 'node.size.absolute']],
                apply: (v) => {
                    this.mode = v as SizeMode;
                } }
        ];
        if (this.mode === 'rescale') {
            specs.push({ kind: 'slider',
                label: 'node.size.factor',
                param: 'factor',
                value: Math.log2(this.factor),
                min: Math.log2(FACTOR_MIN),
                max: Math.log2(FACTOR_MAX),
                step: 0.01,
                apply: (v) => {
                    this.factor = Math.min(FACTOR_MAX, Math.max(FACTOR_MIN, 2 ** v));
                },
                live: (v, later) => show({ factor: 2 ** v })(later),
                format: v => `× ${+(2 ** v).toFixed(2)}` });
        } else {
            specs.push({ kind: 'number',
                label: 'node.size.size',
                param: 'size',
                value: this.size,
                step: 0.001,
                neutral: +this.median.toPrecision(3),
                apply: (v) => {
                    this.size = Math.max(0, v);
                } });
        }
        specs.push(
            { kind: 'slider',
                label: 'node.size.stretch',
                param: 'stretch',
                value: this.stretch,
                min: 0,
                max: 3,
                step: 0.01,
                apply: (v) => {
                    this.stretch = v;
                },
                live: (v, later) => show({ stretch: v })(later),
                format: v => `${+v.toFixed(2)}` },
            { kind: 'number',
                label: 'node.size.min',
                value: this.min,
                step: 0.001,
                neutral: 0,
                apply: (v) => {
                    this.min = Math.max(0, v);
                } },
            { kind: 'number',
                label: 'node.size.max',
                value: this.max,
                step: 0.001,
                neutral: 0,
                apply: (v) => {
                    this.max = Math.max(0, v);
                } },
            { kind: 'stat', label: 'node.size.median', value: fmtSize(this.median), raw: true },
            { kind: 'stat', label: 'node.look.changed', value: this.affected < 0 ? 'node.look.not-applied' : this.affected.toLocaleString(), raw: this.affected >= 0 },
            { kind: 'note', text: 'node.size.note' }
        );
        return specs;
    }
}

const size: LookSpec = {
    kind: 'sizeNode',
    label: 'size',
    hint: 'size and stretch of each gaussian, its place kept',
    stored: true,
    create: splat => new SizeOp(splat),
    restore: (splat, settings) => new SizeOp(splat, settings ?? {})
};

export { SizeOp, size, type SizeParams };
