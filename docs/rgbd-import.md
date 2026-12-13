# RGB-D import

VoluLab reads colour plus depth recordings from depth sensors and phones
and turns them into gaussians, in the browser, with nothing installed.

An RGB-D file comes in as two nodes:

- **import rgb-d** reads the recording and hands on its streams, each
  from an output of its own: `rgb` (the colour frames; they are photos,
  so they also go to a resize, crop or pose node), `depth`, `cameras`
  (intrinsics, and a pose per frame where the recording has them) and
  `confidence` (Record3D only). A packed video's packing is set here.
- **points** takes `rgb`, `depth`, `cameras` and `confidence` and makes an
  object: frame by frame on the timeline, or fused into one cloud. It
  holds the conversion settings. Its `cameras` input also takes a pose
  node's cameras, one per frame, in order.

Dropping a recording makes both, wired. A points node can also be added
from the graph's menu, or by dragging out of a depth, cameras or
confidence output and letting go over nothing.

## 1. Image sequences

A folder, or a zip of one, dropped or imported.

### 1.1 VoluLab layout

```
recording/
  rgbd.json
  color/000000.jpg ...      (jpg or png; also accepted: colour/, rgb/, image/, images/)
  depth/000000.png ...      (16-bit PNG, 32-bit float or half EXR, or raw)
```

`rgbd.json`:

```json
{
  "fx": 280.0, "fy": 280.0, "cx": 159.5, "cy": 119.5,
  "width": 320, "height": 240,
  "depth_scale": 1000,
  "fps": 30,
  "pose_convention": "opencv",
  "frames": [
    { "color": "color/000000.jpg", "depth": "depth/000000.png",
      "timestamp": 0.0,
      "pose": [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1] }
  ]
}
```

- **Intrinsics** are in pixels of the depth image: `fx`, `fy`, `cx`,
  `cy`, `width`, `height`. `K` (row-major 3x3) and Open3D's
  `intrinsic_matrix` (column-major 3x3) are read too. Where the colour
  image has another size, it is sampled at each depth pixel's place.
- **depth_scale** is units per metre for integer depth: 1000 for
  millimetres (the default), 5000 for TUM. Float EXR is in metres.
  Raw files (`.raw`, `.bin`, `.f32`, `.u16`) are little-endian float32 (or
  uint16 when the file is half as big) of `width x height`.
- **fps**, or else the median spacing of the timestamps, or 30.
- **frames** is optional: without it, `color/` and `depth/` are paired in
  name order. `timestamp` is in seconds.
- **pose** is camera-to-world, row-major 4x4 (or 3x4), with the camera in
  the OpenCV convention (x right, y down, z forward). With
  `"pose_convention": "opengl"` the camera is y up, looking down -z.
- 0 in a depth image means no depth.

### 1.2 TUM RGB-D

`rgb/`, `depth/`, `rgb.txt`, `depth.txt`, and `groundtruth.txt` when
there is one. Each depth frame is paired with the nearest colour frame by
timestamp and with the nearest ground-truth pose within 50 ms
(`tx ty tz qx qy qz qw`, camera-to-world). Depth scale 5000, 30 fps.
TUM ships no intrinsics file: a `camera.json` (or `intrinsics.json`)
beside the lists is read if present, otherwise the ROS default the
benchmark recommends (fx = fy = 525, cx = 319.5, cy = 239.5).

### 1.3 Open3D / Redwood

`color/`, `depth/`, `camera_intrinsic.json` (Open3D's
`PinholeCameraIntrinsic`: `width`, `height`, column-major
`intrinsic_matrix`), depth in millimetres, and a `.log` trajectory
(per frame a header line and four rows of camera-to-world) when there is
one.

## 2. Packed RGB-D video

An mp4 or webm with colour and depth in one frame, side by side or one
above the other, decoded with WebCodecs. Settings on the import node:
layout (depth left, right, top or bottom), encoding (hue; grey with white
far; grey with white near), the depth range the encoding spans, and the
vertical field of view where the video carries no intrinsics.

- **Record3D** RGBD mp4: depth on the left as hue, `depth = 3 m x hue`
  (red, the far end, also stands for no depth), colour on the right. The
  intrinsic matrix `K` comes from the `metadata.json` beside the video
  (or a JSON in the mp4's own metadata). The importer reads 0..3 m unless
  the metadata gives another maximum.
- **Depthkit** combined per pixel: colour on top, depth below as hue
  between the metadata's `nearClip` and `farClip`; the metadata file
  (`.txt` or `.json`) gives `depthFocalLength`, `depthPrincipalPoint` and
  `depthImageSize`.

Hue and 8-bit grey hold far fewer depth steps than a 16-bit PNG, and
chroma subsampling and the colour matrix shift hue, so packed video is
centimetre-grade, not millimetre-grade.

### 2.1 Footage or RGB-D?

A dropped video is camera footage (for poses and training) unless it is
told to be RGB-D, in this order:

1. a Record3D or Depthkit metadata file dropped with it;
2. Record3D or Depthkit metadata in the video's own tags;
3. its first frames: one half of pure hue, or one half without colour and
   smoother than the other, while the other half is in colour. Two frames
   that agree are taken as sure;
4. otherwise, when the frames or the name hint at RGB-D, the user is
   asked, with the likely packing chosen. Cancel imports nothing.

The import node of either kind can be switched to the other reading:
"read as RGB-D video" on a capture import node, "camera footage" on an
RGB-D one. The new nodes are added, and the old node goes with the nodes
it fed in one step that undo takes back.

## 3. Conversion (points node)

Each depth pixel (u, v, d) with intrinsics (fx, fy, cx, cy) lands at
`((u - cx) d / fx, (v - cy) d / fy, d)` in the camera, then through the
frame's pose in the recording's world. The object is turned 180 degrees
about z, like a 3DGS PLY, so y is up on screen.

- **stride** (2): every n-th pixel in x and y.
- **near / far** (0.1 m / 10 m): depth clip.
- **edge filter** (0.05): a pixel whose depth differs from a neighbour by
  more than this fraction of its own is dropped; that removes the flying
  pixels between foreground and background. 0 turns it off.
- **confidence** (1): Record3D's 0 low, 1 medium, 2 high; pixels below
  are dropped (only with the confidence input wired).
- **use poses**: place each frame in the world by its pose.
- Each gaussian is as wide as the pixel's footprint at its depth
  (`depth / fx x stride`; sigma 0.55 of it), flattened along the view ray
  (0.15), at opacity 0.95.

Two modes:

- **frames**: the object plays the recording frame by frame at its fps.
  Frames are decoded on demand with a cache of four, the next decoded
  ahead, so memory does not grow with the length of the recording.
- **fused**: every n-th frame (`every`, 5) is placed by its pose and
  merged in a voxel grid (`voxel`, 1 cm): one round gaussian per occupied
  voxel, at the mean of what fell in it. Without poses the frames are
  merged where the camera stood, which suits a still camera only.

## 4. Projects and export

A project keeps the import node's recording as it came (the sequence's
files, or the one zip or video and its metadata file), its packing, the
points node's settings and wires, and the object as the frame it showed;
on reload the recording is read again and the object plays from the
timeline's frame.

PLY and the other splat formats export the object as it is: the frame
shown, or the fused cloud. GSV is not offered: a frame sequence is not a
direct conversion to GSV (format-gsv.md, section 12), it needs a 4D model
trained from the frames.

## 5. Not supported yet

- **Record3D `.r3d`** (iPhone LiDAR): a zip of `rgbd/<n>.jpg`,
  `rgbd/<n>.depth` (float32 metres, LZFSE-compressed, at the depth size
  `dw x dh`), `rgbd/<n>.conf` (uint8 0..2, LZFSE) and `metadata.json`
  (`K` column-major at the colour size `w x h`, `fps`, `poses` as
  `[qx, qy, qz, qw, px, py, pz]` per frame, camera-to-world with an
  OpenGL camera in an ARKit world, y up). It needs an LZFSE decoder: a
  port of the decode path of Apple's reference lzfse (BSD-3), or an
  MIT/BSD package. The reader would hand on all four streams, confidence
  included.
- **Azure Kinect `.mkv`**: Matroska with an MJPEG colour track, a 16-bit
  depth track (millimetres) and IR, plus the calibration blob in an
  attachment. It needs a Matroska demuxer for the raw tracks (mediabunny
  reads Matroska; the 16-bit depth track is not a codec WebCodecs
  decodes, so its blocks would be read raw), and the calibration parsed
  for the depth-to-colour transform, since depth and colour are separate
  cameras.
- **Intel RealSense `.bag`**: a ROS1 bag (its own chunked container, often
  LZ4- or BZ2-compressed chunks) with `sensor_msgs/Image` depth (16-bit,
  `depth_units` scale) and colour topics, intrinsics in `CameraInfo`,
  and the depth-to-colour extrinsics. It needs a bag reader and the
  decompressors (LZ4 is small; BZ2 is not).
- **ZED `.svo` / `.svo2`**: a proprietary container; depth is not stored
  but computed from the stereo pair by the ZED SDK (CUDA). Only a
  recording exported from the SDK as images or a packed video can be
  read.
- **Audio** of a packed video is not handed on yet.
