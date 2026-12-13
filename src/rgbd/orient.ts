import type { RgbdFrame, RgbdInfo, RgbdIntrinsics, RgbdReader } from './rgbd-types';

/**
 * A recording turned in 90 degree steps (clockwise, as seen on screen)
 * and mirrored left to right, at decode: a phone held upright records a
 * landscape frame lying on its side. Colour, depth and confidence turn
 * together and the intrinsics with them; a pose turns with the camera,
 * which is rolled about its optical axis.
 *
 * The mirror is of the picture only: a pose is left as it was, since a
 * mirrored camera has no rotation to stand for it. It is for a recording
 * that came out mirrored (a front camera); with poses, turn it off.
 */

type Orientation = { rotate: number, flip: boolean };

const ROTATIONS = [0, 90, 180, 270];

const isIdentity = (o: Orientation) => !o.flip && !(o.rotate % 360);

/** the size of a w x h image once turned */
const orientedSize = (o: Orientation, w: number, h: number): [number, number] => (o.rotate === 90 || o.rotate === 270 ? [h, w] : [w, h]);

/**
 * Where pixel (u, v) of a w x h image goes: the index in the turned
 * image. Written out per case, it is the inner loop of every frame.
 */
const orientIndex = (o: Orientation, w: number, h: number) => {
    const [ow] = orientedSize(o, w, h);
    const flip = o.flip;
    switch (o.rotate) {
        case 90: return (u: number, v: number) => u * ow + (flip ? v : h - 1 - v);
        case 180: return (u: number, v: number) => (h - 1 - v) * ow + (flip ? u : w - 1 - u);
        case 270: return (u: number, v: number) => (w - 1 - u) * ow + (flip ? h - 1 - v : v);
        default: return (u: number, v: number) => v * ow + (flip ? w - 1 - u : u);
    }
};

/** an image's pixels (n channels each) turned */
const orientPixels = <T extends Float32Array | Uint8Array | Uint8ClampedArray>(o: Orientation, data: T, w: number, h: number, n: number): T => {
    const out = new (data.constructor as any)(data.length) as T;
    const at = orientIndex(o, w, h);
    for (let v = 0; v < h; v++) {
        for (let u = 0; u < w; u++) {
            const from = (v * w + u) * n;
            const to = at(u, v) * n;
            for (let c = 0; c < n; c++) out[to + c] = data[from + c];
        }
    }
    return out;
};

/** the intrinsics of the turned image */
const orientIntrinsics = (o: Orientation, k: RgbdIntrinsics): RgbdIntrinsics => {
    const { width: w, height: h } = k;
    let r: RgbdIntrinsics;
    switch (o.rotate) {
        // clockwise: (u, v) -> (h - 1 - v, u)
        case 90: r = { fx: k.fy, fy: k.fx, cx: h - 1 - k.cy, cy: k.cx, width: h, height: w }; break;
        case 180: r = { fx: k.fx, fy: k.fy, cx: w - 1 - k.cx, cy: h - 1 - k.cy, width: w, height: h }; break;
        // (u, v) -> (v, w - 1 - u)
        case 270: r = { fx: k.fy, fy: k.fx, cx: k.cy, cy: w - 1 - k.cx, width: h, height: w }; break;
        default: r = { ...k };
    }
    if (o.flip) r.cx = r.width - 1 - r.cx;
    return r;
};

/**
 * A camera-to-world pose (column-major, OpenCV camera) for the turned
 * image: the camera rolled about its optical axis. Turned 90 clockwise,
 * a point's camera coordinates become x' = -y, y' = x, so the new x axis
 * is the old -y and the new y axis the old x: those are the pose's first
 * two columns.
 */
const orientPose = (o: Orientation, m: ArrayLike<number>): Float32Array => {
    const out = Float32Array.from(m as ArrayLike<number>);
    const x = [m[0], m[1], m[2]], y = [m[4], m[5], m[6]];
    const set = (col: number, v: number[]) => {
        out[col * 4] = v[0]; out[col * 4 + 1] = v[1]; out[col * 4 + 2] = v[2];
    };
    const neg = (v: number[]) => v.map(c => -c);
    switch (o.rotate) {
        case 90: set(0, neg(y)); set(1, x); break;
        case 180: set(0, neg(x)); set(1, neg(y)); break;
        case 270: set(0, y); set(1, neg(x)); break;
        default: break;
    }
    return out;
};

/** a reader whose frames come out turned and mirrored */
class OrientedReader implements RgbdReader {
    readonly inner: RgbdReader;
    private orientation: () => Orientation;

    constructor(inner: RgbdReader, orientation: () => Orientation) {
        this.inner = inner;
        this.orientation = orientation;
    }

    get info(): RgbdInfo {
        const info = this.inner.info;
        const o = this.orientation();
        if (isIdentity(o)) return info;
        const [colorWidth, colorHeight] = orientedSize(o, info.colorWidth, info.colorHeight);
        return { ...info, intrinsics: orientIntrinsics(o, info.intrinsics), colorWidth, colorHeight };
    }

    poseOf(index: number) {
        const pose = this.inner.poseOf?.(index);
        const o = this.orientation();
        return pose && !isIdentity(o) ? orientPose(o, pose) : pose;
    }

    async readFrame(index: number): Promise<RgbdFrame> {
        const frame = await this.inner.readFrame(index);
        const o = this.orientation();
        if (isIdentity(o)) return frame;
        const [width, height] = orientedSize(o, frame.width, frame.height);
        const [colorWidth, colorHeight] = orientedSize(o, frame.colorWidth, frame.colorHeight);
        return {
            depth: orientPixels(o, frame.depth, frame.width, frame.height, 1),
            width,
            height,
            color: orientPixels(o, frame.color, frame.colorWidth, frame.colorHeight, 4),
            colorWidth,
            colorHeight,
            ...(frame.confidence ? { confidence: orientPixels(o, frame.confidence, frame.width, frame.height, 1) } : {}),
            ...(frame.pose ? { pose: orientPose(o, frame.pose) } : {})
        };
    }

    destroy() {
        this.inner.destroy();
    }
}

export { isIdentity, orientedSize, orientIndex, orientIntrinsics, orientPixels, orientPose, OrientedReader, ROTATIONS, type Orientation };
