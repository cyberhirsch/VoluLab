/**
 * Decoders for the depth images an RGB-D recording holds, and the colour
 * images beside them.
 *
 * A browser's own image decode gives 8 bits a channel, which loses a
 * 16-bit depth PNG: those are read here, inflated with the browser's
 * DecompressionStream. EXR depth (32-bit float or half, uncompressed or
 * ZIP) is read here too; other EXR compressions are refused.
 */

const inflate = async (data: Uint8Array, format: 'deflate' | 'deflate-raw' = 'deflate'): Promise<Uint8Array> => {
    const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream(format));
    return new Uint8Array(await new Response(stream).arrayBuffer());
};

type DepthImage = {
    width: number;
    height: number;
    /** raw sample values: 16-bit integers, or metres for a float image */
    data: Uint16Array | Float32Array;
};

const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
};

/**
 * A PNG's first channel, at its full bit depth: grey 16-bit depth maps
 * (TUM, Redwood, Azure exports), and 8-bit grey too. Non-interlaced only.
 */
const decodePngChannel = async (bytes: Uint8Array): Promise<DepthImage> => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0) !== 0x89504e47) throw new Error('not a PNG');
    let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
    const idat: Uint8Array[] = [];
    for (let at = 8; at + 8 <= bytes.length;) {
        const length = view.getUint32(at);
        const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
        const body = bytes.subarray(at + 8, at + 8 + length);
        if (type === 'IHDR') {
            width = view.getUint32(at + 8);
            height = view.getUint32(at + 12);
            bitDepth = bytes[at + 16];
            colorType = bytes[at + 17];
            interlace = bytes[at + 20];
        } else if (type === 'IDAT') {
            idat.push(body);
        } else if (type === 'IEND') {
            break;
        }
        at += 12 + length;
    }
    if (interlace) throw new Error('interlaced depth PNGs are not supported');
    if (bitDepth !== 8 && bitDepth !== 16) throw new Error(`a ${bitDepth}-bit PNG is not a depth map`);
    const channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[colorType];
    if (!channels) throw new Error('palette PNGs are not depth maps');

    const joined = new Uint8Array(idat.reduce((n, c) => n + c.length, 0));
    idat.reduce((at, c) => {
        joined.set(c, at);
        return at + c.length;
    }, 0);
    const raw = await inflate(joined);

    const bps = bitDepth / 8;
    const bpp = channels * bps;
    const stride = width * bpp;
    const line = new Uint8Array(stride);
    const prior = new Uint8Array(stride);
    const out = new Uint16Array(width * height);
    for (let y = 0; y < height; y++) {
        const src = y * (stride + 1);
        const filter = raw[src];
        for (let x = 0; x < stride; x++) {
            const r = raw[src + 1 + x];
            const a = x >= bpp ? line[x - bpp] : 0;
            const b = prior[x];
            const c = x >= bpp ? prior[x - bpp] : 0;
            let v: number;
            switch (filter) {
                case 1: v = r + a; break;
                case 2: v = r + b; break;
                case 3: v = r + ((a + b) >> 1); break;
                case 4: v = r + paeth(a, b, c); break;
                default: v = r;
            }
            line[x] = v & 255;
        }
        for (let x = 0; x < width; x++) {
            const i = x * bpp;
            out[y * width + x] = bps === 2 ? (line[i] << 8) | line[i + 1] : line[i];
        }
        prior.set(line);
    }
    return { width, height, data: out };
};

const halfToFloat = (h: number) => {
    const s = (h & 0x8000) ? -1 : 1;
    const e = (h >> 10) & 0x1f;
    const f = h & 0x3ff;
    if (e === 0) return s * 2 ** -14 * (f / 1024);
    if (e === 31) return f ? NaN : s * Infinity;
    return s * 2 ** (e - 15) * (1 + f / 1024);
};

/**
 * A scanline EXR's depth channel (Z, then Y, R, or the first), in metres
 * as written. Uncompressed, ZIPS and ZIP; float and half.
 */
const decodeExr = async (bytes: Uint8Array): Promise<DepthImage> => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== 20000630) throw new Error('not an EXR');
    if (view.getUint32(4, true) & 0x200) throw new Error('tiled EXRs are not supported');
    let at = 8;
    const str = () => {
        let s = '';
        while (bytes[at]) s += String.fromCharCode(bytes[at++]);
        at++;
        return s;
    };
    const channels: { name: string, type: number }[] = [];
    let compression = 0;
    let box = [0, 0, 0, 0];
    for (;;) {
        const name = str();
        if (!name) break;
        str(); // type name
        const size = view.getUint32(at, true);
        at += 4;
        const end = at + size;
        if (name === 'channels') {
            while (bytes[at]) {
                const cname = str();
                channels.push({ name: cname, type: view.getInt32(at, true) });
                at += 16;
            }
        } else if (name === 'compression') {
            compression = bytes[at];
        } else if (name === 'dataWindow') {
            const base = at;
            box = [0, 1, 2, 3].map(k => view.getInt32(base + k * 4, true));
        }
        at = end;
    }
    if (![0, 2, 3].includes(compression)) throw new Error('only uncompressed and ZIP EXRs are supported');
    const width = box[2] - box[0] + 1, height = box[3] - box[1] + 1;
    const linesPerBlock = compression === 3 ? 16 : 1;
    const blocks = Math.ceil(height / linesPerBlock);
    const pick = ['Z', 'Y', 'R', 'depth.Z', 'depth.V'].map(n => channels.findIndex(c => c.name === n)).find(i => i >= 0) ?? 0;
    const sizes = channels.map(c => (c.type === 1 ? 2 : 4));
    const pixelBytes = sizes.reduce((a, b) => a + b, 0);
    const out = new Float32Array(width * height);
    const tableAt = at;
    for (let b = 0; b < blocks; b++) {
        const offset = Number(view.getBigUint64(tableAt + b * 8, true));
        const y0 = view.getInt32(offset, true) - box[1];
        const length = view.getUint32(offset + 4, true);
        let data = bytes.subarray(offset + 8, offset + 8 + length);
        const lines = Math.min(linesPerBlock, height - y0);
        const expected = lines * width * pixelBytes;
        if (compression !== 0 && length < expected) {
            const z = await inflate(data);
            // undo the predictor, then the byte interleave
            for (let i = 1; i < z.length; i++) z[i] = (z[i - 1] + z[i] - 128) & 255;
            const plain = new Uint8Array(z.length);
            const half = Math.ceil(z.length / 2);
            for (let i = 0, j = 0; j < z.length; i++) {
                plain[j++] = z[i];
                if (j < z.length) plain[j++] = z[half + i];
            }
            data = plain;
        }
        const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
        for (let l = 0; l < lines; l++) {
            // each line holds every channel's row, one after another
            let p = l * width * pixelBytes;
            for (let c = 0; c < channels.length; c++) {
                if (c === pick) {
                    const row = (y0 + l) * width;
                    for (let x = 0; x < width; x++) {
                        out[row + x] = sizes[c] === 2 ? halfToFloat(dv.getUint16(p + x * 2, true)) :
                            (channels[c].type === 2 ? dv.getFloat32(p + x * 4, true) : dv.getUint32(p + x * 4, true));
                    }
                }
                p += width * sizes[c];
            }
        }
    }
    return { width, height, data: out };
};

/** a colour image as RGBA, through the browser's decoder */
const decodeColor = async (blob: Blob): Promise<{ width: number, height: number, data: Uint8ClampedArray }> => {
    const bitmap = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' } as any);
    try {
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const ctx = canvas.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
        ctx.drawImage(bitmap, 0, 0);
        return { width: bitmap.width, height: bitmap.height, data: ctx.getImageData(0, 0, bitmap.width, bitmap.height).data };
    } finally {
        bitmap.close();
    }
};

/**
 * A depth image file in metres: a 16-bit PNG divided by its scale (units
 * per metre: 1000 for millimetres, 5000 for TUM), an EXR as it is, or
 * raw little-endian float32 or uint16 of the given size.
 */
const decodeDepth = async (name: string, blob: Blob, scale: number, size?: { width: number, height: number }): Promise<{ width: number, height: number, depth: Float32Array }> => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const lower = name.toLowerCase();
    let image: DepthImage;
    if (lower.endsWith('.png')) {
        image = await decodePngChannel(bytes);
    } else if (lower.endsWith('.exr')) {
        image = await decodeExr(bytes);
    } else if (size) {
        const n = size.width * size.height;
        const copy = bytes.slice().buffer;
        image = { ...size, data: bytes.length >= n * 4 ? new Float32Array(copy, 0, n) : new Uint16Array(copy, 0, n) };
    } else {
        throw new Error(`cannot read depth from '${name}'`);
    }
    const depth = new Float32Array(image.width * image.height);
    const { data } = image;
    const k = data instanceof Uint16Array ? 1 / scale : 1;
    for (let i = 0; i < depth.length; i++) {
        const v = data[i] * k;
        depth[i] = Number.isFinite(v) && v > 0 ? v : 0;
    }
    return { width: image.width, height: image.height, depth };
};

export { decodeColor, decodeDepth, decodeExr, decodePngChannel, halfToFloat, inflate };
