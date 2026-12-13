import type { MotionPage } from './gsv-webp';

/**
 * A GSV page's rows into model tensors: the part of the reader that both
 * the whole reader (gsv.ts) and the streaming one (gsv-stream.ts, and its
 * conversion workers, gsv-convert-worker.ts) share. Nothing here but
 * arrays, so a worker can import it.
 */

const GLOBAL_LEVEL = -1;

// the temporal mean and log temporal std a static gaussian is given in the
// model: its lifetime falloff over the sequence is 1 to float precision
const STATIC_T = 0.5;
const STATIC_LOG_STD_T = Math.log(1e4);

/** A static page's attributes: plain 3D gaussians, rows in file order. */
type StaticPage = {
    mean: Float32Array;         // N x 3
    logScale: Float32Array;     // N x 3
    rot: Float32Array;          // N x 4, wxyz
    opacity: Float32Array;      // N, logit
    sh: Float32Array;           // N x (3 + 3K)
};

/** A page's attributes in the checkpoint's form, rows in file order. */
type F32Page = {
    mean: Float32Array;         // N x 4: x, y, z, t
    logScale: Float32Array;     // N x 4: sx, sy, sz, st
    rotL: Float32Array;         // N x 4, wxyz
    rotR: Float32Array;         // N x 4, wxyz
    opacity: Float32Array;      // N, logit
    sh: Float32Array;           // N x (3 + 3K): dc, then each rest coefficient's r, g, b
};

/** Model tensors for `N` rows, in the form the file's encoding holds. */
const allocTensors = (N: number, K: number, usesWebp: boolean) => ({
    xyz: new Float32Array(N * 3),
    t: new Float32Array(N),
    scaling: new Float32Array(N * 3),
    scalingT: new Float32Array(N),
    rotL: new Float32Array(usesWebp ? 0 : N * 4),
    rotR: new Float32Array(usesWebp ? 0 : N * 4),
    rot3: usesWebp ? new Float32Array(N * 4) : undefined,
    velocity: usesWebp ? new Float32Array(N * 3) : undefined,
    opacity: new Float32Array(N),
    featuresDc: new Float32Array(N * 3),
    featuresRest: new Float32Array(N * K * 3),
    level: new Int32Array(N),
    segment: new Int32Array(N)
});

type GsvTensors = ReturnType<typeof allocTensors>;

// count values from src[from..] to dst[to..], a plain loop: a subarray per
// row would allocate a view per row, which at millions of rows is most of
// the time
const copy = (dst: Float32Array, to: number, src: Float32Array, from: number, count: number) => {
    for (let i = 0; i < count; i++) dst[to + i] = src[from + i];
};

/**
 * Rows `from` to `from + count` of a static page into the tensors from
 * row `n` on, as global gaussians that neither move nor fade. `stride` is
 * 4 for a webp page, which decodes four wide (the fourth unused), 3 for f32.
 */
const putStaticRows = (dst: GsvTensors, n: number, d: StaticPage, from: number, count: number, stride: number, K: number) => {
    const shStride = 3 + 3 * K;
    const { xyz, scaling, t, scalingT, rot3, rotL, rotR, opacity, featuresDc, featuresRest, level, segment } = dst;
    for (let i = from; i < from + count; i++, n++) {
        copy(xyz, n * 3, d.mean, i * stride, 3);
        copy(scaling, n * 3, d.logScale, i * stride, 3);
        t[n] = STATIC_T;
        scalingT[n] = STATIC_LOG_STD_T;
        const w = d.rot[i * 4], x = d.rot[i * 4 + 1], y = d.rot[i * 4 + 2], z = d.rot[i * 4 + 3];
        if (rot3) {
            copy(rot3, n * 4, d.rot, i * 4, 4);
            // velocity stays zero
        } else {
            // the quaternion pair whose 4D rotation L(l) R(r) is this
            // 3D rotation with the time axis left alone
            rotL[n * 4] = w; rotL[n * 4 + 1] = z; rotL[n * 4 + 2] = -y; rotL[n * 4 + 3] = x;
            rotR[n * 4] = w; rotR[n * 4 + 1] = z; rotR[n * 4 + 2] = -y; rotR[n * 4 + 3] = -x;
        }
        opacity[n] = d.opacity[i];
        copy(featuresDc, n * 3, d.sh, i * shStride, 3);
        copy(featuresRest, n * K * 3, d.sh, i * shStride + 3, K * 3);
        level[n] = GLOBAL_LEVEL;
        segment[n] = 0;
    }
};

/** Rows `from` to `from + count` of a dynamic page into the tensors from row `n` on. */
const putDynamicRows = (dst: GsvTensors, n: number, d: F32Page | MotionPage, from: number, count: number, K: number, blockLevel: number, blockSegment: number) => {
    const shStride = 3 + 3 * K;
    const { xyz, scaling, t, scalingT, rot3, rotL, rotR, velocity, opacity, featuresDc, featuresRest, level, segment } = dst;
    const f32 = 'rotL' in d ? d : null;
    const motion = 'rotL' in d ? null : d;
    for (let i = from; i < from + count; i++, n++) {
        xyz[n * 3] = d.mean[i * 4];
        xyz[n * 3 + 1] = d.mean[i * 4 + 1];
        xyz[n * 3 + 2] = d.mean[i * 4 + 2];
        t[n] = d.mean[i * 4 + 3];
        scaling[n * 3] = d.logScale[i * 4];
        scaling[n * 3 + 1] = d.logScale[i * 4 + 1];
        scaling[n * 3 + 2] = d.logScale[i * 4 + 2];
        scalingT[n] = d.logScale[i * 4 + 3];
        if (f32) {
            copy(rotL, n * 4, f32.rotL, i * 4, 4);
            copy(rotR, n * 4, f32.rotR, i * 4, 4);
        } else {
            copy(rot3, n * 4, motion.rot, i * 4, 4);
            copy(velocity, n * 3, motion.velocity, i * 3, 3);
        }
        opacity[n] = d.opacity[i];
        copy(featuresDc, n * 3, d.sh, i * shStride, 3);
        copy(featuresRest, n * K * 3, d.sh, i * shStride + 3, K * 3);
        level[n] = blockLevel;
        segment[n] = blockSegment;
    }
};

export {
    GLOBAL_LEVEL,
    STATIC_T,
    STATIC_LOG_STD_T,
    allocTensors,
    putStaticRows,
    putDynamicRows,
    type GsvTensors,
    type StaticPage,
    type F32Page
};
