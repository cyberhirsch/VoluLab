/**
 * Shared types of the RGB-D importer (docs/rgbd-import.md).
 *
 * Everything is in the OpenCV camera convention: x right, y down, z
 * forward, metres. A pose is camera-to-world, a 4x4 matrix stored column
 * by column (as playcanvas Mat4.data), mapping OpenCV camera space into
 * the recording's world. The gaussians come out in that world, and the
 * object is turned 180 degrees about z when it is added, like a 3DGS PLY,
 * so y points up on screen.
 */

/** pinhole intrinsics, in pixels of the depth image */
type RgbdIntrinsics = {
    fx: number;
    fy: number;
    cx: number;
    cy: number;
    width: number;
    height: number;
};

/** one decoded frame, as a reader hands it out */
type RgbdFrame = {
    /** metres along the optical axis, 0 where there is no depth */
    depth: Float32Array;
    width: number;
    height: number;
    /** RGBA, colorWidth x colorHeight; sampled at the depth pixel's place */
    color: Uint8ClampedArray;
    colorWidth: number;
    colorHeight: number;
    /** per depth pixel, higher is better (Record3D: 0 low, 1 medium, 2 high) */
    confidence?: Uint8Array;
    /** camera-to-world, column-major, OpenCV camera */
    pose?: Float32Array | number[];
};

/** what a reader knows about its recording, for the node's panel */
type RgbdInfo = {
    /** what it was read as: 'sequence', 'tum', 'open3d', 'video', 'r3d' */
    format: string;
    frameCount: number;
    fps: number;
    intrinsics: RgbdIntrinsics;
    colorWidth: number;
    colorHeight: number;
    /** the depth range the source says it covers, metres; null where unknown */
    depthRange: [number, number] | null;
    hasPoses: boolean;
    hasConfidence: boolean;
};

/** a recording, read frame by frame on demand */
interface RgbdReader {
    readonly info: RgbdInfo;
    readFrame(index: number): Promise<RgbdFrame>;
    /** a frame's pose without decoding it, where the reader knows it */
    poseOf?(index: number): Float32Array | number[] | undefined;
    destroy(): void;
}

type RgbdMode = 'frames' | 'fused';

/** where the depth half sits in a packed video frame */
type PackedLayout = 'depth-left' | 'depth-right' | 'depth-top' | 'depth-bottom';

/** how depth is written into the packed half: hue, or grey (black near / white near) */
type PackedEncoding = 'hue' | 'grey' | 'grey-inverted';

/** the conversion settings an RGB-D import node has */
type RgbdSettings = {
    mode: RgbdMode;
    /** take every stride-th pixel in x and y */
    stride: number;
    /** clip, metres from the recording camera; 0 = no limit on that side */
    near: number;
    far: number;
    /** 0: flat discs facing the recording camera, 1: round gaussians */
    shape: number;
    /** a factor on every gaussian's size */
    size: number;
    /** drop a pixel whose depth jumps by more than this fraction to a neighbour; 0 = off */
    edge: number;
    /** keep pixels at or above this confidence (Record3D 0..2) */
    confidence: number;
    /** fused: voxel size, metres */
    voxel: number;
    /** fused: use every n-th frame */
    every: number;
    /** use the recording's poses to place each frame in its world */
    usePoses: boolean;

    // a packed video only: how it is packed and what the camera was
    layout: PackedLayout;
    encoding: PackedEncoding;
    /** the depth the encoding's 0..1 stands for, metres */
    rangeNear: number;
    rangeFar: number;
    /** vertical field of view, degrees, where the video carries no intrinsics */
    fov: number;

    // the import node: the recording turned clockwise (0, 90, 180, 270) and mirrored, at decode
    rotate: number;
    flip: boolean;
};

const defaultRgbdSettings = (): RgbdSettings => ({
    mode: 'frames',
    stride: 2,
    near: 0,
    far: 0,
    shape: 0.5,
    size: 1,
    edge: 0.05,
    confidence: 1,
    voxel: 0.01,
    every: 5,
    usePoses: true,
    layout: 'depth-left',
    encoding: 'hue',
    rangeNear: 0,
    rangeFar: 3,
    fov: 60,
    rotate: 0,
    flip: false
});

const PACKED_LAYOUTS: PackedLayout[] = ['depth-left', 'depth-right', 'depth-top', 'depth-bottom'];
const PACKED_ENCODINGS: PackedEncoding[] = ['hue', 'grey', 'grey-inverted'];

const finite = (v: unknown, fallback: number, min = -Infinity, max = Infinity) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/** settings from anything: a project's, a panel's; out-of-range values are clamped */
const rgbdSettingsFrom = (given: any, base: RgbdSettings = defaultRgbdSettings()): RgbdSettings => ({
    mode: given?.mode === 'fused' || given?.mode === 'frames' ? given.mode : base.mode,
    stride: Math.round(finite(given?.stride, base.stride, 1, 16)),
    near: finite(given?.near, base.near, 0, 1000),
    far: finite(given?.far, base.far, 0, 1000),
    shape: finite(given?.shape, base.shape, 0, 1),
    size: finite(given?.size, base.size, 0.05, 20),
    edge: finite(given?.edge, base.edge, 0, 1),
    confidence: Math.round(finite(given?.confidence, base.confidence, 0, 2)),
    voxel: finite(given?.voxel, base.voxel, 0.001, 10),
    every: Math.round(finite(given?.every, base.every, 1, 1000)),
    usePoses: typeof given?.usePoses === 'boolean' ? given.usePoses : base.usePoses,
    layout: PACKED_LAYOUTS.includes(given?.layout) ? given.layout : base.layout,
    encoding: PACKED_ENCODINGS.includes(given?.encoding) ? given.encoding : base.encoding,
    rangeNear: finite(given?.rangeNear, base.rangeNear, 0, 1000),
    rangeFar: finite(given?.rangeFar, base.rangeFar, 0.01, 1000),
    fov: finite(given?.fov, base.fov, 5, 170),
    rotate: [0, 90, 180, 270].includes(given?.rotate) ? given.rotate : base.rotate,
    flip: typeof given?.flip === 'boolean' ? given.flip : base.flip
});

export {
    defaultRgbdSettings,
    rgbdSettingsFrom,
    PACKED_LAYOUTS,
    PACKED_ENCODINGS,
    type PackedEncoding,
    type PackedLayout,
    type RgbdFrame,
    type RgbdInfo,
    type RgbdIntrinsics,
    type RgbdMode,
    type RgbdReader,
    type RgbdSettings
};
