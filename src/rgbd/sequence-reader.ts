import { ZipReadFileSystem } from '@playcanvas/splat-transform';

import { BlobReadSource } from '../io';
import { decodeColor, decodeDepth } from './depth-images';
import type { RgbdFrame, RgbdInfo, RgbdIntrinsics, RgbdReader } from './rgbd-types';

/**
 * RGB-D image sequences: a folder (or a zip of one) of colour frames,
 * depth frames and the camera, in one of the layouts docs/rgbd-import.md
 * describes - VoluLab's own (rgbd.json), TUM RGB-D (rgb.txt, depth.txt,
 * groundtruth.txt) and Open3D / Redwood (color/, depth/,
 * camera_intrinsic.json, a .log trajectory).
 */

/** the files of a recording, by path inside it, read on demand */
type FileSet = {
    names: string[];
    get(name: string): Promise<Blob>;
    close?(): void;
};

const IMAGE = /\.(?:jpe?g|png|webp|bmp)$/i;
const DEPTH = /\.(?:png|exr|raw|bin|f32|u16)$/i;

const norm = (n: string) => n.replace(/\\/g, '/').replace(/^\.\//, '');

/** drop a folder every path starts with: the folder a zip was made of */
const stripCommonFolder = (names: string[]) => {
    const parts = (names[0] ?? '').split('/').slice(0, -1);
    let prefix = '';
    for (const part of parts) {
        const next = `${prefix}${part}/`;
        if (!names.every(n => n.startsWith(next))) break;
        prefix = next;
    }
    return prefix;
};

const fileSetFromFiles = (files: { name: string, data: Blob }[]): FileSet => {
    const all = files.map(f => ({ name: norm(f.name), data: f.data }));
    const prefix = stripCommonFolder(all.map(f => f.name));
    const map = new Map(all.map(f => [f.name.slice(prefix.length), f.data]));
    return {
        names: [...map.keys()],
        get: (name: string) => {
            const blob = map.get(name);
            return blob ? Promise.resolve(blob) : Promise.reject(new Error(`'${name}' is missing`));
        }
    };
};

/** a zip, read entry by entry: only the frames asked for are inflated */
const fileSetFromZip = async (zip: Blob): Promise<FileSet> => {
    const fs = new ZipReadFileSystem(new BlobReadSource(zip));
    const raw = (await fs.list()).filter(n => !n.endsWith('/'));
    const prefix = stripCommonFolder(raw.map(norm));
    const byName = new Map(raw.map(n => [norm(n).slice(prefix.length), n]));
    return {
        names: [...byName.keys()],
        get: async (name: string) => {
            const entry = byName.get(name);
            if (!entry) throw new Error(`'${name}' is missing`);
            const source = await fs.createSource(entry);
            try {
                return new Blob([await source.read().readAll() as BlobPart]);
            } finally {
                source.close();
            }
        },
        close: () => fs.close()
    };
};

const baseName = (n: string) => n.split('/').pop();
const dirOf = (n: string) => (n.includes('/') ? n.slice(0, n.lastIndexOf('/')) : '');
const numberIn = (n: string) => {
    const m = baseName(n).match(/(\d+)(?:\.\d+)?\.[a-z0-9]+$/i) ?? baseName(n).match(/(\d+)/);
    return m ? parseFloat(m[1]) : NaN;
};
const naturally = (a: string, b: string) => {
    const na = numberIn(a), nb = numberIn(b);
    return Number.isFinite(na) && Number.isFinite(nb) && na !== nb ? na - nb : a.localeCompare(b);
};

const COLOR_DIRS = ['color', 'colour', 'rgb', 'image', 'images'];
const DEPTH_DIRS = ['depth'];

const inDir = (names: string[], dirs: string[], re: RegExp) => names.filter(n => dirs.includes(dirOf(n).toLowerCase()) && re.test(n)).sort(naturally);

/** which layout a set of paths is, or null for none */
const rgbdLayoutOf = (paths: string[]): 'sequence' | 'tum' | 'open3d' | null => {
    const names = paths.map(norm);
    const prefix = stripCommonFolder(names);
    const local = names.map(n => n.slice(prefix.length).toLowerCase());
    if (local.includes('rgbd.json')) return 'sequence';
    if (local.includes('rgb.txt') && local.includes('depth.txt')) return 'tum';
    const color = inDir(local, COLOR_DIRS, IMAGE).length;
    const depth = inDir(local, DEPTH_DIRS, DEPTH).length;
    if (color > 0 && depth > 0) return 'open3d';
    return null;
};

// ---- poses ---------------------------------------------------------------

/** column-major 4x4 from a row-major list of 16 (or 12: 3x4) */
const fromRowMajor = (m: number[]) => {
    const r = m.length === 12 ? [...m, 0, 0, 0, 1] : m;
    const out = new Float32Array(16);
    for (let row = 0; row < 4; row++) {
        for (let col = 0; col < 4; col++) out[col * 4 + row] = r[row * 4 + col];
    }
    return out;
};

/** camera-to-world from a position and a quaternion (x, y, z, w) */
const fromTranslationQuat = (t: number[], q: number[]) => {
    const [x, y, z, w] = q;
    const n = Math.hypot(x, y, z, w) || 1;
    const qx = x / n, qy = y / n, qz = z / n, qw = w / n;
    return new Float32Array([
        1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy + qz * qw), 2 * (qx * qz - qy * qw), 0,
        2 * (qx * qy - qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz + qx * qw), 0,
        2 * (qx * qz + qy * qw), 2 * (qy * qz - qx * qw), 1 - 2 * (qx * qx + qy * qy), 0,
        t[0], t[1], t[2], 1
    ]);
};

/** an OpenGL camera (y up, looking down -z) as an OpenCV one: flip its y and z axes */
const glToCv = (m: Float32Array) => {
    const out = m.slice();
    for (let k = 0; k < 3; k++) {
        out[4 + k] = -m[4 + k];
        out[8 + k] = -m[8 + k];
    }
    return out;
};

/** a Redwood / Open3D .log trajectory: per frame a header line and four rows */
const parseLog = (text: string) => {
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const poses: Float32Array[] = [];
    for (let i = 0; i + 4 < lines.length + 1; i += 5) {
        const rows = lines.slice(i + 1, i + 5).map(l => l.split(/\s+/).map(Number));
        if (rows.length < 4 || rows.some(r => r.length < 4)) break;
        poses.push(fromRowMajor(rows.flat()));
    }
    return poses;
};

/** "timestamp value..." lines, # comments skipped */
const parseStamped = (text: string) => text.split(/\r?\n/)
.map(l => l.trim())
.filter(l => l && !l.startsWith('#'))
.map((l) => {
    const parts = l.split(/\s+/);
    return { t: parseFloat(parts[0]), rest: parts.slice(1) };
})
.filter(e => Number.isFinite(e.t));

const nearest = <T extends { t: number }>(list: T[], t: number): T | null => {
    let lo = 0, hi = list.length - 1;
    if (hi < 0) return null;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid].t < t) lo = mid + 1; else hi = mid;
    }
    const a = list[Math.max(0, lo - 1)], b = list[lo];
    return Math.abs(a.t - t) <= Math.abs(b.t - t) ? a : b;
};

// ---- the reader ------------------------------------------------------------

type SequenceFrame = { color: string, depth: string, time?: number, pose?: Float32Array };

const median = (v: number[]) => {
    const s = v.slice().sort((a, b) => a - b);
    return s.length ? s[s.length >> 1] : NaN;
};

/** the intrinsics from a JSON of any of the shapes in use */
const intrinsicsFrom = (json: any): Partial<RgbdIntrinsics> | null => {
    if (!json) return null;
    const src = json.intrinsics ?? json.camera ?? json;
    const width = Number(src.width ?? src.w ?? json.width);
    const height = Number(src.height ?? src.h ?? json.height);
    if (Array.isArray(src.intrinsic_matrix) && src.intrinsic_matrix.length === 9) {
        // Open3D: column-major
        const m = src.intrinsic_matrix.map(Number);
        return { fx: m[0], fy: m[4], cx: m[6], cy: m[7], width, height };
    }
    if (Array.isArray(src.K) && src.K.length === 9) {
        // row-major, as OpenCV prints it
        const m = src.K.map(Number);
        return { fx: m[0], fy: m[4], cx: m[2], cy: m[5], width, height };
    }
    if (src.fx !== undefined) {
        return { fx: Number(src.fx), fy: Number(src.fy ?? src.fx), cx: Number(src.cx), cy: Number(src.cy), width, height };
    }
    return null;
};

class SequenceReader implements RgbdReader {
    info: RgbdInfo;
    private files: FileSet;
    private frames: SequenceFrame[];
    private scale: number;

    private constructor(files: FileSet, frames: SequenceFrame[], info: RgbdInfo, scale: number) {
        this.files = files;
        this.frames = frames;
        this.info = info;
        this.scale = scale;
    }

    static async open(files: FileSet): Promise<SequenceReader> {
        const layout = rgbdLayoutOf(files.names);
        if (!layout) throw new Error('not an RGB-D sequence: no colour and depth frames');
        const names = files.names;
        const lower = new Map(names.map(n => [n.toLowerCase(), n]));
        const text = async (name: string) => (lower.has(name) ? await (await files.get(lower.get(name))).text() : null);
        const json = async (name: string) => {
            const t = await text(name);
            return t ? JSON.parse(t) : null;
        };

        let frames: SequenceFrame[] = [];
        let k: Partial<RgbdIntrinsics> | null = null;
        let scale = 1000;
        let fps = NaN;
        let depthRange: [number, number] | null = null;

        if (layout === 'sequence') {
            const meta = await json('rgbd.json');
            k = intrinsicsFrom(meta);
            scale = Number(meta.depth_scale ?? meta.depthScale ?? 1000) || 1000;
            fps = Number(meta.fps);
            if (Array.isArray(meta.depth_range)) depthRange = [Number(meta.depth_range[0]), Number(meta.depth_range[1])];
            const gl = String(meta.pose_convention ?? meta.poseConvention ?? 'opencv').toLowerCase() === 'opengl';
            if (Array.isArray(meta.frames) && meta.frames.length) {
                frames = meta.frames.map((f: any) => ({
                    color: norm(String(f.color)),
                    depth: norm(String(f.depth)),
                    ...(Number.isFinite(Number(f.timestamp)) ? { time: Number(f.timestamp) } : {}),
                    ...(Array.isArray(f.pose) && (f.pose.length === 16 || f.pose.length === 12) ? { pose: gl ? glToCv(fromRowMajor(f.pose.map(Number))) : fromRowMajor(f.pose.map(Number)) } : {})
                }));
            }
        } else if (layout === 'tum') {
            scale = 5000;
            fps = 30;
            const rgb = parseStamped(await text('rgb.txt'));
            const depth = parseStamped(await text('depth.txt'));
            const truth = parseStamped((await text('groundtruth.txt')) ?? '').filter(e => e.rest.length >= 7).map(e => ({ t: e.t, v: e.rest.map(Number) }));
            frames = depth.map((d) => {
                const c = nearest(rgb, d.t);
                const g = nearest(truth, d.t);
                return {
                    color: norm(c.rest[0]),
                    depth: norm(d.rest[0]),
                    time: d.t,
                    // a pose more than a frame away is no pose for this one
                    ...(g && Math.abs(g.t - d.t) < 0.05 ? { pose: fromTranslationQuat(g.v.slice(0, 3), g.v.slice(3, 7)) } : {})
                };
            }).filter(f => f.color && f.depth);
            const camera = await json('camera.json') ?? await json('intrinsics.json');
            // the ROS default the TUM benchmark recommends for its registered depth
            k = intrinsicsFrom(camera) ?? { fx: 525, fy: 525, cx: 319.5, cy: 239.5, width: 640, height: 480 };
        }

        if (layout === 'open3d' || !frames.length) {
            const color = inDir(names.map(n => n), COLOR_DIRS, IMAGE);
            const depth = inDir(names, DEPTH_DIRS, DEPTH);
            const n = Math.min(color.length, depth.length);
            frames = Array.from({ length: n }, (_, i) => ({ color: color[i], depth: depth[i] }));
            if (!k) {
                const camera = await json('camera_intrinsic.json') ?? await json('intrinsic.json') ?? await json('camera.json') ?? await json('intrinsics.json');
                k = intrinsicsFrom(camera);
                if (camera?.depth_scale) scale = Number(camera.depth_scale) || scale;
            }
            // a trajectory, if there is one
            const log = names.find(nm => nm.toLowerCase().endsWith('.log'));
            if (log) {
                const poses = parseLog(await (await files.get(log)).text());
                if (poses.length >= frames.length) frames.forEach((f, i) => (f.pose = poses[i]));
            }
        }

        if (!frames.length) throw new Error('no frames with both colour and depth');

        // the depth image's size decides the rest
        const first = await decodeDepth(frames[0].depth, await files.get(frames[0].depth), scale, k?.width && k?.height ? { width: k.width, height: k.height } : undefined);
        const colorImage = await decodeColor(await files.get(frames[0].color));
        if (!k || !Number.isFinite(k.fx)) {
            // nothing says what the camera was: a 60 degree vertical view
            const f = first.height / 2 / Math.tan(30 * Math.PI / 180);
            k = { fx: f, fy: f, cx: (first.width - 1) / 2, cy: (first.height - 1) / 2 };
        }
        const intrinsics: RgbdIntrinsics = {
            fx: k.fx,
            fy: k.fy,
            cx: k.cx,
            cy: k.cy,
            width: k.width || first.width,
            height: k.height || first.height
        };

        if (!Number.isFinite(fps) || fps <= 0) {
            const times = frames.map(f => f.time).filter(Number.isFinite);
            const step = median(times.slice(1).map((t, i) => t - times[i]));
            fps = step > 0 ? Math.round(1 / step * 100) / 100 : 30;
        }

        const info: RgbdInfo = {
            format: layout,
            frameCount: frames.length,
            fps,
            intrinsics,
            colorWidth: colorImage.width,
            colorHeight: colorImage.height,
            depthRange,
            hasPoses: frames.every(f => !!f.pose),
            hasConfidence: false
        };
        if (!info.depthRange) {
            let lo = Infinity, hi = 0;
            for (const d of first.depth) {
                if (d > 0) {
                    lo = Math.min(lo, d);
                    hi = Math.max(hi, d);
                }
            }
            info.depthRange = hi > 0 ? [lo, hi] : null;
        }
        return new SequenceReader(files, frames, info, scale);
    }

    poseOf(index: number) {
        return this.frames[Math.max(0, Math.min(this.frames.length - 1, index))]?.pose;
    }

    /** the colour frames, as photos: what the import node's rgb output hands a resize, crop or pose node */
    async colorImages() {
        const images: { name: string, data: Blob }[] = [];
        for (const f of this.frames) images.push({ name: f.color, data: await this.files.get(f.color) });
        return images;
    }

    async readFrame(index: number): Promise<RgbdFrame> {
        const f = this.frames[Math.max(0, Math.min(this.frames.length - 1, index))];
        const k = this.info.intrinsics;
        const [depth, color] = await Promise.all([
            this.files.get(f.depth).then(blob => decodeDepth(f.depth, blob, this.scale, { width: k.width, height: k.height })),
            this.files.get(f.color).then(decodeColor)
        ]);
        return {
            depth: depth.depth,
            width: depth.width,
            height: depth.height,
            color: color.data,
            colorWidth: color.width,
            colorHeight: color.height,
            ...(f.pose ? { pose: f.pose } : {})
        };
    }

    destroy() {
        this.files.close?.();
    }
}

export { fileSetFromFiles, fileSetFromZip, fromRowMajor, glToCv, rgbdLayoutOf, SequenceReader, stripCommonFolder, type FileSet };
