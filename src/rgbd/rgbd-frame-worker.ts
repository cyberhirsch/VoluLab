/**
 * A packed RGB-D video frame straight to what the GPU draws, in a worker
 * (rgbd-stream.ts runs a few): the decoded picture in, and out the splat
 * data textures' rows (packed as GSplatResource packs them, splat-pack.ts),
 * the centres the sort reads, the deleted mask and the gaussian columns
 * the editor keeps. The main thread only swaps them in and uploads.
 *
 * One row per sampled depth pixel, at a fixed place - row r is pixel r of
 * the strided grid - so every frame of a recording fits the same object
 * and the rows of pixels without depth are marked deleted, not dropped.
 *
 * The maths is backproject.ts's (a disc facing the camera, its depth along
 * the ray set by `shape`, its width by the pixel's footprint and `size`)
 * for a packed video, which has no poses, read through orient.ts's turn.
 * Built as a bundle of its own (rollup.config.mjs); no engine code here.
 */

type FrameBuffers = {
    /** splatColor rows: r, g, b, alpha as halves */
    color: Uint16Array;
    /** transformA rows: x, y, z as float bits, then qx | qy << 16 as halves */
    transformA: Uint32Array;
    /** transformB rows: sigma x, y, z, qz as halves */
    transformB: Uint16Array;
    /** every row's centre, deleted ones at the origin */
    centers: Float32Array;
    /** per row: 0 kept, `deleted` dropped */
    state: Uint8Array;
    /** the gaussian columns in COLUMNS order; none where the job did not ask for them */
    columns: Float32Array[];
};

type FrameJob = {
    id: number;
    /** the picture: a decoded frame, drawn here, or its RGBA already read */
    frame?: VideoFrame;
    rotation?: number;
    rgba?: Uint8ClampedArray;
    fullWidth: number;
    fullHeight: number;
    /** the depth and colour halves: where each starts, and their size */
    depthAt: [number, number];
    colorAt: [number, number];
    width: number;
    height: number;
    encoding: 'hue' | 'grey' | 'grey-inverted';
    rangeNear: number;
    rangeFar: number;
    rotate: number;
    flip: boolean;
    /** intrinsics of the turned depth image */
    fx: number;
    fy: number;
    cx: number;
    cy: number;
    stride: number;
    near: number;
    far: number;
    edge: number;
    shape: number;
    size: number;
    /** the data textures' size, 0 before there are any: then only the columns are written */
    texWidth: number;
    texHeight: number;
    /** the state value of a deleted row */
    deleted: number;
    /**
     * Write the gaussian columns too. While a recording plays and no node
     * stands on its object they are left out: they are what edits and
     * exports read, and the most of the work. The frame shown when it
     * stops is read again with them.
     */
    columns: boolean;
    /** buffers of an earlier frame of the same size, to write into */
    reuse?: FrameBuffers;
};

type FrameResult = {
    id: number;
    rows: number;
    kept: number;
    buffers: FrameBuffers;
    /** the kept rows and their centres, for the sort worker */
    mapping: Uint32Array;
    sortCenters: Float32Array;
    /** bound of the kept centres: min x, y, z, max x, y, z */
    bound: number[];
    stats: { sampled: number, noDepth: number, clipped: number, edges: number, minDepth: number, maxDepth: number };
    /** ms: drawing and reading the picture, decoding depth, the rows */
    readMs: number;
    depthMs: number;
    rowsMs: number;
    error?: string;
};

const COLUMNS = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];

const LATERAL = 0.55;
const RADIAL = 0.15;
const SH_C0 = 0.28209479177387814;
const OPACITY = 0.95;

// FloatPacking.float2Half (PlayCanvas, MIT), inlined for the worker
const f32 = new Float32Array(1);
const i32 = new Int32Array(f32.buffer);
const half = (value: number) => {
    f32[0] = value;
    const x = i32[0];
    let bits = x >> 16 & 32768;
    let m = x >> 12 & 2047;
    const e = x >> 23 & 255;
    if (e < 103) return bits;
    if (e > 142) {
        bits |= 31744;
        bits |= (e === 255 ? 0 : 1) && x & 8388607;
        return bits;
    }
    if (e < 113) {
        m |= 2048;
        bits |= (m >> 114 - e) + (m >> 113 - e & 1);
        return bits;
    }
    bits |= e - 112 << 10 | m >> 1;
    bits += m & 1;
    return bits;
};

// a colour byte as the column (f_dc) and as the texture's half
const DC = new Float32Array(256).map((_, i) => (i / 255 - 0.5) / SH_C0);
const HALF = new Uint16Array(256).map((_, i) => half(i / 255));

/** the rows a frame of this size has at this stride, turned or not */
const rowsOf = (width: number, height: number, stride: number) => Math.ceil(width / stride) * Math.ceil(height / stride);

// a worker's scratch: the picture's canvas or pixels, and the decoded depth
let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;
let pixels = new Uint8ClampedArray(0);
let depthScratch = new Float32Array(0);
// VideoFrame.copyTo converting to RGBA: tried once, kept if it works
let copyRgba = true;

/** the picture as RGBA, from a decoded frame (turned as its track says) */
const readPicture = async (job: FrameJob): Promise<Uint8ClampedArray> => {
    if (job.rgba) return job.rgba;
    const frame = job.frame;
    const w = job.fullWidth, h = job.fullHeight;
    // the frame's own conversion where it can (no turn, square pixels):
    // no canvas, about half the time of drawing and reading one back
    if (copyRgba && !job.rotation && frame.visibleRect?.width === w && frame.visibleRect?.height === h) {
        try {
            if (pixels.length !== w * h * 4) pixels = new Uint8ClampedArray(w * h * 4);
            await frame.copyTo(pixels, { format: 'RGBA', colorSpace: 'srgb' } as any);
            frame.close();
            return pixels;
        } catch {
            copyRgba = false;
        }
    }
    if (!canvas || canvas.width !== w || canvas.height !== h) {
        canvas = new OffscreenCanvas(w, h);
        ctx = canvas.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
    }
    try {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        const r = job.rotation ?? 0;
        if (r) {
            // the track's own rotation, as a canvas sink applies it
            ctx.translate(w / 2, h / 2);
            ctx.rotate(r * Math.PI / 180);
            const sw = r === 90 || r === 270 ? h : w, sh = r === 90 || r === 270 ? w : h;
            ctx.drawImage(frame, -sw / 2, -sh / 2, sw, sh);
        } else {
            ctx.drawImage(frame, 0, 0, w, h);
        }
    } finally {
        frame.close();
    }
    return ctx.getImageData(0, 0, w, h).data;
};

/** depth of the depth half, metres, 0 where there is none (packed-video.ts decodePackedDepth) */
const readDepth = (job: FrameJob, rgba: Uint8ClampedArray) => {
    const { width: w, height: h, fullWidth: stride, encoding } = job;
    const [x0, y0] = job.depthAt;
    if (depthScratch.length !== w * h) depthScratch = new Float32Array(w * h);
    const depth = depthScratch;
    const near = job.rangeNear, span = job.rangeFar - job.rangeNear;
    for (let y = 0; y < h; y++) {
        let i = ((y0 + y) * stride + x0) * 4;
        let o = y * w;
        for (let x = 0; x < w; x++, i += 4, o++) {
            const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
            let t: number;
            if (encoding === 'hue') {
                const max = r > g ? (r > b ? r : b) : (g > b ? g : b);
                const min = r < g ? (r < b ? r : b) : (g < b ? g : b);
                const delta = max - min;
                // saturation and value at least 0.3
                if (max < 76.5 || delta < 0.3 * max) {
                    depth[o] = 0;
                    continue;
                }
                let hue;
                // (g - b) / delta is within -1..1: no modulo needed
                if (max === r) hue = (g - b) / delta;
                else if (max === g) hue = (b - r) / delta + 2;
                else hue = (r - g) / delta + 4;
                t = (hue < 0 ? hue + 6 : hue) / 6;
            } else {
                const grey = (r + g + b) / 765;
                if (grey < 1 / 255) {
                    depth[o] = 0;
                    continue;
                }
                t = encoding === 'grey' ? grey : 1 - grey;
            }
            depth[o] = t > 0.985 ? 0 : near + t * span;
        }
    }
    return depth;
};

/**
 * What a row is, worked out once for a size, turn, stride and camera:
 * the stored frame's depth pixel it reads and where its colour is, its
 * view ray over depth (x / d, y / d), the gaussian's rotation onto that
 * ray as the texture packs it - the same for every frame, since a ray
 * only depends on the pixel - and which neighbours the pixel has.
 */
type Grid = {
    key: string;
    rows: number;
    src: Uint32Array;
    col: Uint32Array;
    ax: Float32Array;
    ay: Float32Array;
    qxy: Uint32Array;
    sides: Uint8Array;
};

let grid: Grid | null = null;

const gridOf = (job: FrameJob): Grid => {
    const { width: w, height: h, fullWidth, rotate, flip, fx, fy, cx: kcx, cy: kcy } = job;
    const s = Math.max(1, Math.round(job.stride));
    const [colX, colY] = job.colorAt;
    const key = [w, h, fullWidth, rotate, flip, fx, fy, kcx, kcy, s, colX, colY].join(',');
    if (grid?.key === key) return grid;
    const turned = rotate === 90 || rotate === 270;
    const ow = turned ? h : w, oh = turned ? w : h;
    const rows = rowsOf(ow, oh, s);
    const g: Grid = {
        key,
        rows,
        src: new Uint32Array(rows),
        col: new Uint32Array(rows),
        ax: new Float32Array(rows),
        ay: new Float32Array(rows),
        qxy: new Uint32Array(rows),
        sides: new Uint8Array(rows)
    };
    for (let ov = 0, row = 0; ov < oh; ov += s) {
        for (let ou = 0; ou < ow; ou += s, row++) {
            // the pixel of the stored frame this turned pixel shows (orient.ts)
            const fu = flip ? ow - 1 - ou : ou;
            let u: number, v: number;
            if (rotate === 90) {
                u = ov; v = h - 1 - fu;
            } else if (rotate === 180) {
                u = w - 1 - fu; v = h - 1 - ov;
            } else if (rotate === 270) {
                u = w - 1 - ov; v = fu;
            } else {
                u = fu; v = ov;
            }
            g.src[row] = v * w + u;
            g.col[row] = ((colY + v) * fullWidth + colX + u) * 4;
            g.sides[row] = (u > 0 ? 1 : 0) | (u < w - 1 ? 2 : 0) | (v > 0 ? 4 : 0) | (v < h - 1 ? 8 : 0);
            const x = (ou - kcx) / fx, y = (ov - kcy) / fy;
            g.ax[row] = x;
            g.ay[row] = y;
            // (1 + rz, -ry, rx, 0) normalised; w >= 0, the hemisphere the packing keeps
            const il = 1 / Math.sqrt(x * x + y * y + 1);
            const qn = 1 / Math.sqrt(2 * (1 + il));
            g.qxy[row] = (half(-y * il * qn) | half(x * il * qn) << 16) >>> 0;
        }
    }
    grid = g;
    return g;
};

const buffersFor = (job: FrameJob, rows: number): FrameBuffers => {
    const texels = job.texWidth * job.texHeight;
    const r = job.reuse;
    const fits = r && r.centers.length === rows * 3 && r.color.length === texels * 4;
    const columns = (): Float32Array[] => (job.columns ? COLUMNS.map(() => new Float32Array(rows)) : []);
    if (fits) {
        if (job.columns && r.columns.length !== COLUMNS.length) r.columns = columns();
        return r;
    }
    return {
        color: new Uint16Array(texels * 4),
        transformA: new Uint32Array(texels * 4),
        transformB: new Uint16Array(texels * 4),
        centers: new Float32Array(rows * 3),
        state: new Uint8Array(rows),
        columns: columns()
    };
};

const buildFrame = async (job: FrameJob): Promise<FrameResult> => {
    const t0 = performance.now();
    const rgba = await readPicture(job);
    const t1 = performance.now();
    const depth = readDepth(job, rgba);
    const t2 = performance.now();

    const { width: w, height: h, edge, deleted } = job;
    const g = gridOf(job);
    const rows = g.rows;
    const B = buffersFor(job, rows);
    const packTextures = job.texWidth > 0;
    const writeColumns = job.columns;
    const { color, transformA, transformB, centers, state, columns } = B;
    const af = new Float32Array(transformA.buffer);
    const [X, Y, Z, R, G, Bl, O, S0, S1, S2, Q0, Q1, Q2, Q3] = columns;
    const { src, col, ax, ay, qxy, sides } = g;
    const mapping = new Uint32Array(rows);
    const near = job.near, far = job.far;
    const s = Math.max(1, Math.round(job.stride));
    const radial = RADIAL + (LATERAL - RADIAL) * job.shape;
    const logit = Math.log(OPACITY / (1 - OPACITY));
    const alpha = half(OPACITY);
    // the sizes are the depth times a constant; their logs log(d) plus one
    const lateralOf = s * job.size * LATERAL / job.fx, radialOf = s * job.size * radial / job.fx;
    const logLateral = Math.log(lateralOf), logRadial = Math.log(radialOf);
    const stats = { sampled: 0, noDepth: 0, clipped: 0, edges: 0, minDepth: Infinity, maxDepth: 0 };
    let minDepth = Infinity, maxDepth = 0, noDepth = 0, clipped = 0, edges = 0;
    let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
    let kept = 0;

    for (let row = 0; row < rows; row++) {
        const i = src[row];
        const d = depth[i];
        let keep = d > 0;
        if (!keep) {
            noDepth++;
        } else {
            if (d < minDepth) minDepth = d;
            if (d > maxDepth) maxDepth = d;
            if ((near > 0 && d < near) || (far > 0 && d > far)) {
                clipped++;
                keep = false;
            } else if (edge > 0) {
                // a depth jump to a neighbour in the stored frame: an edge,
                // or a flying pixel between two surfaces (backproject.ts)
                const limit = edge * d;
                const on = sides[row];
                let n;
                if (((on & 1) && (n = depth[i - 1]) > 0 && Math.abs(n - d) > limit) ||
                    ((on & 2) && (n = depth[i + 1]) > 0 && Math.abs(n - d) > limit) ||
                    ((on & 4) && (n = depth[i - w]) > 0 && Math.abs(n - d) > limit) ||
                    ((on & 8) && (n = depth[i + w]) > 0 && Math.abs(n - d) > limit)) {
                    edges++;
                    keep = false;
                }
            }
        }
        if (!keep) {
            // deleted: neither sorted nor drawn nor exported, so the rest of
            // the row may keep what an earlier frame left
            state[row] = deleted;
            if (writeColumns) {
                // a placeholder for the editor's columns: nothing, nowhere
                X[row] = 0; Y[row] = 0; Z[row] = 0; R[row] = 0; G[row] = 0; Bl[row] = 0;
                O[row] = -20; S0[row] = -20; S1[row] = -20; S2[row] = -20;
                Q0[row] = 1; Q1[row] = 0; Q2[row] = 0; Q3[row] = 0;
            }
            continue;
        }

        // camera space, in the turned image's camera
        const x = d * ax[row];
        const y = d * ay[row];
        const z = d;
        const ci = col[row];
        const cr = rgba[ci], cg = rgba[ci + 1], cb = rgba[ci + 2];

        state[row] = 0;
        mapping[kept++] = row;
        const r3 = row * 3;
        centers[r3] = x; centers[r3 + 1] = y; centers[r3 + 2] = z;
        if (x < mnx) mnx = x;
        if (x > mxx) mxx = x;
        if (y < mny) mny = y;
        if (y > mxy) mxy = y;
        if (z < mnz) mnz = z;
        if (z > mxz) mxz = z;
        if (writeColumns) {
            // the gaussian's z axis onto the view ray: (1 + rz, -ry, rx, 0),
            // whose length is sqrt(2 (1 + rz)) for a unit ray
            const il = 1 / Math.sqrt(ax[row] * ax[row] + ay[row] * ay[row] + 1);
            const qn = 1 / Math.sqrt(2 * (1 + il));
            X[row] = x; Y[row] = y; Z[row] = z;
            R[row] = DC[cr]; G[row] = DC[cg]; Bl[row] = DC[cb];
            O[row] = logit;
            const ld = Math.log(d);
            S0[row] = ld + logLateral; S1[row] = ld + logLateral; S2[row] = ld + logRadial;
            Q0[row] = (1 + il) * qn; Q1[row] = -ay[row] * il * qn; Q2[row] = ax[row] * il * qn; Q3[row] = 0;
        }
        if (packTextures) {
            const t4 = row * 4;
            color[t4] = HALF[cr]; color[t4 + 1] = HALF[cg]; color[t4 + 2] = HALF[cb]; color[t4 + 3] = alpha;
            af[t4] = x; af[t4 + 1] = y; af[t4 + 2] = z;
            transformA[t4 + 3] = qxy[row];
            const hl = half(d * lateralOf);
            transformB[t4] = hl; transformB[t4 + 1] = hl; transformB[t4 + 2] = half(d * radialOf); transformB[t4 + 3] = 0;
        }
    }
    stats.minDepth = minDepth;
    stats.maxDepth = maxDepth;
    stats.noDepth = noDepth;
    stats.clipped = clipped;
    stats.edges = edges;

    const sortCenters = new Float32Array(kept * 3);
    for (let k = 0; k < kept; k++) {
        const r3 = mapping[k] * 3;
        sortCenters[k * 3] = centers[r3];
        sortCenters[k * 3 + 1] = centers[r3 + 1];
        sortCenters[k * 3 + 2] = centers[r3 + 2];
    }
    const t3 = performance.now();
    if (!Number.isFinite(stats.minDepth)) stats.minDepth = 0;
    stats.sampled = rows;
    return {
        id: job.id,
        rows,
        kept,
        buffers: B,
        mapping: mapping.slice(0, kept),
        sortCenters,
        bound: kept ? [mnx, mny, mnz, mxx, mxy, mxz] : [0, 0, 0, 0, 0, 0],
        stats,
        readMs: t1 - t0,
        depthMs: t2 - t1,
        rowsMs: t3 - t2
    };
};

/** what goes to or from a worker without a copy */
type Handover = (ArrayBuffer | VideoFrame)[];

const buffersOf = (b: FrameBuffers): ArrayBuffer[] => [b.color, b.transformA, b.transformB, b.centers, b.state, ...b.columns].map(a => a.buffer as ArrayBuffer);

/** what a result hands over without a copy */
const transferOf = (r: FrameResult): Handover => {
    const b = r.buffers;
    return [...buffersOf(b), r.mapping.buffer as ArrayBuffer, r.sortCenters.buffer as ArrayBuffer];
};

// in a worker: answer jobs
if (typeof self !== 'undefined' && typeof (self as any).WorkerGlobalScope !== 'undefined' && self instanceof (self as any).WorkerGlobalScope) {
    self.onmessage = async (message: MessageEvent<FrameJob | { ping: true }>) => {
        const job = message.data as FrameJob;
        if ((message.data as any).ping) {
            (self as any).postMessage({ pong: true });
            return;
        }
        try {
            const result = await buildFrame(job);
            (self as any).postMessage(result, transferOf(result));
        } catch (error) {
            job.frame?.close();
            (self as any).postMessage({ id: job.id, error: String(error?.message ?? error) });
        }
    };
}

export { buffersOf, buildFrame, COLUMNS, rowsOf, transferOf, type FrameBuffers, type FrameJob, type FrameResult, type Handover };
