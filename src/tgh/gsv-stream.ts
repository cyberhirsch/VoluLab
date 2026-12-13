import {
    allocTensors,
    checkGsvMeta,
    F32Page,
    GLOBAL_LEVEL,
    GsvMeta,
    GsvPage,
    putDynamicRows,
    putStaticRows,
    requireLittleEndian,
    StaticPage
} from './gsv';
import { decodePalette, decodeWebpPage, MotionPage, WebpPageInfo } from './gsv-webp';
import { TghModel } from './tgh-model';

/**
 * Reading a GSV by time window instead of whole (format-gsv.md, sections 3,
 * 5 and 9): meta.json and the zip's central directory first, then only the
 * rows of the blocks alive around the playhead, each read by its byte range
 * - Blob.slice for a local file, HTTP Range for a URL - so the file is never
 * read whole and never held whole.
 *
 * The unit read is a block, not a page. The writer puts every block of a
 * coarsest-level segment into one page, so a page can be a quarter of the
 * sequence; but an f32 entry is a plain row-major array, stored, and the
 * rows of one block are a contiguous run of it, so each attribute of a
 * block is one range read. A webp page is images, which decode whole: there
 * the page is decoded once per span and the block's rows taken from it.
 *
 * What is resident is a span: two windows of length W, [kW, (k + 2)W),
 * and every block alive in it - the static set and the global block always,
 * plus each level block whose segment meets the span. W is the longest
 * power-of-two fraction for which every span fits the memory budget, worked
 * out from meta.json's counts alone. The playhead is in one of a span's two
 * windows; when it enters the second, the span one window on is built in
 * the background - the window it shares with this one copied over, the
 * new window read - and swapped in while the playhead is still inside both.
 * So the read ahead is one window, and memory is one span, two while a
 * swap is under way.
 *
 * Each block's rows are converted as they are read into the columns the
 * GPU plays (TghModel.restFrame: each gaussian at its temporal centre, plus
 * velocity and falloff), in chunks, so no more than a chunk of the file's
 * own form is held at a time.
 */

/** Bytes of a file by range: a local file, or a URL served with Range support. */
interface RangeSource {
    readonly size: number;
    read(start: number, end: number): Promise<ArrayBuffer>;
}

const blobRangeSource = (blob: Blob): RangeSource => ({
    size: blob.size,
    read: (start: number, end: number) => blob.slice(start, end).arrayBuffer()
});

/**
 * A URL as a range source, when its server says it serves ranges; null
 * when it does not (or does not say how large the file is), and the file
 * is then fetched whole as before.
 */
const urlRangeSource = async (url: string): Promise<RangeSource | null> => {
    let size = NaN;
    try {
        const head = await fetch(url, { method: 'HEAD' });
        if (!head.ok || head.headers.get('accept-ranges') !== 'bytes') return null;
        size = parseInt(head.headers.get('content-length') ?? '', 10);
    } catch {
        return null;
    }
    if (!Number.isFinite(size) || size <= 0) return null;
    return {
        size,
        read: async (start: number, end: number) => {
            if (end <= start) return new ArrayBuffer(0);
            const response = await fetch(url, { headers: { Range: `bytes=${start}-${end - 1}` } });
            if (response.status !== 206 && !(response.status === 200 && start === 0 && end === size)) {
                throw new Error(`GSV: the server did not answer a range request (${response.status})`);
            }
            return response.arrayBuffer();
        }
    };
};

type ZipEntryInfo = {
    // the local header's offset, and where the stored bytes begin once read
    header: number;
    data: number;
    size: number;
};

/**
 * A zip's entries by name, from its central directory, zip64 included
 * (format-gsv.md, section 3: an f32 file may use it). Only stored entries
 * without a data descriptor can be read in place; any other is refused.
 */
class ZipIndex {
    private source: RangeSource;
    private entries = new Map<string, ZipEntryInfo>();

    private constructor(source: RangeSource) {
        this.source = source;
    }

    static async open(source: RangeSource) {
        const index = new ZipIndex(source);
        await index.readDirectory();
        return index;
    }

    private async readDirectory() {
        const { source } = this;
        const tailSize = Math.min(source.size, 65557 + 20);
        const tailStart = source.size - tailSize;
        const tail = new DataView(await source.read(tailStart, source.size));
        let eocd = -1;
        for (let i = tail.byteLength - 22; i >= 0; i--) {
            if (tail.getUint32(i, true) === 0x06054b50) {
                eocd = i;
                break;
            }
        }
        if (eocd < 0) {
            throw new Error('GSV: not a zip archive (no end of central directory)');
        }
        let count = tail.getUint16(eocd + 10, true);
        let cdSize = tail.getUint32(eocd + 12, true);
        let cdOffset = tail.getUint32(eocd + 16, true);
        if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
            // zip64: the locator sits just before the end record
            const loc = eocd - 20;
            if (loc < 0 || tail.getUint32(loc, true) !== 0x07064b50) {
                throw new Error('GSV: zip64 locator missing');
            }
            const at = Number(tail.getBigUint64(loc + 8, true));
            const rec = new DataView(await source.read(at, at + 56));
            if (rec.getUint32(0, true) !== 0x06064b50) {
                throw new Error('GSV: zip64 end of central directory missing');
            }
            count = Number(rec.getBigUint64(32, true));
            cdSize = Number(rec.getBigUint64(40, true));
            cdOffset = Number(rec.getBigUint64(48, true));
        }

        const cd = new DataView(await source.read(cdOffset, cdOffset + cdSize));
        const decoder = new TextDecoder();
        let p = 0;
        for (let e = 0; e < count; e++) {
            if (cd.getUint32(p, true) !== 0x02014b50) {
                throw new Error('GSV: corrupt central directory');
            }
            const flags = cd.getUint16(p + 8, true);
            const method = cd.getUint16(p + 10, true);
            let size = cd.getUint32(p + 20, true);
            const uncompressed = cd.getUint32(p + 24, true);
            const nameLength = cd.getUint16(p + 28, true);
            const extraLength = cd.getUint16(p + 30, true);
            const commentLength = cd.getUint16(p + 32, true);
            let header = cd.getUint32(p + 42, true);
            const name = decoder.decode(new Uint8Array(cd.buffer, p + 46, nameLength));

            // zip64 extended information: present fields in a fixed order
            let x = p + 46 + nameLength;
            const xEnd = x + extraLength;
            while (x + 4 <= xEnd) {
                const id = cd.getUint16(x, true);
                const len = cd.getUint16(x + 2, true);
                if (id === 0x0001) {
                    let f = x + 4;
                    if (uncompressed === 0xffffffff) f += 8;
                    if (size === 0xffffffff) {
                        size = Number(cd.getBigUint64(f, true));
                        f += 8;
                    }
                    if (header === 0xffffffff) {
                        header = Number(cd.getBigUint64(f, true));
                    }
                }
                x += 4 + len;
            }
            p += 46 + nameLength + extraLength + commentLength;
            if (method !== 0 || (flags & 0x9)) {
                // deflated, encrypted or with a trailing descriptor: not readable in place
                this.entries.set(name, { header: -1, data: -1, size });
                continue;
            }
            this.entries.set(name, { header, data: -1, size });
        }
    }

    has(name: string) {
        return this.entries.has(name);
    }

    size(name: string) {
        return this.entry(name).size;
    }

    private entry(name: string) {
        const entry = this.entries.get(name);
        if (!entry) {
            throw new Error(`GSV: ${name} is missing`);
        }
        if (entry.header < 0) {
            throw new Error(`GSV: ${name} is not stored plainly, so it cannot be read in place`);
        }
        return entry;
    }

    /** Bytes `from` to `to` of an entry's data (the whole entry by default). */
    async read(name: string, from = 0, to?: number): Promise<ArrayBuffer> {
        const entry = this.entry(name);
        if (entry.data < 0) {
            const local = new DataView(await this.source.read(entry.header, entry.header + 30));
            if (local.getUint32(0, true) !== 0x04034b50) {
                throw new Error(`GSV: ${name}: corrupt local header`);
            }
            entry.data = entry.header + 30 + local.getUint16(26, true) + local.getUint16(28, true);
        }
        const end = Math.min(to ?? entry.size, entry.size);
        if (from < 0 || from > end) {
            throw new Error(`GSV: ${name}: bytes ${from} to ${end} are outside the entry`);
        }
        return this.source.read(entry.data + from, entry.data + end);
    }
}

/**
 * A run of rows read as one: the static set (from page `page`), a global
 * block, or a level block alive for [from, to) in normalised time.
 */
type StreamUnit = {
    key: string;
    level: number;
    segment: number;
    page: GsvPage;
    start: number;
    count: number;
    from: number;
    to: number;
    isStatic: boolean;
};

// the columns of the frame the GPU plays, in PLY property order (restFrame)
const columnNames = (K: number) => {
    const names = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2'];
    for (let c = 0; c < 3 * K; c++) names.push(`f_rest_${c}`);
    names.push('opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3');
    return names;
};

/**
 * What one resident row costs, in bytes: its columns, its velocity, time
 * and falloff, and what the GPU textures, the sort worker and the editor
 * keep per row besides (estimated).
 */
const bytesPerRow = (K: number) => 4 * columnNames(K).length + 20 + 32;

/** One span's rows, ready to play: columns, motion, and where each unit sits. */
type Span = {
    k: number;
    // the normalised time the span covers, [from, to)
    from: number;
    to: number;
    rows: number;
    units: StreamUnit[];
    // each unit's first row in the span, by key
    offsets: Map<string, number>;
    columns: Map<string, Float32Array>;
    velocityTime: Float32Array;
    falloff: Float32Array;
    // rows of the static set and the global blocks: [0, numAlways)
    numAlways: number;
};

// rows converted per read: what is held at once in the file's own form
const CHUNK_ROWS = 1 << 17;

/** A GSV opened for streaming: its meta, its index and how it will be cut. */
class GsvStream {
    readonly meta: GsvMeta;
    readonly K: number;
    readonly levels: Float64Array;
    // every unit, static set and global blocks first
    readonly units: StreamUnit[];
    readonly totalRows: number;
    readonly alwaysRows: number;
    readonly source: RangeSource;

    private index: ZipIndex;
    private usesWebp: boolean;
    private palette: Float32Array | null = null;

    // the window length and the most rows any span holds with it
    W = 1;
    spanRows = 0;

    private constructor(source: RangeSource, index: ZipIndex, meta: GsvMeta) {
        this.source = source;
        this.index = index;
        this.meta = meta;
        const { K, usesWebp, pages } = checkGsvMeta(meta);
        this.K = K;
        this.usesWebp = usesWebp;
        this.levels = Float64Array.from(meta.levels);

        const units: StreamUnit[] = [];
        for (const page of meta.pages) {
            if (page.kind === 'static') {
                units.push({ key: `s:${page.id}`, level: GLOBAL_LEVEL, segment: 0, page, start: 0, count: page.count, from: -Infinity, to: Infinity, isStatic: true });
            }
        }
        meta.blocks.forEach((block, i) => {
            const page = pages.get(block.page);
            const level = block.level;
            const segment = block.segment ?? 0;
            const global = level === GLOBAL_LEVEL;
            const len = global ? Infinity : this.levels[level];
            units.push({
                key: `b:${i}`,
                level,
                segment,
                page,
                start: block.start,
                count: block.count,
                from: global ? -Infinity : segment * len,
                to: global ? Infinity : (segment + 1) * len,
                isStatic: false
            });
        });
        // the static set and the global blocks, then each level's segments in order
        const rank = (u: StreamUnit) => (u.isStatic ? -2 : u.level);
        units.sort((a, b) => rank(a) - rank(b) || a.segment - b.segment);
        this.units = units;
        this.totalRows = units.reduce((sum, u) => sum + u.count, 0);
        this.alwaysRows = units.filter(u => u.level === GLOBAL_LEVEL).reduce((sum, u) => sum + u.count, 0);
    }

    static async open(source: RangeSource) {
        requireLittleEndian();
        const index = await ZipIndex.open(source);
        const meta = JSON.parse(new TextDecoder().decode(await index.read('meta.json'))) as GsvMeta;
        const stream = new GsvStream(source, index, meta);
        if (stream.usesWebp) {
            stream.palette = await decodePalette(name => stream.readEntry(name), meta.codebooks, stream.K);
        }
        return stream;
    }

    get bytesPerRow() {
        return bytesPerRow(this.K);
    }

    private async readEntry(name: string) {
        return new Uint8Array(await this.index.read(name));
    }

    // the units alive in [from, to)
    private unitsIn(from: number, to: number) {
        return this.units.filter(u => u.from < to && u.to > from);
    }

    /** How many spans there are at window length W: the last starts before t = 1. */
    spanCount(W = this.W) {
        return Math.max(1, Math.ceil(1 / W));
    }

    /**
     * Pick the window length for a budget of resident rows: the longest
     * power-of-two fraction, at most a half, whose every span fits. If
     * none does, the one whose largest span is smallest. Returns whether
     * it fits.
     */
    plan(budgetRows: number) {
        let best = { W: 0.5, rows: Infinity };
        for (let j = 1; j <= 16; j++) {
            const W = 2 ** -j;
            const spans = this.spanCount(W);
            // rows per span: the always-resident ones, plus each level block
            // in every span it meets, by a difference array over spans
            const diff = new Float64Array(spans + 1);
            for (const u of this.units) {
                if (u.level === GLOBAL_LEVEL || u.count === 0) continue;
                // the first span reaches back, the last on, without end
                const k0 = Math.min(spans - 1, Math.max(0, Math.floor(u.from / W) - 1));
                const k1 = Math.min(spans - 1, Math.max(0, Math.ceil(u.to / W) - 1));
                if (k1 < k0) continue;
                diff[k0] += u.count;
                diff[k1 + 1] -= u.count;
            }
            let run = 0;
            let most = 0;
            for (let k = 0; k < spans; k++) {
                run += diff[k];
                most = Math.max(most, run);
            }
            const rows = this.alwaysRows + most;
            if (rows < best.rows) best = { W, rows };
            if (rows <= budgetRows) {
                best = { W, rows };
                break;
            }
            // a window shorter than a frame buys nothing more
            const frames = this.meta.time?.frames ?? 0;
            if (frames > 0 && W < 1 / frames) break;
        }
        this.W = best.W;
        this.spanRows = best.rows;
        return best.rows <= budgetRows;
    }

    /** The span to show normalised time t in, with t in its first window. */
    spanAt(t: number) {
        return Math.min(this.spanCount() - 1, Math.max(0, Math.floor(t / this.W)));
    }

    /** The time span k covers; the last runs on past t = 1. */
    spanRange(k: number) {
        const from = k === 0 ? -Infinity : k * this.W;
        const to = k >= this.spanCount() - 1 ? Infinity : (k + 2) * this.W;
        return { from, to };
    }

    /**
     * Build span k: its units' rows as playable columns. Units that `previous`
     * holds are copied from it; the rest are read. `cancelled` is asked
     * between reads, and a build it says is no longer wanted stops (null).
     *
     * Units to read that lie next to each other in one page - the writer
     * puts a window's segments of a level side by side - are read as one
     * run, a range read per attribute, cut into chunks of CHUNK_ROWS: a
     * fine level has thousands of blocks of a few hundred rows each, and
     * a request per block per attribute would be all overhead.
     */
    async buildSpan(k: number, previous: Span | null, cancelled: () => boolean, progress?: (done: number, total: number) => void): Promise<Span | null> {
        const { from, to } = this.spanRange(k);
        const units = this.unitsIn(from, to);
        const rows = units.reduce((sum, u) => sum + u.count, 0);
        const names = columnNames(this.K);
        const columns = new Map<string, Float32Array>();
        names.forEach(name => columns.set(name, new Float32Array(rows)));
        const velocityTime = new Float32Array(rows * 4);
        const falloff = new Float32Array(rows);
        const offsets = new Map<string, number>();

        const fresh: StreamUnit[] = [];
        let at = 0;
        for (const unit of units) {
            offsets.set(unit.key, at);
            const was = previous?.offsets.get(unit.key);
            if (was !== undefined) {
                for (const name of names) {
                    columns.get(name).set(previous.columns.get(name).subarray(was, was + unit.count), at);
                }
                velocityTime.set(previous.velocityTime.subarray(was * 4, (was + unit.count) * 4), at * 4);
                falloff.set(previous.falloff.subarray(was, was + unit.count), at);
            } else if (unit.count > 0) {
                fresh.push(unit);
            }
            at += unit.count;
        }

        // the units to read as runs of adjacent rows of one page, in chunks
        fresh.sort((a, b) => (a.page.id < b.page.id ? -1 : a.page.id > b.page.id ? 1 : a.start - b.start));
        const chunks: Piece[][] = [];
        let chunk: Piece[] = [];
        let chunkRows = 0;
        const flush = () => {
            if (chunk.length) chunks.push(chunk);
            chunk = [];
            chunkRows = 0;
        };
        for (const unit of fresh) {
            for (let c = 0; c < unit.count;) {
                const last = chunk[chunk.length - 1];
                const adjacent = last && last.unit.page === unit.page && last.unit.isStatic === unit.isStatic &&
                    last.unit.start + last.from + last.count === unit.start + c;
                if (!adjacent || chunkRows >= CHUNK_ROWS) flush();
                const n = Math.min(unit.count - c, CHUNK_ROWS - chunkRows);
                chunk.push({ unit, from: c, count: n });
                chunkRows += n;
                c += n;
            }
        }
        flush();

        const toRead = fresh.reduce((sum, u) => sum + u.count, 0);
        let read = 0;
        // a webp page decodes whole: once per build, whichever unit asks first
        const pages = new Map<string, MotionPage>();
        for (const pieces of chunks) {
            if (cancelled()) return null;
            const model = await this.readPieces(pieces, pages);
            if (cancelled()) return null;
            const frame = model.restFrame();
            let o = 0;
            for (const { unit, from: c, count: n } of pieces) {
                const dst = offsets.get(unit.key) + c;
                for (const name of names) {
                    columns.get(name).set(frame.props.get(name).subarray(o, o + n), dst);
                }
                velocityTime.set(frame.velocityTime.subarray(o * 4, (o + n) * 4), dst * 4);
                falloff.set(frame.falloff.subarray(o, o + n), dst);
                o += n;
                read += n;
            }
            progress?.(read, toRead);
        }

        const numAlways = units.filter(u => u.level === GLOBAL_LEVEL).reduce((sum, u) => sum + u.count, 0);
        return { k, from, to, rows, units, offsets, columns, velocityTime, falloff, numAlways };
    }

    // adjacent pieces of one page (or one decoded webp page), as a model of their own
    private async readPieces(pieces: Piece[], pages: Map<string, MotionPage>) {
        const { K } = this;
        const shStride = 3 + 3 * K;
        const page = pieces[0].unit.page;
        const isStatic = pieces[0].unit.isStatic;
        const id = page.id;
        const n = pieces.reduce((sum, p) => sum + p.count, 0);
        const first = pieces[0].unit.start + pieces[0].from;
        const tensors = allocTensors(n, K, this.usesWebp);

        const floats = async (file: string, per: number) => {
            const buffer = await this.index.read(`${id}/${file}`, first * per * 4, (first + n) * per * 4);
            if (buffer.byteLength !== n * per * 4) {
                throw new Error(`GSV: ${id}/${file} is shorter than its page says`);
            }
            return new Float32Array(buffer);
        };

        // where each piece's rows start in `d`, and the call that puts them
        let put: (o: number, piece: Piece) => void;
        if (this.usesWebp) {
            let d = pages.get(id);
            if (!d) {
                d = await decodeWebpPage(name => this.readEntry(name), id, page.count, page as WebpPageInfo, this.meta.codebooks, K, this.palette, isStatic);
                pages.set(id, d);
            }
            put = (o, { unit, from, count }) => (isStatic ?
                putStaticRows(tensors, o, d, unit.start + from, count, 4, K) :
                putDynamicRows(tensors, o, d, unit.start + from, count, K, unit.level, unit.segment));
        } else if (isStatic) {
            const d: StaticPage = {
                mean: await floats('mean.bin', 3),
                logScale: await floats('logScale.bin', 3),
                rot: await floats('rot.bin', 4),
                opacity: await floats('opacity.bin', 1),
                sh: await floats('sh.bin', shStride)
            };
            put = (o, { count }) => putStaticRows(tensors, o, d, o, count, 3, K);
        } else {
            const d: F32Page = {
                mean: await floats('mean.bin', 4),
                logScale: await floats('logScale.bin', 4),
                rotL: await floats('rotL.bin', 4),
                rotR: await floats('rotR.bin', 4),
                opacity: await floats('opacity.bin', 1),
                sh: await floats('sh.bin', shStride)
            };
            put = (o, { unit, count }) => putDynamicRows(tensors, o, d, o, count, K, unit.level, unit.segment);
        }
        let o = 0;
        for (const piece of pieces) {
            put(o, piece);
            o += piece.count;
        }

        return TghModel.fromTensors({
            ...tensors,
            segLen: this.levels,
            meta: { frames: null, fps: null, zUp: false }
        });
    }
}

// part of a unit, rows `from` to `from + count` of it
type Piece = { unit: StreamUnit, from: number, count: number };

export { GsvStream, blobRangeSource, urlRangeSource, bytesPerRow, columnNames, type RangeSource, type Span, type StreamUnit };
