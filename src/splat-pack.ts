import { FloatPacking, GSplatData } from 'playcanvas';

/**
 * Re-pack some rows of an uncompressed gsplat resource's textures from its
 * data, in place, and upload them: what GSplatResource's constructor does
 * for every row (updateColorData, updateTransformData, updateSHData), for
 * the given row ranges only.
 *
 * A model streamed by time window (gsv-stream-source.ts) swaps a few
 * blocks' rows at a time inside a resource built once; building a new
 * resource for every swap re-packed millions of rows that had not
 * changed, about a second per million. This is a copy of the engine's own
 * packing (PlayCanvas 2.21, MIT) and has to follow it: the formats are the
 * resource's stream formats, and a change there shows here as wrong
 * colours or shapes in streamed models.
 */
const packSplatRows = (resource: any, data: GSplatData, ranges: [number, number][]) => {
    const streams = resource.streams;
    const float2Half = FloatPacking.float2Half;
    const SH_C0 = 0.28209479177387814;

    const color = streams.getTexture('splatColor');
    if (color) {
        const out = color.lock() as Uint16Array;
        const cr = data.getProp('f_dc_0'), cg = data.getProp('f_dc_1'), cb = data.getProp('f_dc_2'), ca = data.getProp('opacity');
        for (const [start, count] of ranges) {
            for (let i = start; i < start + count; i++) {
                out[i * 4] = float2Half(cr[i] * SH_C0 + 0.5);
                out[i * 4 + 1] = float2Half(cg[i] * SH_C0 + 0.5);
                out[i * 4 + 2] = float2Half(cb[i] * SH_C0 + 0.5);
                out[i * 4 + 3] = float2Half(1 / (1 + Math.exp(-ca[i])));
            }
        }
        color.unlock();
    }

    const transformA = streams.getTexture('transformA');
    const transformB = streams.getTexture('transformB');
    if (transformA && transformB) {
        const a = transformA.lock() as Uint32Array;
        const af = new Float32Array(a.buffer);
        const b = transformB.lock() as Uint16Array;
        const x = data.getProp('x'), y = data.getProp('y'), z = data.getProp('z');
        const rw = data.getProp('rot_0'), rx = data.getProp('rot_1'), ry = data.getProp('rot_2'), rz = data.getProp('rot_3');
        const sx = data.getProp('scale_0'), sy = data.getProp('scale_1'), sz = data.getProp('scale_2');
        for (const [start, count] of ranges) {
            for (let i = start; i < start + count; i++) {
                // Quat.normalize, then the hemisphere with w >= 0
                let qx = rx[i], qy = ry[i], qz = rz[i], qw = rw[i];
                const len = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
                if (len === 0) {
                    qx = qy = qz = 0;
                    qw = 1;
                } else {
                    const inv = 1 / len;
                    qx *= inv; qy *= inv; qz *= inv; qw *= inv;
                }
                if (qw < 0) {
                    qx = -qx; qy = -qy; qz = -qz;
                }
                af[i * 4] = x[i];
                af[i * 4 + 1] = y[i];
                af[i * 4 + 2] = z[i];
                a[i * 4 + 3] = float2Half(qx) | float2Half(qy) << 16;
                b[i * 4] = float2Half(Math.exp(sx[i]));
                b[i * 4 + 1] = float2Half(Math.exp(sy[i]));
                b[i * 4 + 2] = float2Half(Math.exp(sz[i]));
                b[i * 4 + 3] = float2Half(qz);
            }
        }
        transformA.unlock();
        transformB.unlock();
    }

    const bands = resource.shBands as number;
    if (bands > 0) {
        const t1 = streams.getTexture('splatSH_1to3');
        const t2 = streams.getTexture('splatSH_4to7');
        const t3 = streams.getTexture('splatSH_8to11');
        const t4 = streams.getTexture('splatSH_12to15');
        const d1 = t1.lock() as Uint32Array;
        const d2 = t2?.lock() as Uint32Array;
        const d3 = t3?.lock() as Uint32Array;
        const d4 = t4?.lock() as Uint32Array;
        const numCoeffs = ({ 1: 3, 2: 8, 3: 15 } as Record<number, number>)[bands];
        const src: Float32Array[] = [];
        for (let i = 0; i < numCoeffs * 3; i++) src.push(data.getProp(`f_rest_${i}`) as Float32Array);
        const t11 = (1 << 11) - 1;
        const t10 = (1 << 10) - 1;
        const f32 = new Float32Array(1);
        const u32 = new Uint32Array(f32.buffer);
        const c = new Array(numCoeffs * 3).fill(0);
        for (const [start, count] of ranges) {
            for (let i = start; i < start + count; i++) {
                for (let j = 0; j < numCoeffs; ++j) {
                    c[j * 3] = src[j][i];
                    c[j * 3 + 1] = src[j + numCoeffs][i];
                    c[j * 3 + 2] = src[j + numCoeffs * 2][i];
                }
                let max = c[0];
                for (let j = 1; j < numCoeffs * 3; ++j) {
                    max = Math.max(max, Math.abs(c[j]));
                }
                if (max === 0) {
                    // the engine leaves such a row as the texture was: here
                    // it may hold a row that went, so it is cleared
                    d1.fill(0, i * 4, i * 4 + 4);
                    d2?.fill(0, i * 4, i * 4 + 4);
                    if (bands > 2) {
                        d3.fill(0, i * 4, i * 4 + 4);
                        d4.fill(0, i * 4, i * 4 + 4);
                    } else if (d3) {
                        d3[i] = 0;
                    }
                    continue;
                }
                for (let j = 0; j < numCoeffs; ++j) {
                    c[j * 3] = Math.max(0, Math.min(t11, Math.floor((c[j * 3] / max * 0.5 + 0.5) * t11 + 0.5)));
                    c[j * 3 + 1] = Math.max(0, Math.min(t10, Math.floor((c[j * 3 + 1] / max * 0.5 + 0.5) * t10 + 0.5)));
                    c[j * 3 + 2] = Math.max(0, Math.min(t11, Math.floor((c[j * 3 + 2] / max * 0.5 + 0.5) * t11 + 0.5)));
                }
                f32[0] = max;
                d1[i * 4] = u32[0];
                d1[i * 4 + 1] = c[0] << 21 | c[1] << 11 | c[2];
                d1[i * 4 + 2] = c[3] << 21 | c[4] << 11 | c[5];
                d1[i * 4 + 3] = c[6] << 21 | c[7] << 11 | c[8];
                if (bands > 1) {
                    d2[i * 4] = c[9] << 21 | c[10] << 11 | c[11];
                    d2[i * 4 + 1] = c[12] << 21 | c[13] << 11 | c[14];
                    d2[i * 4 + 2] = c[15] << 21 | c[16] << 11 | c[17];
                    d2[i * 4 + 3] = c[18] << 21 | c[19] << 11 | c[20];
                    if (bands > 2) {
                        d3[i * 4] = c[21] << 21 | c[22] << 11 | c[23];
                        d3[i * 4 + 1] = c[24] << 21 | c[25] << 11 | c[26];
                        d3[i * 4 + 2] = c[27] << 21 | c[28] << 11 | c[29];
                        d3[i * 4 + 3] = c[30] << 21 | c[31] << 11 | c[32];
                        d4[i * 4] = c[33] << 21 | c[34] << 11 | c[35];
                        d4[i * 4 + 1] = c[36] << 21 | c[37] << 11 | c[38];
                        d4[i * 4 + 2] = c[39] << 21 | c[40] << 11 | c[41];
                        d4[i * 4 + 3] = c[42] << 21 | c[43] << 11 | c[44];
                    } else {
                        d3[i] = c[21] << 21 | c[22] << 11 | c[23];
                    }
                }
            }
        }
        t1.unlock();
        t2?.unlock();
        t3?.unlock();
        t4?.unlock();
    }

    // the centres the sort reads (the instance's sorter shares this array)
    const centers = resource.centers as Float32Array | null;
    if (centers) {
        const x = data.getProp('x'), y = data.getProp('y'), z = data.getProp('z');
        for (const [start, count] of ranges) {
            for (let i = start; i < start + count; i++) {
                centers[i * 3] = x[i];
                centers[i * 3 + 1] = y[i];
                centers[i * 3 + 2] = z[i];
            }
        }
        resource.centersVersion = (resource.centersVersion ?? 0) + 1;
    }
};

export { packSplatRows };
