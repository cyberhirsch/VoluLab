import { eigenSymmetric3, rotationToQuat } from './eigen';

/**
 * Conditioning a 4D gaussian, as plain functions over its tensors: what
 * TghModel.motionParams and restFrame do, without the model around them.
 * Kept free of anything but the maths so a worker can run it (the GSV
 * stream converts rows in workers, gsv-convert-worker.ts) and get exactly
 * what the model on the main thread gets.
 */

/** The per-gaussian tensors conditioning reads, flat row-major (see TghTensors). */
type ConditionTensors = {
    xyz: Float32Array;
    t: Float32Array;
    scaling: Float32Array;
    scalingT: Float32Array;
    rotL: Float32Array;
    rotR: Float32Array;
    opacity: Float32Array;
    featuresDc: Float32Array;
    featuresRest: Float32Array;
    // the motion form, when present
    velocity?: Float32Array | null;
    rot3?: Float32Array | null;
};

// scratch for conditioning, one gaussian at a time
const L = new Float64Array(16);
const R = new Float64Array(16);
const R4 = new Float64Array(16);
const S2 = new Float64Array(4);
const SIGMA = new Float64Array(16);
const QUAT = new Float32Array(4);

/** Sigma4 = R4 diag(s^2) R4^T of gaussian n, upper triangle, in shared scratch. */
const sigma4Of = (g: ConditionTensors, n: number): Float64Array => {
    // normalised quaternion pair -> 4D rotation R4 = L(ql) @ R(qr)
    let a = g.rotL[n * 4], b = g.rotL[n * 4 + 1], c = g.rotL[n * 4 + 2], d = g.rotL[n * 4 + 3];
    let inv = 1 / Math.sqrt(a * a + b * b + c * c + d * d);
    a *= inv; b *= inv; c *= inv; d *= inv;
    L[0] = a; L[1] = -b; L[2] = -c; L[3] = -d;
    L[4] = b; L[5] = a; L[6] = -d; L[7] = c;
    L[8] = c; L[9] = d; L[10] = a; L[11] = -b;
    L[12] = d; L[13] = -c; L[14] = b; L[15] = a;

    let p = g.rotR[n * 4], q = g.rotR[n * 4 + 1], r = g.rotR[n * 4 + 2], s = g.rotR[n * 4 + 3];
    inv = 1 / Math.sqrt(p * p + q * q + r * r + s * s);
    p *= inv; q *= inv; r *= inv; s *= inv;
    R[0] = p; R[1] = -q; R[2] = -r; R[3] = -s;
    R[4] = q; R[5] = p; R[6] = s; R[7] = -r;
    R[8] = r; R[9] = -s; R[10] = p; R[11] = q;
    R[12] = s; R[13] = r; R[14] = -q; R[15] = p;

    for (let row = 0; row < 4; row++) {
        for (let col = 0; col < 4; col++) {
            R4[row * 4 + col] =
                L[row * 4] * R[col] +
                L[row * 4 + 1] * R[4 + col] +
                L[row * 4 + 2] * R[8 + col] +
                L[row * 4 + 3] * R[12 + col];
        }
    }

    // squared 4D scales
    S2[0] = Math.exp(2 * g.scaling[n * 3]);
    S2[1] = Math.exp(2 * g.scaling[n * 3 + 1]);
    S2[2] = Math.exp(2 * g.scaling[n * 3 + 2]);
    S2[3] = Math.exp(2 * g.scalingT[n]);

    for (let row = 0; row < 4; row++) {
        for (let col = row; col < 4; col++) {
            SIGMA[row * 4 + col] =
                R4[row * 4] * S2[0] * R4[col * 4] +
                R4[row * 4 + 1] * S2[1] * R4[col * 4 + 1] +
                R4[row * 4 + 2] * S2[2] * R4[col * 4 + 2] +
                R4[row * 4 + 3] * S2[3] * R4[col * 4 + 3];
        }
    }
    return SIGMA;
};

/**
 * Gaussian n in motion form, into `out` (11 floats): velocity (3), the
 * conditional 3D log std (3), its rotation wxyz (4), the log temporal
 * std (1). Exactly what conditioning computes, done once: the
 * conditional covariance and velocity do not depend on t.
 */
const motionParamsOf = (g: ConditionTensors, n: number, out: Float32Array) => {
    if (g.velocity) {
        out[0] = g.velocity[n * 3];
        out[1] = g.velocity[n * 3 + 1];
        out[2] = g.velocity[n * 3 + 2];
        out[3] = g.scaling[n * 3];
        out[4] = g.scaling[n * 3 + 1];
        out[5] = g.scaling[n * 3 + 2];
        out.set(g.rot3.subarray(n * 4, n * 4 + 4), 6);
        out[10] = g.scalingT[n];
        return;
    }
    const sigma = sigma4Of(g, n);
    const varT = Math.max(sigma[15], 1e-12);
    const invTT = 1 / varT;
    out[0] = sigma[3] * invTT;
    out[1] = sigma[7] * invTT;
    out[2] = sigma[11] * invTT;
    const eig = eigenSymmetric3(
        sigma[0] - sigma[3] * sigma[3] * invTT,
        sigma[1] - sigma[3] * sigma[7] * invTT,
        sigma[2] - sigma[3] * sigma[11] * invTT,
        sigma[5] - sigma[7] * sigma[7] * invTT,
        sigma[6] - sigma[7] * sigma[11] * invTT,
        sigma[10] - sigma[11] * sigma[11] * invTT
    );
    out[3] = 0.5 * Math.log(Math.max(eig.values[0], 1e-18));
    out[4] = 0.5 * Math.log(Math.max(eig.values[1], 1e-18));
    out[5] = 0.5 * Math.log(Math.max(eig.values[2], 1e-18));
    rotationToQuat(eig.vectors, QUAT, 0);
    out.set(QUAT, 6);
    out[10] = 0.5 * Math.log(varT);
};

/** The column names of a frame, in PLY property order, for K rest coefficients per channel. */
const frameColumnNames = (K: number) => {
    const names = ['x', 'y', 'z'];
    for (let c = 0; c < 3; c++) names.push(`f_dc_${c}`);
    for (let c = 0; c < 3 * K; c++) names.push(`f_rest_${c}`);
    names.push('opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3');
    return names;
};

/**
 * Every gaussian at its own temporal centre, in motion form (see
 * TghModel.restFrame): the 3D columns plus, per row, the velocity and
 * temporal centre and the falloff's 1 / (2 sigma_t^2).
 */
const restFrameOf = (g: ConditionTensors, N: number, K: number) => {
    const names = frameColumnNames(K);
    const props = new Map<string, Float32Array>();
    names.forEach(n => props.set(n, new Float32Array(N)));

    const pos = [props.get('x'), props.get('y'), props.get('z')];
    const dc = [props.get('f_dc_0'), props.get('f_dc_1'), props.get('f_dc_2')];
    const rest: Float32Array[] = [];
    for (let c = 0; c < 3 * K; c++) rest.push(props.get(`f_rest_${c}`));
    const scales = [props.get('scale_0'), props.get('scale_1'), props.get('scale_2')];
    const rots = [props.get('rot_0'), props.get('rot_1'), props.get('rot_2'), props.get('rot_3')];
    const op = props.get('opacity');

    const velocityTime = new Float32Array(N * 4);
    const falloff = new Float32Array(N);
    const mp = new Float32Array(11);

    for (let n = 0; n < N; n++) {
        motionParamsOf(g, n, mp);
        for (let c = 0; c < 3; c++) {
            pos[c][n] = g.xyz[n * 3 + c];
            dc[c][n] = g.featuresDc[n * 3 + c];
            scales[c][n] = mp[3 + c];
            velocityTime[n * 4 + c] = mp[c];
        }
        for (let c = 0; c < 4; c++) rots[c][n] = mp[6 + c];
        op[n] = g.opacity[n];
        velocityTime[n * 4 + 3] = g.t[n];
        falloff[n] = 0.5 * Math.exp(-2 * mp[10]);

        const base = n * K * 3;
        for (let k = 0; k < K; k++) {
            rest[k][n] = g.featuresRest[base + k * 3];
            rest[K + k][n] = g.featuresRest[base + k * 3 + 1];
            rest[2 * K + k][n] = g.featuresRest[base + k * 3 + 2];
        }
    }

    return { count: N, props, velocityTime, falloff };
};

export { sigma4Of, motionParamsOf, restFrameOf, frameColumnNames, type ConditionTensors };
