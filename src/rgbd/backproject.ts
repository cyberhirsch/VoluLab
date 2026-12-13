import type { RgbdFrame, RgbdIntrinsics, RgbdSettings } from './rgbd-types';

/**
 * Depth pixels to coloured gaussians.
 *
 * A depth pixel (u, v, d) lands at ((u - cx) d / fx, (v - cy) d / fy, d)
 * in the camera (OpenCV: x right, y down, z forward), and through the
 * frame's pose in the recording's world. Its gaussian is as wide as the
 * pixel's footprint at that depth (d / fx, times the stride, since one
 * gaussian stands for stride x stride pixels) and flattened along the
 * view ray: a depth sensor sees a surface, not a blob.
 *
 * Kept free of the engine, so it can be checked on its own.
 */

/** sigma of a gaussian, as a fraction of the footprint it covers */
const LATERAL = 0.55;
/** and along the view ray */
const RADIAL = 0.15;

/** a growing set of points: centre, colour (0..1), sigma (3) and rotation (w, x, y, z) */
class PointBuffer {
    count = 0;
    position = new Float32Array(0);
    color = new Float32Array(0);
    scale = new Float32Array(0);
    rotation = new Float32Array(0);

    reserve(n: number) {
        if (n <= this.position.length / 3) return;
        const cap = Math.max(n, Math.ceil(this.position.length / 3 * 1.5), 1024);
        const grow = (a: Float32Array, k: number) => {
            const b = new Float32Array(cap * k);
            b.set(a.subarray(0, this.count * k));
            return b;
        };
        this.position = grow(this.position, 3);
        this.color = grow(this.color, 3);
        this.scale = grow(this.scale, 3);
        this.rotation = grow(this.rotation, 4);
    }

    push(x: number, y: number, z: number, r: number, g: number, b: number, sx: number, sy: number, sz: number, qw: number, qx: number, qy: number, qz: number) {
        const i = this.count++;
        const p = this.position, c = this.color, s = this.scale, q = this.rotation;
        p[i * 3] = x; p[i * 3 + 1] = y; p[i * 3 + 2] = z;
        c[i * 3] = r; c[i * 3 + 1] = g; c[i * 3 + 2] = b;
        s[i * 3] = sx; s[i * 3 + 1] = sy; s[i * 3 + 2] = sz;
        q[i * 4] = qw; q[i * 4 + 1] = qx; q[i * 4 + 2] = qy; q[i * 4 + 3] = qz;
    }
}

/** the rotation part of a column-major 4x4 as a unit quaternion (w, x, y, z) */
const quatOf = (m: ArrayLike<number>): [number, number, number, number] => {
    const m00 = m[0], m10 = m[1], m20 = m[2];
    const m01 = m[4], m11 = m[5], m21 = m[6];
    const m02 = m[8], m12 = m[9], m22 = m[10];
    const trace = m00 + m11 + m22;
    let w, x, y, z;
    if (trace > 0) {
        const s = Math.sqrt(trace + 1) * 2;
        w = 0.25 * s;
        x = (m21 - m12) / s;
        y = (m02 - m20) / s;
        z = (m10 - m01) / s;
    } else if (m00 > m11 && m00 > m22) {
        const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
        w = (m21 - m12) / s;
        x = 0.25 * s;
        y = (m01 + m10) / s;
        z = (m02 + m20) / s;
    } else if (m11 > m22) {
        const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
        w = (m02 - m20) / s;
        x = (m01 + m10) / s;
        y = 0.25 * s;
        z = (m12 + m21) / s;
    } else {
        const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
        w = (m10 - m01) / s;
        x = (m02 + m20) / s;
        y = (m12 + m21) / s;
        z = 0.25 * s;
    }
    const n = Math.hypot(w, x, y, z) || 1;
    return [w / n, x / n, y / n, z / n];
};

/** the intrinsics scaled to an image of another size (given for the colour image, say) */
const intrinsicsAt = (k: RgbdIntrinsics, width: number, height: number): RgbdIntrinsics => {
    if (k.width === width && k.height === height) return k;
    const sx = width / k.width, sy = height / k.height;
    return { fx: k.fx * sx, fy: k.fy * sy, cx: (k.cx + 0.5) * sx - 0.5, cy: (k.cy + 0.5) * sy - 0.5, width, height };
};

/** what one frame came to: kept, and dropped by why, out of the pixels sampled */
type BackprojectStats = { sampled: number, kept: number, noDepth: number, clipped: number, edges: number, lowConfidence: number, minDepth: number, maxDepth: number };

/**
 * Back-project one frame into `out`. `isotropic` gives round gaussians
 * (fused clouds, where no one view ray holds). Returns what was dropped
 * and why, for the tests and the panel.
 */
const backproject = (frame: RgbdFrame, intrinsics: RgbdIntrinsics, settings: RgbdSettings, out: PointBuffer, isotropic = false): BackprojectStats => {
    const { depth, width, height, color, colorWidth, colorHeight, confidence } = frame;
    const k = intrinsicsAt(intrinsics, width, height);
    const stride = Math.max(1, Math.round(settings.stride));
    const near = settings.near, far = settings.far, edge = settings.edge;
    // 0 on either side: no limit there
    const outside = (d: number) => (near > 0 && d < near) || (far > 0 && d > far);
    const size = settings.size ?? 1;
    // along the view ray: from a thin disc (0) to as deep as it is wide (1)
    const radial = RADIAL + (LATERAL - RADIAL) * (settings.shape ?? 0);
    const minConfidence = settings.confidence;
    const pose = settings.usePoses ? frame.pose : null;
    // minDepth / maxDepth: the depth the frame holds, before near and far,
    // so the panel can show what range there is to clip
    const stats: BackprojectStats = { sampled: 0, kept: 0, noDepth: 0, clipped: 0, edges: 0, lowConfidence: 0, minDepth: Infinity, maxDepth: 0 };

    // the pose: rotation as a matrix (for points) and a quaternion (for gaussians)
    const m = pose ?? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const [pw, px, py, pz] = quatOf(m);

    out.reserve(out.count + Math.ceil(width / stride) * Math.ceil(height / stride));
    const csx = colorWidth / width, csy = colorHeight / height;
    const ifx = 1 / k.fx, ify = 1 / k.fy;

    for (let v = 0; v < height; v += stride) {
        const row = v * width;
        for (let u = 0; u < width; u += stride) {
            const i = row + u;
            const d = depth[i];
            stats.sampled++;
            if (d > 0) {
                if (d < stats.minDepth) stats.minDepth = d;
                if (d > stats.maxDepth) stats.maxDepth = d;
            }
            if (!(d > 0)) {
                stats.noDepth++;
                continue;
            }
            if (outside(d)) {
                stats.clipped++;
                continue;
            }
            if (confidence && confidence[i] < minConfidence) {
                stats.lowConfidence++;
                continue;
            }
            if (edge > 0) {
                // a depth discontinuity: the pixel is on one side of it or
                // a flying pixel between the two; either way it is dropped
                const limit = edge * d;
                const jump = (j: number) => {
                    const n = depth[j];
                    return n > 0 && Math.abs(n - d) > limit;
                };
                if ((u > 0 && jump(i - 1)) || (u < width - 1 && jump(i + 1)) ||
                    (v > 0 && jump(i - width)) || (v < height - 1 && jump(i + width))) {
                    stats.edges++;
                    continue;
                }
            }

            // camera space
            const cx = (u - k.cx) * d * ifx;
            const cy = (v - k.cy) * d * ify;
            const cz = d;

            // world space
            const x = m[0] * cx + m[4] * cy + m[8] * cz + m[12];
            const y = m[1] * cx + m[5] * cy + m[9] * cz + m[13];
            const z = m[2] * cx + m[6] * cy + m[10] * cz + m[14];

            // colour at the pixel's place in the colour image
            const ci = (Math.min(colorHeight - 1, Math.floor((v + 0.5) * csy)) * colorWidth + Math.min(colorWidth - 1, Math.floor((u + 0.5) * csx))) * 4;
            const r = color[ci] / 255, g = color[ci + 1] / 255, b = color[ci + 2] / 255;

            // a fused cloud takes `size` when it is built (VoxelFuser.build)
            const footprint = d * ifx * stride * (isotropic ? 1 : size);
            const lateral = footprint * LATERAL;
            if (isotropic) {
                out.push(x, y, z, r, g, b, lateral, lateral, lateral, 1, 0, 0, 0);
            } else {
                // the gaussian's z axis onto the view ray: from (0, 0, 1) to
                // the ray is the half-way quaternion (1 + rz, -ry, rx, 0)
                const len = Math.hypot(cx, cy, cz);
                const rx = cx / len, ry = cy / len, rz = cz / len;
                let qw = 1 + rz, qx = -ry, qy = rx;
                const qn = Math.hypot(qw, qx, qy) || 1;
                qw /= qn; qx /= qn; qy /= qn;
                // then the pose's rotation on top: q = p * q
                const ow = pw * qw - px * qx - py * qy;
                const ox = pw * qx + px * qw - pz * qy;
                const oy = pw * qy + py * qw + pz * qx;
                const oz = pz * qw + px * qy - py * qx;
                out.push(x, y, z, r, g, b, lateral, lateral, footprint * radial, ow, ox, oy, oz);
            }
            stats.kept++;
        }
    }
    return stats;
};

/**
 * Points from many frames merged into one cloud: one gaussian per
 * occupied voxel, at the mean of what fell in it, with its mean colour.
 */
class VoxelFuser {
    readonly size: number;
    private index = new Map<number, number>();
    private sum = new PointBuffer();
    private counts = new Float32Array(0);

    constructor(size: number) {
        this.size = size;
    }

    get count() {
        return this.sum.count;
    }

    add(points: PointBuffer) {
        const inv = 1 / this.size;
        const OFF = 65536, M = 131072;
        const s = this.sum;
        for (let i = 0; i < points.count; i++) {
            const x = points.position[i * 3], y = points.position[i * 3 + 1], z = points.position[i * 3 + 2];
            const key = ((Math.floor(x * inv) + OFF) * M + (Math.floor(y * inv) + OFF)) * M + (Math.floor(z * inv) + OFF);
            let at = this.index.get(key);
            if (at === undefined) {
                at = s.count;
                this.index.set(key, at);
                s.reserve(at + 1);
                s.push(0, 0, 0, 0, 0, 0, Infinity, 0, 0, 1, 0, 0, 0);
                if (this.counts.length < s.position.length / 3) {
                    const grown = new Float32Array(s.position.length / 3);
                    grown.set(this.counts);
                    this.counts = grown;
                }
            }
            this.counts[at]++;
            s.position[at * 3] += x;
            s.position[at * 3 + 1] += y;
            s.position[at * 3 + 2] += z;
            s.color[at * 3] += points.color[i * 3];
            s.color[at * 3 + 1] += points.color[i * 3 + 1];
            s.color[at * 3 + 2] += points.color[i * 3 + 2];
            // the finest footprint that saw it
            s.scale[at * 3] = Math.min(s.scale[at * 3], points.scale[i * 3]);
        }
    }

    /** the fused cloud: round gaussians, at least half a voxel across, times `size` */
    build(size = 1): PointBuffer {
        const s = this.sum;
        const out = new PointBuffer();
        out.reserve(s.count);
        const min = this.size * 0.5;
        for (let i = 0; i < s.count; i++) {
            const n = this.counts[i];
            const sigma = Math.max(min, s.scale[i * 3]) * size;
            out.push(
                s.position[i * 3] / n, s.position[i * 3 + 1] / n, s.position[i * 3 + 2] / n,
                s.color[i * 3] / n, s.color[i * 3 + 1] / n, s.color[i * 3 + 2] / n,
                sigma, sigma, sigma, 1, 0, 0, 0
            );
        }
        return out;
    }
}

const SH_C0 = 0.28209479177387814;

/** the gaussian properties of a point set, as a 3DGS PLY has them */
const gaussianProps = (points: PointBuffer, opacity = 0.95) => {
    const n = Math.max(1, points.count);
    const props = new Map<string, Float32Array>();
    ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3']
    .forEach(name => props.set(name, new Float32Array(n)));
    const get = (name: string) => props.get(name);
    if (points.count === 0) {
        // nothing survived: one invisible gaussian, so there is data to show
        get('opacity')[0] = -20;
        ['scale_0', 'scale_1', 'scale_2'].forEach(s => (get(s)[0] = -20));
        get('rot_0')[0] = 1;
        return { count: 1, props };
    }
    const logit = Math.log(opacity / (1 - opacity));
    const p = points.position, c = points.color, s = points.scale, q = points.rotation;
    const X = get('x'), Y = get('y'), Z = get('z');
    const R = get('f_dc_0'), G = get('f_dc_1'), B = get('f_dc_2');
    const O = get('opacity');
    const S0 = get('scale_0'), S1 = get('scale_1'), S2 = get('scale_2');
    const Q0 = get('rot_0'), Q1 = get('rot_1'), Q2 = get('rot_2'), Q3 = get('rot_3');
    for (let i = 0; i < points.count; i++) {
        X[i] = p[i * 3]; Y[i] = p[i * 3 + 1]; Z[i] = p[i * 3 + 2];
        R[i] = (c[i * 3] - 0.5) / SH_C0;
        G[i] = (c[i * 3 + 1] - 0.5) / SH_C0;
        B[i] = (c[i * 3 + 2] - 0.5) / SH_C0;
        O[i] = logit;
        S0[i] = Math.log(Math.max(1e-7, s[i * 3]));
        S1[i] = Math.log(Math.max(1e-7, s[i * 3 + 1]));
        S2[i] = Math.log(Math.max(1e-7, s[i * 3 + 2]));
        Q0[i] = q[i * 4]; Q1[i] = q[i * 4 + 1]; Q2[i] = q[i * 4 + 2]; Q3[i] = q[i * 4 + 3];
    }
    return { count: points.count, props };
};

export { backproject, gaussianProps, intrinsicsAt, PointBuffer, quatOf, VoxelFuser, type BackprojectStats };
