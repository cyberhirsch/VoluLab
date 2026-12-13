import { DatasetOp, isDatasetInput, PoseOp, type DatasetInput, type OutputSpec, type PortSpec } from '../edit-ops';
import type { Scene } from '../scene';
import type { Splat } from '../splat';
import { intrinsicsAt } from './backproject';
import { decodeColor } from './depth-images';
import { OrientedReader } from './orient';
import type { RgbdOrigin } from './rgbd-source';
import { defaultRgbdSettings, type RgbdFrame, type RgbdInfo, type RgbdIntrinsics, type RgbdReader, type RgbdSettings } from './rgbd-types';

/**
 * The two nodes an RGB-D recording becomes.
 *
 * The import node (RgbdImportOp) only reads the recording and hands on
 * its streams, each from an output of its own: rgb (the colour frames, as
 * photos, so they can also go to a resize, crop or pose node), depth,
 * cameras (intrinsics, and per-frame poses where the recording has them)
 * and confidence (where it has that). A packed video's packing - layout,
 * encoding, range - is how it is read, so it is set here.
 *
 * The points node (RgbdPointsOp) takes rgb, depth, cameras and
 * confidence in and turns the pixels into gaussians: frame by frame on
 * the timeline, or fused into one cloud. It holds the conversion settings
 * and makes an object, played beside the rest of the scene.
 *
 * Its cameras can also come from a pose node: the cameras it found, one
 * per frame in order, then stand for the recording's.
 */

/** an RGB-D recording's import node: a capture import node with more outputs */
class RgbdImportOp extends DatasetOp {
    name = 'rgbdImport';
    origin: RgbdOrigin;
    reader: RgbdReader | null = null;
    /** how a packed video is read, and how the recording is turned; the rest of the fields are unused here */
    packing: RgbdSettings;
    private oriented: OrientedReader | null = null;

    constructor(origin: RgbdOrigin, packing: RgbdSettings = defaultRgbdSettings()) {
        super(null, origin.name);
        this.origin = origin;
        this.packing = packing;
    }

    /**
     * The recording as every output hands it on: turned and mirrored as
     * set (orient.ts). `reader` is the recording as it is stored.
     */
    get frames(): RgbdReader | null {
        if (!this.reader) return null;
        if (this.oriented?.inner !== this.reader) this.oriented = new OrientedReader(this.reader, () => this.packing);
        return this.oriented;
    }

    get info(): RgbdInfo | null {
        return this.frames?.info ?? null;
    }

    /** what it hands on, by output; only what the recording has */
    get outputPorts(): OutputSpec[] {
        const info = this.info;
        return [
            { name: 'rgb', label: 'rgb', kind: 'images' },
            { name: 'depth', label: 'depth', kind: 'depth' },
            { name: 'cameras', label: 'cameras', kind: 'rgbd-cameras' },
            ...(info?.hasConfidence ? [{ name: 'confidence', label: 'confidence', kind: 'confidence' } as OutputSpec] : [])
        ];
    }

    get outputLabel(): string {
        return undefined;
    }

    get sourceLabel() {
        const info = this.info;
        return info ? `${this.sourceName} · ${info.frameCount} frames` : this.sourceName;
    }

    destroy() {
        super.destroy();
        this.reader?.destroy();
        this.reader = null;
    }
}

/** one of the frames a pose node posed, as camera-to-world (OpenCV) and intrinsics */
const poseCameraAt = (pose: PoseOp, index: number) => {
    const cams = pose.cameras ?? [];
    const c = cams[Math.min(cams.length - 1, index)];
    if (!c) return null;
    const m = new Float32Array([
        c.right[0], c.right[1], c.right[2], 0,
        c.down[0], c.down[1], c.down[2], 0,
        c.forward[0], c.forward[1], c.forward[2], 0,
        c.center[0], c.center[1], c.center[2], 1
    ]);
    const k: RgbdIntrinsics = { fx: c.fx, fy: c.fy, cx: (c.width - 1) / 2, cy: (c.height - 1) / 2, width: c.width, height: c.height };
    return { pose: m, intrinsics: k };
};

/**
 * What a points node reads: the depth input's frames, with the colour,
 * the cameras and the confidence taken from the inputs those are wired
 * to. Unwired rgb draws grey; unwired cameras fall back on the depth
 * recording's intrinsics, with no poses.
 */
class WiredReader implements RgbdReader {
    private op: RgbdPointsOp;
    private colorCache = new Map<number, Promise<{ width: number, height: number, data: Uint8ClampedArray }>>();

    constructor(op: RgbdPointsOp) {
        this.op = op;
    }

    private get depthReader() {
        return this.op.depthOp?.frames ?? null;
    }

    get info(): RgbdInfo {
        const d = this.depthReader.info;
        const cams = this.op.camerasOp;
        let intrinsics = d.intrinsics;
        let hasPoses = false;
        if (cams instanceof RgbdImportOp && cams.info) {
            intrinsics = intrinsicsAt(cams.info.intrinsics, d.intrinsics.width, d.intrinsics.height);
            hasPoses = cams.info.hasPoses;
        } else if (cams instanceof PoseOp) {
            const first = poseCameraAt(cams, 0);
            if (first) intrinsics = intrinsicsAt(first.intrinsics, d.intrinsics.width, d.intrinsics.height);
            hasPoses = !!first;
        }
        const rgb = this.op.rgbOp;
        return {
            ...d,
            intrinsics,
            hasPoses,
            hasConfidence: !!this.op.confidenceOp?.info?.hasConfidence,
            ...(rgb instanceof RgbdImportOp && rgb.info ? { colorWidth: rgb.info.colorWidth, colorHeight: rgb.info.colorHeight } : {})
        };
    }

    private async colorOf(index: number, frame: RgbdFrame) {
        const rgb = this.op.rgbOp;
        if (rgb === this.op.depthOp) return { width: frame.colorWidth, height: frame.colorHeight, data: frame.color };
        if (rgb instanceof RgbdImportOp && rgb.frames) {
            const f = await rgb.frames.readFrame(index);
            return { width: f.colorWidth, height: f.colorHeight, data: f.color };
        }
        const images = (rgb?.source as any)?.kind === 'images' ? (rgb.source as any).images as { data: Blob }[] : null;
        if (images?.length) {
            const k = Math.min(images.length - 1, index);
            let decoded = this.colorCache.get(k);
            if (!decoded) {
                decoded = decodeColor(images[k].data);
                this.colorCache.set(k, decoded);
                while (this.colorCache.size > 4) this.colorCache.delete(this.colorCache.keys().next().value);
            }
            return await decoded;
        }
        // nothing wired: grey
        return { width: 1, height: 1, data: new Uint8ClampedArray([180, 180, 180, 255]) };
    }

    async readFrame(index: number): Promise<RgbdFrame> {
        const frame = await this.depthReader.readFrame(index);
        const color = await this.colorOf(index, frame);
        const cams = this.op.camerasOp;
        let pose: Float32Array | number[] | undefined;
        if (cams instanceof RgbdImportOp) {
            pose = cams === this.op.depthOp ? frame.pose : (cams.frames?.poseOf?.(index) ?? (await cams.frames?.readFrame(index))?.pose);
        } else if (cams instanceof PoseOp) {
            pose = poseCameraAt(cams, index)?.pose;
        }
        return {
            depth: frame.depth,
            width: frame.width,
            height: frame.height,
            color: color.data,
            colorWidth: color.width,
            colorHeight: color.height,
            ...(this.op.confidenceOp && frame.confidence ? { confidence: frame.confidence } : {}),
            ...(pose ? { pose } : {})
        };
    }

    destroy() {
        this.colorCache.clear();
    }
}

/** the points node: rgb, depth, cameras and confidence in, an object out */
class RgbdPointsOp {
    name = 'rgbdPoints';
    scene: Scene;
    inputs: unknown[] = [];
    /** the object it makes; null until its first frame is in */
    output: Splat | null = null;
    settings: RgbdSettings;
    rgbOp?: DatasetInput;
    depthOp?: RgbdImportOp;
    camerasOp?: RgbdImportOp | PoseOp;
    confidenceOp?: RgbdImportOp;
    /** progress while it works, or what is missing */
    status?: string;
    bypassed?: boolean;

    constructor(scene: Scene, settings: RgbdSettings = defaultRgbdSettings()) {
        this.scene = scene;
        this.settings = settings;
    }

    /** a reader over what is wired in, or null without a depth input */
    reader(): RgbdReader | null {
        return this.depthOp?.reader ? new WiredReader(this) : null;
    }

    get ports(): PortSpec[] {
        const from = (op: object | undefined, out: string) => (op instanceof RgbdImportOp ? { sourcePort: out } : {});
        return [
            { name: 'rgb', label: 'rgb', accepts: ['images'], source: this.rgbOp ?? null, ...from(this.rgbOp, 'rgb') },
            { name: 'depth', label: 'depth', accepts: ['depth'], source: this.depthOp ?? null, ...from(this.depthOp, 'depth') },
            { name: 'cameras', label: 'cameras', accepts: ['rgbd-cameras', 'cameras'], source: this.camerasOp ?? null, ...from(this.camerasOp, 'cameras') },
            { name: 'confidence', label: 'confidence', accepts: ['confidence'], source: this.confidenceOp ?? null, ...from(this.confidenceOp, 'confidence') }
        ];
    }

    get sourceLabel() {
        return this.status ?? this.depthOp?.sourceName ?? 'no depth';
    }

    get outputLabel() {
        return 'object';
    }

    /** wire an input; false for a source the input does not take */
    connect(port: string, source: object) {
        if (port === 'rgb' && isDatasetInput(source)) this.rgbOp = source;
        else if (port === 'depth' && source instanceof RgbdImportOp) this.depthOp = source;
        else if (port === 'cameras' && (source instanceof RgbdImportOp || source instanceof PoseOp)) this.camerasOp = source;
        else if (port === 'confidence' && source instanceof RgbdImportOp) this.confidenceOp = source;
        else return false;
        this.inputs = [this.rgbOp?.output, this.depthOp?.output, this.camerasOp?.output, this.confidenceOp?.output].filter(Boolean);
        return true;
    }

    disconnect(port: string) {
        if (port === 'rgb') this.rgbOp = undefined;
        else if (port === 'depth') this.depthOp = undefined;
        else if (port === 'cameras') this.camerasOp = undefined;
        else if (port === 'confidence') this.confidenceOp = undefined;
        this.inputs = [this.rgbOp?.output, this.depthOp?.output, this.camerasOp?.output, this.confidenceOp?.output].filter(Boolean);
    }

    async do() {
        if (this.output) await this.scene.add(this.output);
    }

    undo() {
        if (this.output) this.scene.remove(this.output);
    }

    destroy() {
        this.output?.destroy();
        this.output = null;
        this.rgbOp = undefined;
        this.depthOp = undefined;
        this.camerasOp = undefined;
        this.confidenceOp = undefined;
    }
}

export { RgbdImportOp, RgbdPointsOp, WiredReader };
