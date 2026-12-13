/**
 * A zip archive written in one piece, every entry stored.
 *
 * Written by hand rather than with a zip library, and for one reason:
 * readers that take an archive as a stream - Brush's dataset loader -
 * reject entries whose sizes arrive after the data, in a trailing
 * descriptor, which is what a streaming writer must emit, since it does
 * not know the size until the data is written. Holding the whole archive
 * in memory, the size and checksum are known before each header and no
 * descriptor is needed; every local header is then complete, which is
 * also what lets a GSV player read an entry in place by HTTP Range.
 *
 * Stored, because what goes in - jpegs, WebP, float buffers - gains little
 * from deflate, and a stored entry can be read in place.
 *
 * zip64 only where it is allowed and needed: storedZipBlob takes
 * `zip64: true` for archives that may use it (a GSV with lossless pages,
 * format-gsv.md section 3) and then marks only the sizes, offsets and
 * counts that do not fit 32 or 16 bits. Without it, an archive past those
 * limits is refused, as before.
 */

// crc32, because a zip entry has to carry one and the headers are ours
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[i] = c >>> 0;
    }
    return table;
})();

// the running register, so a checksum can be taken a chunk at a time
const crc32Update = (c: number, data: Uint8Array) => {
    for (let i = 0; i < data.length; i++) {
        c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
    }
    return c;
};

const crc32 = (data: Uint8Array) => {
    return (crc32Update(0xffffffff, data) ^ 0xffffffff) >>> 0;
};

/** The checksum of a blob, read as a stream: no more than a chunk in memory. */
const crc32Blob = async (blob: Blob) => {
    let c = 0xffffffff;
    const reader = blob.stream().getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        c = crc32Update(c, value);
    }
    return (c ^ 0xffffffff) >>> 0;
};

type ZipEntry = {
    name: string;
    data: Uint8Array;
};

/** Entries in the order given, then the central directory. */
const storedZip = (files: ZipEntry[]): Uint8Array => {
    const encoder = new TextEncoder();

    type Entry = { name: Uint8Array, data: Uint8Array, crc: number, offset: number };
    const entries: Entry[] = [];

    let size = 0;
    for (const file of files) {
        const name = encoder.encode(file.name);
        entries.push({ name, data: file.data, crc: crc32(file.data), offset: size });
        size += 30 + name.length + file.data.length;     // local header + payload
    }

    const centralOffset = size;
    size += entries.reduce((sum, e) => sum + 46 + e.name.length, 0) + 22;

    // no zip64: past these, the offsets and counts no longer fit
    if (size > 0xffffffff || entries.length >= 0xffff) {
        throw new Error('archive too large: more than 4 GB or 65535 entries');
    }

    const bytes = new Uint8Array(size);
    const view = new DataView(bytes.buffer);
    let at = 0;

    const u32 = (value: number) => {
        view.setUint32(at, value, true);
        at += 4;
    };
    const u16 = (value: number) => {
        view.setUint16(at, value, true);
        at += 2;
    };
    const raw = (value: Uint8Array) => {
        bytes.set(value, at);
        at += value.length;
    };

    for (const entry of entries) {
        u32(0x04034b50);            // local file header
        u16(20);                    // version needed
        u16(0);                     // flags: no data descriptor
        u16(0);                     // method: stored
        u16(0);                     // time
        u16(0x21);                  // date: a valid 1980-01-01
        u32(entry.crc);
        u32(entry.data.length);     // compressed size
        u32(entry.data.length);     // uncompressed size
        u16(entry.name.length);
        u16(0);                     // extra length
        raw(entry.name);
        raw(entry.data);
    }

    for (const entry of entries) {
        u32(0x02014b50);            // central directory header
        u16(20);                    // version made by
        u16(20);                    // version needed
        u16(0);
        u16(0);
        u16(0);
        u16(0x21);
        u32(entry.crc);
        u32(entry.data.length);
        u32(entry.data.length);
        u16(entry.name.length);
        u16(0);                     // extra
        u16(0);                     // comment
        u16(0);                     // disk number
        u16(0);                     // internal attributes
        u32(0);                     // external attributes
        u32(entry.offset);
        raw(entry.name);
    }

    u32(0x06054b50);                // end of central directory
    u16(0);
    u16(0);
    u16(entries.length);
    u16(entries.length);
    u32(size - 22 - centralOffset);
    u32(centralOffset);
    u16(0);

    return bytes;
};

/** a little-endian record of 64-, 32- and 16-bit fields, then raw bytes */
const record = (fields: [number, 2 | 4 | 8][], tail?: Uint8Array) => {
    const size = fields.reduce((sum, [, n]) => sum + n, 0);
    const bytes = new Uint8Array(size + (tail?.length ?? 0));
    const view = new DataView(bytes.buffer);
    let at = 0;
    for (const [value, n] of fields) {
        if (n === 8) view.setBigUint64(at, BigInt(value), true);
        else if (n === 4) view.setUint32(at, value, true);
        else view.setUint16(at, value, true);
        at += n;
    }
    if (tail) bytes.set(tail, at);
    return bytes;
};

// the largest values the plain structures hold; a field at its maximum
// says "see the zip64 record"
const MAX32 = 0xffffffff;
const MAX16 = 0xffff;

/** The zip64 extended information extra field, holding `values` (8 bytes each). */
const zip64Extra = (values: number[]) => record([
    [0x0001, 2], [values.length * 8, 2], ...values.map(v => [v, 8] as [number, 8])
]);

const concat = (a: Uint8Array, b: Uint8Array) => {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
};

/**
 * The local header of a stored entry, as storedZip writes it. A size past
 * 32 bits (allowed only with zip64) goes into the zip64 extra field.
 */
const localHeader = (name: Uint8Array, crc: number, size: number) => {
    const big = size >= MAX32;
    const extra = big ? zip64Extra([size, size]) : new Uint8Array(0);
    const sized = big ? MAX32 : size;
    return record([
        [0x04034b50, 4], [big ? 45 : 20, 2], [0, 2], [0, 2], [0, 2], [0x21, 2],
        [crc, 4], [sized, 4], [sized, 4], [name.length, 2], [extra.length, 2]
    ], concat(name, extra));
};

/**
 * The central directory record of a stored entry at `offset`. A size or
 * offset past 32 bits goes into the zip64 extra field, in the order the
 * format gives: uncompressed size, compressed size, offset.
 */
const centralHeader = (name: Uint8Array, crc: number, size: number, offset: number) => {
    const bigSize = size >= MAX32;
    const bigOffset = offset >= MAX32;
    const values = [...(bigSize ? [size, size] : []), ...(bigOffset ? [offset] : [])];
    const extra = values.length ? zip64Extra(values) : new Uint8Array(0);
    const version = values.length ? 45 : 20;
    return record([
        [0x02014b50, 4], [version, 2], [version, 2], [0, 2], [0, 2], [0, 2], [0x21, 2],
        [crc, 4], [bigSize ? MAX32 : size, 4], [bigSize ? MAX32 : size, 4], [name.length, 2], [extra.length, 2],
        [0, 2], [0, 2], [0, 2], [0, 4], [bigOffset ? MAX32 : offset, 4]
    ], concat(name, extra));
};

/** Whether an archive's end needs the zip64 records. */
const needsZip64End = (count: number, centralSize: number, centralOffset: number) => {
    return count >= MAX16 || centralSize >= MAX32 || centralOffset >= MAX32;
};

/**
 * The end of central directory record - preceded, when the count, size or
 * offset do not fit, by the zip64 end record and its locator, which sit
 * right after the central directory.
 */
const endRecord = (count: number, centralSize: number, centralOffset: number) => {
    if (!needsZip64End(count, centralSize, centralOffset)) {
        return record([
            [0x06054b50, 4], [0, 2], [0, 2], [count, 2], [count, 2], [centralSize, 4], [centralOffset, 4], [0, 2]
        ]);
    }
    const zip64EndAt = centralOffset + centralSize;
    const zip64End = record([
        [0x06064b50, 4], [44, 8], [45, 2], [45, 2], [0, 4], [0, 4],
        [count, 8], [count, 8], [centralSize, 8], [centralOffset, 8]
    ]);
    const locator = record([[0x07064b50, 4], [0, 4], [zip64EndAt, 8], [1, 4]]);
    const plain = record([
        [0x06054b50, 4], [0, 2], [0, 2], [Math.min(count, MAX16), 2], [Math.min(count, MAX16), 2],
        [Math.min(centralSize, MAX32), 4], [Math.min(centralOffset, MAX32), 4], [0, 2]
    ]);
    return concat(concat(zip64End, locator), plain);
};

type BlobZipEntry = {
    name: string;
    data: Blob;
};

type ZipOptions = {
    /** the archive may use zip64 where the plain structures cannot hold a value */
    zip64?: boolean;
};

/**
 * The same archive as storedZip, as a Blob built from parts: the headers
 * are small arrays and every payload is the entry's own blob, referenced
 * rather than copied. A file picked from disk stays on disk; a blob the
 * browser holds is not duplicated, and the browser may page it out.
 *
 * Each entry is read once, as a stream, for its checksum - so every
 * local header is still complete and no data descriptor is needed.
 */
const storedZipBlob = async (files: BlobZipEntry[], signal?: AbortSignal, options: ZipOptions = {}): Promise<Blob> => {
    const encoder = new TextEncoder();
    const parts: BlobPart[] = [];
    const central: Uint8Array<ArrayBuffer>[] = [];

    let size = 0;
    for (const file of files) {
        signal?.throwIfAborted();
        const name = encoder.encode(file.name);
        const crc = await crc32Blob(file.data);
        const header = localHeader(name, crc, file.data.size);
        central.push(centralHeader(name, crc, file.data.size, size));
        parts.push(header, file.data);
        size += header.length + file.data.size;
    }

    const centralOffset = size;
    const centralSize = central.reduce((sum, c) => sum + c.length, 0);
    const end = endRecord(files.length, centralSize, centralOffset);
    size += centralSize + end.length;

    // without zip64, past these the offsets and counts no longer fit
    if (!options.zip64 && (size > MAX32 || files.length >= MAX16)) {
        throw new Error('archive too large: more than 4 GB or 65535 entries');
    }

    parts.push(...central, end);
    return new Blob(parts, { type: 'application/zip' });
};

export { centralHeader, crc32, endRecord, localHeader, storedZip, storedZipBlob, type BlobZipEntry, type ZipEntry, type ZipOptions };
