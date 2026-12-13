# GSV: Gaussian Splat Video

Draft 0.3. A file format for 4D Gaussian splats; extension `.gsv`.

## 1. Purpose

GSV stores a dynamic Gaussian splat scene as **4D gaussians**: primitives
with extent in space and time, from which the 3D gaussians of any moment are
derived by conditioning. This is the representation of real-time 4DGS
(Yang et al.) and of the Temporal Gaussian Hierarchy (TGH, Xu et al.,
SIGGRAPH Asia 2024), which VoluLab already evaluates.

The format is designed for the gap the current landscape leaves (October
2026): glTF `KHR_gaussian_splatting` and OpenUSD's ParticleField cover
static splats only, MPEG's dynamic Gaussian splat coding is still at the
call-for-proposals stage, and the dynamic formats that exist are either
per-frame sequences (large, and they flicker) or vendor containers.

Goals, in priority order:

1. **Exact.** A frame decoded from GSV is, up to quantisation, the frame
   the trained model renders. The conditioning maths is normative (section
   6), not left to the player.
2. **No flicker.** A primitive has one identity across its whole lifetime;
   nothing is re-fitted per frame.
3. **Compact.** A lossy encoding at roughly a tenth of raw float size,
   built on the techniques SOG has shown in practice (WebP channels,
   codebooks, Morton order).
4. **Streamable.** A player fetches only the data alive around the current
   time; long recordings do not have to be loaded whole.
5. **GPU-evaluable.** Every step from file to rendered 3D gaussian can run
   in a shader. Nothing needs a neural network or a CPU pass per frame.

Non-goals for version 1: deformation-network representations (HexPlane
4DGS), polynomial motion (Spacetime Gaussians), time-varying spherical
harmonics. Section 10 notes where extensions would go; audio is one,
`GSV_audio` (10.1).

## 2. Terms

- **Primitive**: one 4D gaussian.
- **Normalised time** `t`: the scene's time mapped to `[0, 1]`.
- **Level**: a granularity of the temporal hierarchy. Level `l` divides
  `[0, 1]` into segments of length `S_l`.
- **Block**: the set of primitives belonging to one (level, segment) pair,
  or to the global or static set. Blocks are the unit of *visibility*.
- **Page**: a set of textures or buffers holding the rows of one or more
  blocks. Pages are the unit of *transport*.

## 3. Container

A GSV file is a ZIP archive with every entry **stored** (no deflate) and
no data descriptors. Stored entries can be read by HTTP Range straight out
of the archive once the central directory is known, and WebP is compressed
already.

**Size limit and zip64.** Which ZIP features a file may use depends on its
encoding (section 7):

- A file whose pages are all `webp` (the compact encoding) MUST NOT use
  zip64. Such a file therefore stays under 4 GiB, with fewer than 65,535
  entries and every offset below 2^32, and a web player needs only the
  plain ZIP structures to find its entries. A longer recording that would
  pass the limit is split into several files, or served unpacked.
- A file with any `f32` page (the lossless encoding) MAY use zip64. A
  writer uses it only where the plain structures cannot hold a size, an
  offset or the entry count. Entries stay stored and data descriptors stay
  forbidden, so an entry is still found by its byte position and read by
  HTTP Range once the zip64 end-of-central-directory record is known.
- A reader that accepts `f32` pages (an archival or conversion tool) MUST
  read zip64. A web player that reads only `webp` MAY refuse a zip64 file;
  it says so rather than failing silently.
- An unpacked GSV has no size limit.

```
scene.gsv
├── meta.json            manifest, required, first entry
├── static/…             page files of the static set (optional)
├── p0000/…              page files
├── p0001/…
├── audio/…              audio tracks, GSV_audio (optional)
└── …
```

The same layout unzipped into a directory, with `meta.json` at its root, is
an equally valid GSV ("unpacked GSV"); a web server can serve it directly.

`meta.json` SHOULD be the first entry in the archive, so a streaming reader
can start before the central directory arrives.

## 4. Data model

### 4.1 The 4D primitive

| Field | Type | Meaning |
|---|---|---|
| `mean` | 4 × float | `(x, y, z, t)`: spatial position and temporal centre (normalised time) |
| `logScale` | 4 × float | natural log of the standard deviations along the primitive's 4 principal axes; the 4th is the temporal one |
| `rotL`, `rotR` | 2 × quaternion (w, x, y, z) | left and right isoclinic rotations; together an SO(4) rotation |
| `opacity` | float | logit of the peak opacity |
| `sh` | `3 × (1 + K)` floats | spherical-harmonic colour: DC plus `K` rest coefficients per channel, `K ∈ {0, 3, 8, 15}` |

The SH are 3D spherical harmonics, the same for the primitive's whole
lifetime, with the 3DGS convention: `colour = 0.5 + SH_C0 · dc + …`.

Quaternions need not be stored normalised. Readers MUST normalise them
before use.

### 4.2 Static primitives

Many scenes are mostly still: a stage, a room, a background. A 4D primitive
can only approximate stillness with a very long temporal scale. GSV allows
plain **3D gaussians** in a separate static set instead: no `t`, no temporal
scale, a single rotation. They are present at every `t` and are rendered
as they are. A static gaussian costs about a third less than a 4D one, and
static and dynamic content can then be edited independently.

A static gaussian is what a 4D primitive that neither moves nor fades
conditions to at every `t`: its conditional 3D covariance at its own
place. A reader whose renderer only knows 4D primitives MAY therefore load
one as a global primitive with zero velocity and a temporal scale so long
that its lifetime falloff is 1 over the whole sequence. VoluLab does.

**Choosing the static set (informative).** A model trained as 4D has no
static set, only global primitives that happen to stand still. VoluLab's
encoder moves a global primitive to the static set when, over the whole
sequence, it drifts by less than a thousandth of its own thinnest extent
(one standard deviation) and its lifetime falloff never falls below
`1 - 1/510`, half an 8-bit opacity step. What falloff there is, averaged
over the sequence, is folded into the opacity it is written with. On a
two-layer capture (2.0M dynamic primitives over a 1.29M-gaussian
background trained apart) that picked out exactly the background layer.

### 4.3 Temporal hierarchy

The dynamic primitives are partitioned into blocks:

- **Global block** (`level: -1`): alive at every `t`.
- **Level blocks** (`level: l ≥ 0`, `segment: k`): alive for
  `t ∈ [k · S_l, (k + 1) · S_l)`.

`S_l` SHOULD be a power-of-two fraction (`1/2`, `1/4`, …), so that the
segment arithmetic below is exact in binary floating point.

A file without a hierarchy has a global block only. Every primitive is
then considered at every `t`, and the temporal falloff alone hides it
outside its lifetime.

## 5. The active set at time t

The primitives to condition at normalised time `t` are, in this order:

1. every static gaussian;
2. every primitive of the global block;
3. for each level `l` in ascending order, the primitives of the block with
   `segment = floor(t / S_l)`, if such a block exists.

The segment index MUST be computed in double precision, with `S_l` read as
stored. At `t = 1`, `floor(1 / S_l)` names a segment past the end, which
normally does not exist. Encoders MUST therefore place primitives needed at
the final instant so that this case is covered: in the global block, or by
writing the last segment as `[k · S_l, 1]` and flagging it `closed: true`.

**Sampling.** A sequence of `N` frames samples frame `f` at `t = f / N`,
as the training code does (EasyVolcap's `frame_to_t`), so the last frame
sits one step short of `t = 1`. `meta.time.frames` and `meta.time.fps`
give `N` and the playback rate.

## 6. Conditioning (normative)

For each active dynamic primitive at time `t`:

1. **Rotation.** Normalise `rotL = (a, b, c, d)` and `rotR = (p, q, r, s)`.
   Form

   ```
   L = | a  -b  -c  -d |      R = | p  -q  -r  -s |
       | b   a  -d   c |          | q   p   s  -r |
       | c   d   a  -b |          | r  -s   p   q |
       | d  -c   b   a |          | s   r  -q   p |
   ```

   and `R4 = L · R`.

2. **Covariance.** `Σ = R4 · diag(exp(2 · logScale)) · R4ᵀ`, a symmetric
   4 × 4 matrix. Partition it as

   ```
   Σ = | Σ₃    σ  |      Σ₃: 3 × 3 spatial block
       | σᵀ   σ_tt |      σ: 3 × 1 space–time column
   ```

3. **Conditional at t.** With `v = max(σ_tt, 1e-12)` and `Δ = t − mean.t`:

   ```
   position   = mean.xyz + σ · (Δ / v)
   covariance = Σ₃ − σ · σᵀ / v
   ```

4. **Opacity.**
   `α = sigmoid(opacity) · exp(−½ · Δ² / v)`, clamped to
   `[1e-6, 1 − 1e-6]`.

5. **Colour.** The SH coefficients as stored.

The result is an ordinary 3D gaussian (position, covariance, opacity, SH),
rendered like any other. A renderer working with scale and rotation instead
of covariance obtains them by eigendecomposition of `covariance`; its
eigenvalues MUST be clamped to at least `1e-18`.

**Culling.** A renderer MAY skip a primitive whose temporal factor
`exp(−½ · Δ² / v)` falls below `1 / 255`: it would contribute less than one
8-bit step.

This is the same computation as `GaussianModel4D.get_conditional_3d` in the
TGH training code, clamps included, and as `TghModel.evalFrame` in VoluLab.

### 6.1 The motion form

Steps 1–3 show that a conditioned 4D gaussian is a **3D gaussian of fixed
shape moving at constant velocity**: the conditional covariance
`Σ₃ − σσᵀ / v` does not depend on `t`, and the position is linear in it.
So every primitive can equally be written as

| Field | Value |
|---|---|
| `mean`, `opacity`, `sh` | as in 4.1 |
| `velocity` | `σ / v` (3 floats), per unit of normalised time |
| `logScale` (3) and `rot` | the conditional covariance's eigen-decomposition: log std and wxyz rotation |
| `logScaleT` | `½ · ln(v)`, the log temporal std (of the clamped variance) |

and conditioned at `t`, with `Δ = t − mean.t`, as

```
position = mean.xyz + velocity · Δ
scale, rotation as stored
α = sigmoid(opacity) · exp(−½ · Δ² · exp(−2 · logScaleT))
```

The two forms are the same gaussian; the motion form is simply step 1–3
done once instead of every frame. It is what the compact encoding stores
(7.2), and the cheaper one to play: a shader needs one multiply-add per
axis, no 4 × 4 matrices. The 4D form is what the `f32` encoding keeps, so
that a file carries the checkpoint exactly.

## 7. Encodings

Every page uses one of two encodings, named in its `encoding` field.

### 7.1 `f32`: lossless

Each attribute is a little-endian `float32` buffer, row-major, one row per
primitive:

| File | Shape |
|---|---|
| `mean.bin` | N × 4 |
| `logScale.bin` | N × 4 |
| `rotL.bin`, `rotR.bin` | N × 4 |
| `opacity.bin` | N |
| `sh.bin` | N × (3 + 3K), coefficient-major: DC r, g, b, then each rest coefficient's r, g, b |

Static pages use `mean.bin` N × 3, `logScale.bin` N × 3 and a single
`rot.bin`.

This is the archival and interchange encoding: nothing is lost relative to
a training checkpoint.

### 7.2 `webp`: compact

Primitives are stored in the **motion form** (6.1). Quantising the 4D
rotation instead does not hold up: on a strongly elongated gaussian, an
8-bit rotation error of under a degree tips its long spatial axis into
time, which reads as a velocity it never had. Measured on a real TGH
capture, that moved a few dozen visible gaussians by up to a third of the
scene. In the motion form a quantisation error changes a shape or a speed
a little, and nothing more.

Following SOG, attributes become RGBA images saved as **lossless WebP**,
one texel per primitive, row-major, `width` texels wide (from the page
entry; `height = ceil(count / width)`). All pages of a file share the
codebooks in `meta.json`.

| Texture | R | G | B | A |
|---|---|---|---|---|
| `means_l.webp` | x low byte | y low byte | z low byte | t low byte |
| `means_u.webp` | x high byte | y high byte | z high byte | t high byte |
| `vel_l.webp` | vx low byte | vy low byte | vz low byte | 255 |
| `vel_u.webp` | vx high byte | vy high byte | vz high byte | 255 |
| `scales.webp` | sx index | sy index | sz index | st index |
| `rot.webp` | smallest-three of `rot` (3 bytes) | | | largest-component tag |
| `sh0.webp` | DC r index | DC g index | DC b index | `round(255 · sigmoid(opacity))` |
| `shN_labels.webp` | label low byte | label high byte | 0 | 255 |

The alpha channel carries data, so a texel with alpha 0 must keep its
colour. libwebp discards the colour of fully transparent texels in its
default lossless mode; encoders MUST select an explicit effort level (or
otherwise disable that), or `t` and the scales are lost wherever the low
byte happens to be 0.

- **Positions** (x, y, z) are 16-bit lerps between the page's `mins` and
  `maxs` of `sign(v) · ln(|v| + 1)`, as in SOG:
  `v = invLog(min + (max − min) · q / 65535)`.
- **Velocities** are 16-bit lerps between the page's `velMins` and
  `velMaxs`, through the same `sign(v) · ln(|v| + 1)`: still and slow
  primitives, the great majority, get the finest steps. A writer SHOULD
  choose the range so that zero is one of the 65 536 codes
  (`−velMin · 65535 / (velMax − velMin)` an integer, by widening the range
  by less than one step): otherwise a primitive at rest reads back with
  half a step of velocity, and no reader can tell it from a slow one.
  VoluLab's writer does; files it wrote before 21 November 2026 do not.
- **Time** is a 16-bit linear lerp over the page's `timeRange`,
  `[lo, hi]`, the range of the page's temporal means. It is not
  `[tMin, tMax]`: a primitive belongs to a segment by its hierarchy, and its
  temporal centre may lie outside the segment's window.
- **Spatial scales** (the conditional log std) index the 256-entry
  codebook `codebooks.scale`; the **temporal scale** indexes a separate
  one, `codebooks.timeScale`, because its distribution has nothing to do
  with the spatial one. A decoder only looks entries up; how they are
  chosen is the encoder's business. VoluLab's encoder spaces the spatial
  codebook evenly over the value range: a mean-error-optimal (Lloyd)
  codebook leaves the few largest splats with size errors of up to e^4,
  and they dominate the image.
- **The rotation** uses SOG's smallest-three packing. The quaternion is
  normalised, `i` is its largest-magnitude component (in w, x, y, z order),
  and the sign is flipped if that component is negative. The other three
  are stored in the order SOG uses - the components after `i`, cyclically:
  for `i` = w, x, y, z they are (x, y, z), (y, z, w), (z, w, x), (w, x, y) -
  each as `round((c · √2 · ½ + ½) · 255)`; the tag is `252 + i`. Decoding
  reverses this and rebuilds the dropped component as
  `sqrt(max(0, 1 − a² − b² − c²))`.
- **DC colour** indexes the 256-entry `codebooks.colour`.
- **Opacity** decodes as `logit(clamp(byte / 255, 1e-6, 1 − 1e-6))`.
- **Rest SH** use SOG's palette. Up to 65 536 centroids of all `3K` rest
  coefficients are stored in the texture `codebooks.shN.file`, 64
  centroids per row and one texel per coefficient (width `64 · K`): texel
  `(row = c / 64, column = (c mod 64) · K + j)` holds coefficient `j` of
  centroid `c`, its r, g, b as indices into `codebooks.sh`. A primitive's
  16-bit label selects its centroid.

How codebooks and the palette are fitted is the encoder's business; the
format only fixes how they are read. VoluLab fits each 256-entry codebook
by Lloyd's algorithm in one dimension and the palette by k-means on the GPU
over a random subset, then assigns every primitive.

Static pages omit `t` (`means_*.webp` alpha is unused), the temporal scale
and the velocity textures.

Unless the page uses prefix order (7.3), rows within each block SHOULD be
in Morton order of the spatial mean, which helps WebP compression and GPU
sorting.

**Size.** Before WebP compression, a 4D primitive takes 32 bytes in this
encoding (8 means, 8 velocity, 4 scales, 4 rotation, 4 colour/opacity, 4
for the label texel), against 260 in `f32` at SH degree 3 (65 floats):
about 8 ×. WebP then saves a good deal more: on a 1.47M-primitive TGH
capture the whole file came to 32 MB, 12 × smaller than `f32` and 8 ×
smaller than the training checkpoint's deflated `.npz`.

### 7.3 Prefix order: level of detail without extra data (optional)

After Matryoshka Gaussian Splatting (MGS, arXiv 2603.19234): if the
primitives are ordered by importance, every prefix of the list is itself a
usable, coarser version of the scene. The level of detail is then a single
number - how much of each block to draw - and the file holds no extra data
for it.

A page opts in with `"order": "prefix"`. Its rows are then split into
**tiers**, each tier its own set of textures or buffers
(`<page>/<tier>/means_l.webp`, …), and:

- every block of the page has a slice in every tier, given by its `tiers`
  list of `[start, count]` pairs, one per tier, rows within that tier;
- every row of a block in tier `k` ranks above every row of the same block
  in tier `k + 1`.

How rows are ordered *within* a tier is given by `tierOrder`:

| `tierOrder` | Within a tier | What a player may draw | Trade-off |
|---|---|---|---|
| `importance` | descending importance | any prefix of a block: whole tiers, then any leading part of the next | continuous level of detail; WebP compresses worse, since neighbours in the texture are no longer neighbours in space |
| `morton` | Morton order | whole tiers only | discrete levels (one per tier); compression as for 7.2 |

A player at detail `f ∈ (0, 1]` draws, for each active block, its first
`ceil(f · count)` rows in rank order, and fetches only the tiers those rows
lie in. A player MAY use a different `f` per block, for instance by distance
or by screen size. At `f = 1` the result is identical to an unordered page.

**Importance.** The encoder chooses it and records it in `importance`:

- `"opacityVolume"`: `sigmoid(opacity) · exp(sx + sy + sz)`, the spatial
  extent weighted by peak opacity. It does not depend on `t`, so a primitive
  keeps its rank for its whole lifetime and the set drawn at a given `f` does
  not shimmer from frame to frame. VoluLab's decimate uses the same score
  for a TGH sequence for exactly this reason.
- `"trained"`: the order comes from training with prefix budgets, as MGS
  does. Prefixes of a trained order look markedly better at low `f` than a
  sorted one, but need a training pass that knows about them.
- Other values are allowed. A player never needs to know which was used;
  the field is for tools that reorder or merge files.

The order MUST NOT depend on `t`. A per-frame order would bring back the
flicker this format exists to avoid.

**Cost.** Each tier adds one set of files per page, so tiers SHOULD be few
and grow geometrically - for example 10 %, 30 %, 100 % of rows - which gives
the coarse levels cheaply and keeps the per-page overhead small.

## 8. meta.json

```jsonc
{
  "asset": { "format": "gsv", "version": "1.0", "generator": "VoluLab 0.2" },

  "time": {
    "frames": 300,               // N, optional
    "fps": 30,                   // optional
    "duration": 10.0             // seconds, optional; N / fps if absent
  },

  // optional 4 × 4 column-major matrix from file space to scene space
  "transform": [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1],

  // optional: the world up axis of file space. Absent, the capture
  // convention of OpenCV / COLMAP (-Y up); "z" for +Z up (Blender and
  // the like)
  "space": { "up": "z" },

  "sh": { "bands": 3 },          // 0..3, so K = 0, 3, 8 or 15

  // shared by every page with encoding "webp"
  "codebooks": {
    "scale": [ /* 256 floats */ ],
    "timeScale": [ /* 256 floats */ ],
    "colour": [ /* 256 floats */ ],
    "sh": [ /* 256 floats */ ],
    "shN": { "count": 65536, "file": "shN_centroids.webp" }   // absent at 0 bands
  },

  "levels": [ 0.5, 0.25, 0.125 ],  // S_l per level

  "pages": [
    {
      "id": "static",
      "kind": "static",
      "encoding": "webp",
      "count": 120000,
      "width": 512,
      "mins": [/* x, y, z */], "maxs": [/* x, y, z */]
    },
    {
      "id": "p0000",
      "kind": "dynamic",
      "encoding": "webp",
      "count": 48000,
      "width": 256,
      "mins": [/*…*/], "maxs": [/*…*/],
      "tMin": 0.0, "tMax": 0.25,    // the window: which pages to fetch
      "timeRange": [-0.02, 0.27],   // webp: what the 16-bit time spans
      "velMins": [/*…*/], "velMaxs": [/*…*/]
    },
    {
      "id": "p0001",
      "kind": "dynamic",
      "encoding": "webp",
      "count": 52000,
      "width": 256,
      "mins": [/*…*/], "maxs": [/*…*/],
      "tMin": 0.25, "tMax": 0.5,
      "timeRange": [0.23, 0.52],
      // optional, section 7.3
      "order": "prefix",
      "tierOrder": "importance",
      "importance": "opacityVolume",
      "tierCounts": [5200, 10400, 36400]
    }
  ],

  "blocks": [
    { "level": -1, "page": "p0000", "start": 0,     "count": 30000 },
    { "level": 0,  "segment": 0, "page": "p0000", "start": 30000, "count": 18000 },
    { "level": 1,  "segment": 3, "page": "p0003", "start": 0, "count": 9000, "closed": true },
    // a block on a prefix-ordered page: one [start, count] per tier
    { "level": 0,  "segment": 1, "page": "p0001", "count": 52000,
      "tiers": [[0, 5200], [0, 10400], [0, 36400]] }
  ],

  "extensionsUsed": [],
  "extensionsRequired": []
}
```

Rules:

- Every dynamic primitive belongs to exactly one block; a block's rows are
  contiguous within one page, or, on a prefix-ordered page, within each
  tier. Its tier counts sum to its `count`.
- A static page has no blocks, no `tMin` / `tMax` and, in `webp`, no
  `timeRange`, `velMins` or `velMaxs`: all its rows are present at every
  `t`. A block MUST NOT name a static page.
- A page MAY hold several blocks. Encoders SHOULD group blocks whose
  lifetimes overlap, so a player fetching the pages for a time window
  fetches little it does not need.
- Paths in `pages` resolve to `<id>/<texture>` or `<id>/<buffer>`.
- `space.up` only tells a viewer how to stand the scene upright; it does
  not change how primitives are decoded or conditioned. The only value
  defined is `"z"`; a reader treats any other, or its absence, as -Y up.
- `extensionsUsed` and `extensionsRequired` work as in glTF: a reader MUST
  refuse a file that requires an extension it does not know, and MAY
  ignore one that is only used.

## 9. Playback

A conforming player:

1. reads `meta.json`;
2. for the current `t`, determines the active blocks (section 5) and the
   pages holding them, and fetches the missing ones, ahead of the playhead -
   on prefix-ordered pages only the tiers its detail level needs (7.3);
3. conditions every active primitive (section 6), on the GPU where it can;
4. renders the resulting 3D gaussians with the usual depth sort.

Pages whose blocks have all expired MAY be evicted.

Because conditioning is exact, scrubbing, reverse playback and arbitrary
frame rates need no special handling: any `t` is as valid as a sampled
frame.

## 10. Extension points

Reserved names for later versions:

- `GSV_temporal_sh`: spherindrical harmonics, colour that varies with time
  (as in Yang et al.'s 4DGS).
- `GSV_motion_poly`: polynomial motion and rotation per primitive (Spacetime
  Gaussians), to bring `.splatv` content in.
- `GSV_spz`: SPZ in place of WebP for the dynamic attributes.

### 10.1 `GSV_audio`: audio tracks

Any number of audio tracks, played in sync with the splats. A file with
audio lists `GSV_audio` in `extensionsUsed`, never in `extensionsRequired`:
a reader that does not know it shows the splats in silence.

**Codecs.** A track is one or more stored entries under `audio/`, each a
complete file a browser can decode on its own:

| Codec | Container | Use |
|---|---|---|
| Opus | Ogg (`.opus`) | SHOULD: the default, 48 kHz |
| AAC-LC | MP4 (`.m4a`) | MAY: for players that lack Opus |
| FLAC | `.flac` | MAY: lossless masters |
| PCM | WAV (`.wav`) | MAY: lossless masters, short clips |

A track MAY carry the same audio in more than one codec as `alternatives`;
a player picks the first it can decode.

**Kinds.**

- `stereo` (or `mono`): plain channels, not placed in the scene.
- `ambisonic`: a sound field, order 1 to 3, ACN channel order with SN3D
  normalisation (AmbiX). It is oriented in file space: its first-order
  components X, Y and Z point along file space's x, y and z axes (AmbiX's
  own X front, Y left, Z up is rotated into file space when the file is
  written). It turns with the scene's `transform` and with any transform
  the viewer applies to the scene. A player that decodes only the first
  order uses the first four channels, which are the first order exactly.
- `point`: a mono source at a position in file space, fixed or keyed over
  time, rendered with the player's spatialiser (HRTF on headphones). It
  moves with the scene like a primitive does.

**Timing.** Scene time in seconds is `t · duration` (section 8). Sample `n`
of a track plays at scene time `offset + n / sampleRate`; `offset` may be
negative (audio that starts before the splats) or positive. When a track
has several `segments`, each segment's `start` places it the same way, and
segments MUST NOT overlap. A player:

- uses the audio clock as the master during normal playback and derives
  `t` from it, so picture follows sound, never the other way round;
- mutes, or plays scrub audio, while scrubbing and during reverse or
  non-1× playback;
- treats the scene's own time nodes (retime, loop, trim) as applying to
  audio too, when it applies them to the splats.

**Streaming.** A long track is split into `segments` of a few seconds to a
minute, each an independent file, so a player fetches audio for the same
time window as the pages it fetches (section 9). A short track is one
segment.

```jsonc
"audio": {
  "tracks": [
    {
      "id": "main",
      "label": "Room mix",
      "language": "de",            // BCP 47, optional
      "kind": "stereo",
      "default": true,             // at most one per kind
      "channels": 2,
      "sampleRate": 48000,
      "offset": 0.0,               // seconds of scene time
      "gain": 1.0,                 // linear, optional
      "segments": [
        { "file": "audio/main_000.opus", "start": 0.0,  "duration": 30.0 },
        { "file": "audio/main_001.opus", "start": 30.0, "duration": 12.5 }
      ],
      "alternatives": [
        { "codec": "aac", "segments": [ { "file": "audio/main_000.m4a", "start": 0.0, "duration": 42.5 } ] }
      ]
    },
    {
      "id": "field",
      "kind": "ambisonic",
      "order": 1,                  // 4 channels
      "channels": 4,
      "sampleRate": 48000,
      "segments": [ { "file": "audio/field.opus", "start": 0.0, "duration": 42.5 } ]
    },
    {
      "id": "voice",
      "kind": "point",
      "channels": 1,
      "sampleRate": 48000,
      "position": [0.2, -1.6, 0.0],          // file space, fixed
      // or keyed: [[time, x, y, z], ...] in scene seconds, linear between
      "path": [[0.0, 0.2, -1.6, 0.0], [12.0, 1.1, -1.6, 0.4]],
      "refDistance": 1.0,                     // Web Audio distance model
      "rolloff": 1.0,
      "segments": [ { "file": "audio/voice.opus", "start": 3.0, "duration": 20.0 } ]
    }
  ]
}
```

Rules:

- `codec` is implied by the file extension and MAY be stated; `channels`
  and `sampleRate` MUST match the files.
- `position` and `path` are in file space and go through `transform` like
  primitive positions; `path` wins over `position`.
- An Opus segment SHOULD start with full pre-skip handling, so that
  segments join without a gap or a click: its header's pre-skip covers the
  encoder's look-ahead, and its last granule position cuts the padding off
  the end, so each segment decodes to exactly its `duration`.
- An ambisonic track in Opus uses channel mapping family 2 (RFC 8486).
  Browsers' WebCodecs encode Opus for one or two channels only, so a
  browser-side writer stores a sound field as WAV or FLAC instead.
- `path` times are scene seconds, like `offset`, not seconds into the
  track.

## 11. Conformance

- **Readers** must implement sections 5 and 6 exactly. VoluLab's parity
  check is the model for a conformance test: `gen_parity_fixture.py` (in
  the VolumetricVideo repo) records what the TGH training code produces for
  a small random model, and `tgh-parity.ts` compares a reader against it.
  The tolerances it uses, for the `f32` encoding: identical active sets,
  positions within `1e-4`, covariances within `1e-3` relative, opacity
  within `1e-5`, SH within `1e-6`.
- **Writers** must produce files that pass a reader's validation: counts
  matching the textures, every block in range, codebooks of the stated
  size. A writer never sets zip64 in an all-`webp` file (section 3).
- **Round trip**: `f32` → `webp` → decode must stay within the quantisation
  error of each field (section 7.2).

## 12. Mappings

| Source | To GSV |
|---|---|
| TGH checkpoint (VoluLab `.npz`) | Direct. `_xyz`, `_t`, `_scaling`, `_scaling_t`, `_rotation_l`, `_rotation_r`, `_opacity`, `_features_dc`, `_features_rest` map to section 4.1; `hierarchy.level`, `.segment`, `.seg_len` map to blocks and `levels`. |
| Real-time 4DGS (Yang et al.) | Same primitive, global block only. Its 4D SH needs `GSV_temporal_sh`; without it the time terms are dropped. |
| 3DGS PLY / SOG | A static page. |
| Frame sequences | Not directly. Fitting 4D primitives to a sequence is a training problem, not a conversion. |
| `.splatv` | Only through `GSV_motion_poly`. |

From GSV to the rest is always possible: condition at each frame and write
any static format, PLY, SOG, SPZ or glTF.

## 13. Open questions

- **Name.** `.gsv` showed no prior use in October 2026; the GSVC paper
  (2D gaussians for ordinary video) is the nearest name, and unrelated.
- **Hierarchy semantics** at `t = 1`: the `closed` flag is a proposal; the
  TGH training code's behaviour at the very last instant should be checked
  first.
- **Static set from TGH.** VoluLab's encoder now moves global primitives
  that stand still into the static set (4.2). The tolerances are a first
  choice, checked on one two-layer capture; a model trained in one piece,
  where stillness is only approximate, has not been measured.
- **Codebook scope.** File-wide codebooks keep pages small but force a
  writer to see all data before writing; per-page codebooks would allow
  writing a live capture as it arrives.
- **Texture width.** One width per page or one for the file: per-page
  wastes less space on small blocks, a single width eases GPU atlasing.
- **Prefix order in 4D.** MGS was shown on static scenes. Whether a
  trained prefix order carries over to 4D primitives - and to TGH, where a
  block is already a temporal subset - is untested; so is how much
  `opacityVolume` loses against it at low detail.
- **Temporal scale precision.** On the same capture, a handful of
  primitives change opacity by up to 0.4–0.9 at some instants (mean change
  0.0015). Measured since: the cause is the 16-bit `t`, not the
  `timeScale` codebook - with `t` exact the worst change drops to 0.26.
  Primitives whose temporal std is a small fraction of a frame might store
  their frame index instead.
- **Audio on Safari.** Safari decodes Opus in Ogg only from recent
  versions; until that is general, a writer that wants every browser
  covered adds an AAC alternative (10.1), at the cost of storing the
  sound twice.
- **Relation to MPEG GSC.** If MPEG's dynamic call ends up favouring a
  primitive like this one, GSV should map onto it rather than compete.
