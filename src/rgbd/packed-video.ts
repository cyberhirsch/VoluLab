import { ALL_FORMATS, BlobSource, CanvasSink, Input, type InputVideoTrack, type WrappedCanvas } from 'mediabunny';

import { intrinsicsAt } from './backproject';
import type { PackedEncoding, PackedLayout, RgbdFrame, RgbdInfo, RgbdIntrinsics, RgbdReader, RgbdSettings } from './rgbd-types';

/**
 * Packed RGB-D video: colour and depth side by side (or one above the
 * other) in each frame of an mp4 or webm, decoded with WebCodecs through
 * mediabunny.
 *
 * - Record3D's RGBD mp4 export: depth on the left, colour on the right,
 *   depth as hue over 0..3 m (red, the far end, is also "no depth"); the
 *   camera's K is in a metadata.json beside it or in the mp4's metadata.
 * - Depthkit's combined-per-pixel export: colour on top, depth below as
 *   hue between the metadata's nearClip and farClip; the metadata file
 *   (.txt or .json) gives the depth camera's focal length and centre.
 * - Anything else: the layout, the encoding (hue or grey), the range and
 *   the field of view are the node's settings.
 */

/** what a packed video's metadata says, where it says anything */
type PackedHints = {
    source?: 'record3d' | 'depthkit';
    layout?: PackedLayout;
    encoding?: PackedEncoding;
    rangeNear?: number;
    rangeFar?: number;
    /** intrinsics of the depth half, in its own pixels (scaled if the half is another size) */
    intrinsics?: RgbdIntrinsics;
};

const num = (v: any) => (Number.isFinite(Number(v)) ? Number(v) : undefined);

/** read a Record3D or Depthkit metadata file, or a JSON found in the mp4's tags */
const hintsFromMetadata = (text: string): PackedHints | null => {
    let json: any;
    try {
        json = JSON.parse(text);
    } catch {
        return null;
    }
    // Depthkit: one perspective, or the older flat layout
    const dk = Array.isArray(json?.perspectives) ? json.perspectives[0] : json;
    if (dk?.depthFocalLength && dk?.depthImageSize) {
        const size = dk.depthImageSize;
        return {
            source: 'depthkit',
            layout: 'depth-bottom',
            encoding: 'hue',
            rangeNear: num(dk.nearClip) ?? 0,
            rangeFar: num(dk.farClip) ?? 3,
            intrinsics: {
                fx: num(dk.depthFocalLength.x),
                fy: num(dk.depthFocalLength.y),
                cx: num(dk.depthPrincipalPoint?.x) ?? size.x / 2,
                cy: num(dk.depthPrincipalPoint?.y) ?? size.y / 2,
                width: num(size.x),
                height: num(size.y)
            }
        };
    }
    // Record3D: K column-major at the colour image's size
    if (Array.isArray(json?.K) && json.K.length === 9) {
        const K = json.K.map(Number);
        const width = num(json.w) ?? num(json.width) ?? 2 * K[6];
        const height = num(json.h) ?? num(json.height) ?? 2 * K[7];
        return {
            source: 'record3d',
            layout: 'depth-left',
            encoding: 'hue',
            rangeNear: 0,
            rangeFar: num(json.maxDepth) ?? 3,
            intrinsics: { fx: K[0], fy: K[4], cx: K[6], cy: K[7], width, height }
        };
    }
    return null;
};

/** a JSON object somewhere in a tag's text or bytes */
const jsonIn = (value: unknown): string | null => {
    const text = typeof value === 'string' ? value : (value instanceof Uint8Array ? new TextDecoder().decode(value) : null);
    if (!text) return null;
    const at = text.indexOf('{');
    const end = text.lastIndexOf('}');
    return at >= 0 && end > at ? text.slice(at, end + 1) : null;
};

/** Record3D or Depthkit metadata in a video's own tags, if it has any */
const hintsFromTags = async (input: Input): Promise<PackedHints | null> => {
    try {
        const tags = await input.getMetadataTags();
        for (const value of [tags.comment, tags.description, ...Object.values(tags.raw ?? {})]) {
            const json = jsonIn(value);
            const hints = json ? hintsFromMetadata(json) : null;
            if (hints) return hints;
        }
    } catch {
        // no tags to read
    }
    return null;
};

/** hue of an 8-bit RGB triple, 0..1, with saturation and value */
const hsv = (r: number, g: number, b: number) => {
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const delta = max - min;
    let h = 0;
    if (delta > 0) {
        if (max === r) h = ((g - b) / delta) % 6;
        else if (max === g) h = (b - r) / delta + 2;
        else h = (r - g) / delta + 4;
        h /= 6;
        if (h < 0) h += 1;
    }
    return { h, s: max ? delta / max : 0, v: max / 255 };
};

/** the two halves of a frame: where the depth and the colour are */
const halves = (layout: PackedLayout, width: number, height: number) => {
    const side = layout === 'depth-left' || layout === 'depth-right';
    const w = side ? Math.floor(width / 2) : width;
    const h = side ? height : Math.floor(height / 2);
    const depthFirst = layout === 'depth-left' || layout === 'depth-top';
    const second = side ? [w, 0] : [0, h];
    return {
        w,
        h,
        depth: depthFirst ? [0, 0] : second,
        color: depthFirst ? second : [0, 0]
    };
};

/**
 * Depth from one packed frame's depth half, in metres; 0 where it holds
 * none: black or grey for hue (no saturation), the far end of the range
 * (Record3D writes missing depth there).
 */
const decodePackedDepth = (rgba: Uint8ClampedArray, stride: number, x0: number, y0: number, w: number, h: number, encoding: PackedEncoding, near: number, far: number) => {
    const depth = new Float32Array(w * h);
    const span = far - near;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = ((y0 + y) * stride + x0 + x) * 4;
            const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
            let t: number;
            if (encoding === 'hue') {
                const c = hsv(r, g, b);
                if (c.s < 0.3 || c.v < 0.3) continue;
                t = c.h;
            } else {
                const grey = (r + g + b) / (3 * 255);
                if (grey < 1 / 255) continue;
                t = encoding === 'grey' ? grey : 1 - grey;
            }
            if (t > 0.985) continue;
            depth[y * w + x] = near + t * span;
        }
    }
    return depth;
};

class PackedVideoReader implements RgbdReader {
    info: RgbdInfo;
    hints: PackedHints;
    private input: Input;
    private sink: CanvasSink;
    private first: number;
    private settings: RgbdSettings;
    private canvas: OffscreenCanvas;
    private ctx: OffscreenCanvasRenderingContext2D;
    // sequential playback walks one decoder forward instead of seeking
    private iter: AsyncGenerator<WrappedCanvas, void, unknown> | null = null;
    private iterNext = -1;
    private queue: Promise<unknown> = Promise.resolve();

    private constructor(input: Input, sink: CanvasSink, first: number, info: RgbdInfo, hints: PackedHints, settings: RgbdSettings) {
        this.input = input;
        this.sink = sink;
        this.first = first;
        this.info = info;
        this.hints = hints;
        this.settings = settings;
        this.canvas = new OffscreenCanvas(1, 1);
        this.ctx = this.canvas.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
    }

    /** read a video's track and metadata; `meta` is a metadata file dropped with it */
    static async open(file: Blob, settings: RgbdSettings, meta?: string): Promise<PackedVideoReader> {
        const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
        const track: InputVideoTrack = await input.getPrimaryVideoTrack();
        if (!track) throw new Error('no video track');
        if (!(await track.canDecode())) throw new Error('this browser cannot decode the video');

        let hints: PackedHints = (meta && hintsFromMetadata(meta)) || await hintsFromTags(input);
        const width = track.displayWidth, height = track.displayHeight;
        // side by side when wide, one above the other when not
        hints ??= { layout: width / height > 1.2 ? 'depth-left' : 'depth-bottom' };

        const stats = await track.computePacketStats(120);
        const fps = stats.averagePacketRate > 0 ? Math.round(stats.averagePacketRate * 100) / 100 : 30;
        const first = await track.getFirstTimestamp();
        const duration = await track.computeDuration();
        const frameCount = Math.max(1, Math.round((duration - first) * fps));

        const sink = new CanvasSink(track, { poolSize: 2 });
        const reader = new PackedVideoReader(input, sink, first, null, hints, settings);
        reader.info = reader.infoFor(settings, width, height, fps, frameCount);
        return reader;
    }

    private infoFor(settings: RgbdSettings, width: number, height: number, fps: number, frameCount: number): RgbdInfo {
        const { w, h } = halves(settings.layout, width, height);
        let intrinsics: RgbdIntrinsics;
        if (this.hints.intrinsics?.fx) {
            intrinsics = intrinsicsAt(this.hints.intrinsics, w, h);
        } else {
            const f = h / 2 / Math.tan(settings.fov / 2 * Math.PI / 180);
            intrinsics = { fx: f, fy: f, cx: (w - 1) / 2, cy: (h - 1) / 2, width: w, height: h };
        }
        return {
            format: this.hints.source ? `video (${this.hints.source})` : 'video',
            frameCount,
            fps,
            intrinsics,
            colorWidth: w,
            colorHeight: h,
            depthRange: [settings.rangeNear, settings.rangeFar],
            hasPoses: false,
            hasConfidence: false
        };
    }

    /** the packing settings changed: the halves and the camera follow */
    setSettings(settings: RgbdSettings) {
        this.settings = settings;
        const full = this.fullSize;
        if (full) this.info = this.infoFor(settings, full[0], full[1], this.info.fps, this.info.frameCount);
    }

    private fullSize: [number, number] | null = null;

    private async canvasAt(index: number): Promise<WrappedCanvas | null> {
        const fps = this.info.fps;
        // a little before the frame's start, so rounding never lands on the next
        const time = this.first + (index + 0.25) / fps;
        if (!this.iter || index < this.iterNext || index > this.iterNext + 8) {
            await this.iter?.return();
            this.iter = this.sink.canvases(this.first + index / fps - 0.25 / fps);
            this.iterNext = index;
        }
        let wrapped: WrappedCanvas | null = null;
        while (this.iterNext <= index) {
            const { value, done } = await this.iter.next();
            if (done) {
                this.iter = null;
                break;
            }
            wrapped = value as WrappedCanvas;
            // a frame the stream skips (variable rate) still counts once
            this.iterNext = Math.max(this.iterNext + 1, Math.round((wrapped.timestamp - this.first) * fps) + 1);
        }
        return wrapped ?? await this.sink.getCanvas(time);
    }

    readFrame(index: number): Promise<RgbdFrame> {
        // one decoder: frames are read one after another
        const next = this.queue.then(() => this.read(index));
        this.queue = next.catch((): void => undefined);
        return next;
    }

    private async read(index: number): Promise<RgbdFrame> {
        const wrapped = await this.canvasAt(Math.max(0, Math.min(this.info.frameCount - 1, index)));
        if (!wrapped) throw new Error(`frame ${index} did not decode`);
        const source = wrapped.canvas;
        const width = source.width, height = source.height;
        if (!this.fullSize || this.fullSize[0] !== width || this.fullSize[1] !== height) {
            this.fullSize = [width, height];
            this.info = this.infoFor(this.settings, width, height, this.info.fps, this.info.frameCount);
        }
        if (this.canvas.width !== width || this.canvas.height !== height) {
            this.canvas.width = width;
            this.canvas.height = height;
        }
        this.ctx.drawImage(source as any, 0, 0);
        const rgba = this.ctx.getImageData(0, 0, width, height).data;
        const s = this.settings;
        const { w, h, depth: dAt, color: cAt } = halves(s.layout, width, height);
        const depth = decodePackedDepth(rgba, width, dAt[0], dAt[1], w, h, s.encoding, s.rangeNear, s.rangeFar);
        const color = new Uint8ClampedArray(w * h * 4);
        for (let y = 0; y < h; y++) {
            const from = ((cAt[1] + y) * width + cAt[0]) * 4;
            color.set(rgba.subarray(from, from + w * 4), y * w * 4);
        }
        return { depth, width: w, height: h, color, colorWidth: w, colorHeight: h };
    }

    destroy() {
        this.iter?.return().catch((): void => undefined);
        this.iter = null;
        this.input.dispose?.();
    }
}

// ---- telling a packed RGB-D video from camera footage --------------------

type HalfStats = {
    /** share of the half that is not black */
    lit: number;
    /** of the lit pixels: share without colour, share of pure hue (hue-coded depth) */
    grey: number;
    hue: number;
    /** mean step of luminance to the next pixel: depth maps are smooth */
    roughness: number;
    luma: Float32Array;
};

const halfStats = (rgba: Uint8ClampedArray, stride: number, x0: number, y0: number, w: number, h: number): HalfStats => {
    let lit = 0, grey = 0, hue = 0, rough = 0, steps = 0;
    const luma = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = ((y0 + y) * stride + x0 + x) * 4;
            const c = hsv(rgba[i], rgba[i + 1], rgba[i + 2]);
            const l = (0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]) / 255;
            luma[y * w + x] = l;
            if (x > 0) {
                rough += Math.abs(l - luma[y * w + x - 1]);
                steps++;
            }
            if (c.v < 0.12) continue;
            lit++;
            if (c.s < 0.08) grey++;
            // hue-coded depth is pure hue: fully saturated, full value
            if (c.s > 0.8 && c.v > 0.8) hue++;
        }
    }
    return { lit: lit / (w * h), grey: lit ? grey / lit : 0, hue: lit ? hue / lit : 0, roughness: steps ? rough / steps : 0, luma };
};

const correlation = (a: Float32Array, b: Float32Array) => {
    let ma = 0, mb = 0;
    for (let i = 0; i < a.length; i++) {
        ma += a[i];
        mb += b[i];
    }
    ma /= a.length;
    mb /= b.length;
    let ab = 0, aa = 0, bb = 0;
    for (let i = 0; i < a.length; i++) {
        const da = a[i] - ma, db = b[i] - mb;
        ab += da * db;
        aa += da * da;
        bb += db * db;
    }
    return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : 0;
};

type Sniffed = {
    /** sure it is packed RGB-D, sure it is not, or cannot tell */
    verdict: 'rgbd' | 'unsure' | 'video';
    layout: PackedLayout;
    encoding: PackedEncoding;
    score: number;
};

/**
 * How RGB-D-like one frame is, for each way it could be packed: one half
 * hue-coded or grey and smooth (depth), the other in colour and not the
 * same picture. A score of 2 is sure, 1 is a maybe, 0 is no.
 */
const sniffFrame = (rgba: Uint8ClampedArray, width: number, height: number): Sniffed => {
    let best: Sniffed = { verdict: 'video', layout: width / height > 1.2 ? 'depth-left' : 'depth-bottom', encoding: 'hue', score: 0 };
    for (const layout of ['depth-left', 'depth-right', 'depth-top', 'depth-bottom'] as PackedLayout[]) {
        const { w, h, depth: dAt, color: cAt } = halves(layout, width, height);
        if (w < 8 || h < 8) continue;
        const d = halfStats(rgba, width, dAt[0], dAt[1], w, h);
        const c = halfStats(rgba, width, cAt[0], cAt[1], w, h);
        if (d.lit < 0.2) continue;
        // the same picture twice (a stereo pair, a black and white one): not
        // depth and colour, which can correlate but are not alike in colour
        const same = c.grey > 0.9 && Math.abs(correlation(d.luma, c.luma)) > 0.9;
        let score = 0, encoding: PackedEncoding = 'hue';
        if (d.hue > 0.85 && c.hue < 0.5 && !same) {
            score = 2;
        } else if (d.hue > 0.6 && c.hue < d.hue - 0.3 && !same) {
            score = 1;
        }
        if (score < 2 && d.grey > 0.97 && !same) {
            encoding = 'grey';
            const smooth = d.roughness < c.roughness * 0.6;
            score = c.grey < 0.6 && smooth ? 2 : (smooth || c.grey < 0.6 ? 1 : score);
        }
        if (score > best.score) best = { verdict: score === 2 ? 'rgbd' : 'unsure', layout, encoding, score };
    }
    return best;
};

/**
 * Look at a video's first frames and say whether it is a packed RGB-D
 * video, and packed how. Grey depth is taken as black near; the node's
 * encoding setting turns it round.
 */
const sniffPackedVideo = async (file: Blob): Promise<Sniffed> => {
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    try {
        const track = await input.getPrimaryVideoTrack();
        if (!track || !(await track.canDecode())) return { verdict: 'video', layout: 'depth-left', encoding: 'hue', score: 0 };
        // the recording app's own metadata settles it
        const hints = await hintsFromTags(input);
        if (hints) return { verdict: 'rgbd', layout: hints.layout ?? 'depth-left', encoding: hints.encoding ?? 'hue', score: 3 };
        const width = 192;
        const height = Math.max(8, Math.round(width * track.displayHeight / track.displayWidth / 2) * 2);
        const sink = new CanvasSink(track, { width, height, fit: 'fill' });
        const first = await track.getFirstTimestamp();
        const canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
        const looks: Sniffed[] = [];
        for (const t of [first, first + 1]) {
            const wrapped = await sink.getCanvas(t);
            if (!wrapped) continue;
            ctx.drawImage(wrapped.canvas as any, 0, 0, width, height);
            looks.push(sniffFrame(ctx.getImageData(0, 0, width, height).data, width, height));
        }
        if (!looks.length) return { verdict: 'video', layout: 'depth-left', encoding: 'hue', score: 0 };
        // both frames have to agree to be sure
        const [a, b] = looks;
        if (!b || (a.verdict === b.verdict && a.layout === b.layout)) return a;
        const best = a.score >= b.score ? a : b;
        return best.score ? { ...best, verdict: 'unsure' } : best;
    } finally {
        input.dispose?.();
    }
};

/** the settings a packed video's metadata implies, over the node's */
const applyHints = (settings: RgbdSettings, hints: PackedHints): RgbdSettings => ({
    ...settings,
    ...(hints.layout ? { layout: hints.layout } : {}),
    ...(hints.encoding ? { encoding: hints.encoding } : {}),
    ...(hints.rangeNear !== undefined ? { rangeNear: hints.rangeNear } : {}),
    ...(hints.rangeFar !== undefined ? { rangeFar: hints.rangeFar } : {})
});

/** does a metadata file's text belong to a packed RGB-D video */
const isPackedMetadata = (text: string) => !!hintsFromMetadata(text);

export { applyHints, decodePackedDepth, halves, hintsFromMetadata, hsv, isPackedMetadata, PackedVideoReader, sniffFrame, sniffPackedVideo, type PackedHints, type Sniffed };
