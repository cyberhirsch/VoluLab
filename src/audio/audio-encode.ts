/**
 * Audio written out: Opus in Ogg where the browser's WebCodecs can encode
 * it, and WAV where it cannot.
 *
 * The Ogg muxer is written here rather than taken from a library: it is a
 * page format with a checksum and nothing more, and the libraries that do
 * it are under licences this MIT project does not take.
 *
 * An Opus stream starts with the encoder's look-ahead, which the decoder
 * drops again by the pre-skip in the stream's header; the stream's last
 * granule position cuts the padding off its end. So each file decodes to
 * exactly the samples that went in, and segments written one after the
 * other join without a gap (GSV_audio, docs/format-gsv.md 10.1).
 */

// --- Ogg

const OGG_CRC = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let r = i << 24;
        for (let k = 0; k < 8; k++) {
            r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
        }
        table[i] = r >>> 0;
    }
    return table;
})();

const oggCrc = (bytes: Uint8Array) => {
    let crc = 0;
    for (let i = 0; i < bytes.length; i++) {
        crc = ((crc << 8) ^ OGG_CRC[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
    }
    return crc >>> 0;
};

/** one Ogg page holding whole packets */
const oggPage = (packets: Uint8Array[], granule: number, serial: number, sequence: number, flags: number) => {
    const lacing: number[] = [];
    packets.forEach((p) => {
        let n = p.length;
        while (n >= 255) {
            lacing.push(255);
            n -= 255;
        }
        lacing.push(n);
    });
    const bodyLength = packets.reduce((sum, p) => sum + p.length, 0);
    const page = new Uint8Array(27 + lacing.length + bodyLength);
    const view = new DataView(page.buffer);
    page.set([0x4f, 0x67, 0x67, 0x53]);         // OggS
    page[4] = 0;                                // version
    page[5] = flags;
    // granule position, 64 bit; -1 for a page that completes no packet
    view.setUint32(6, granule >>> 0, true);
    view.setUint32(10, Math.floor(granule / 2 ** 32), true);
    view.setUint32(14, serial, true);
    view.setUint32(18, sequence, true);
    view.setUint32(22, 0, true);                // crc, filled in below
    page[26] = lacing.length;
    page.set(lacing, 27);
    let at = 27 + lacing.length;
    packets.forEach((p) => {
        page.set(p, at);
        at += p.length;
    });
    view.setUint32(22, oggCrc(page), true);
    return page;
};

const ascii = (s: string) => Uint8Array.from(s, c => c.charCodeAt(0));

/**
 * Opus packets as an Ogg Opus file (RFC 7845). `samples` is how many
 * samples each packet decodes to at 48 kHz; `length` how many of them,
 * after the pre-skip, are the sound.
 */
const muxOggOpus = (packets: Uint8Array[], samples: number[], channels: number, preSkip: number, length: number) => {
    const serial = (Math.random() * 2 ** 32) >>> 0;
    const pages: Uint8Array[] = [];
    let sequence = 0;

    const head = new Uint8Array(19);
    head.set(ascii('OpusHead'));
    const hv = new DataView(head.buffer);
    head[8] = 1;                                // version
    head[9] = channels;
    hv.setUint16(10, preSkip, true);
    hv.setUint32(12, 48000, true);              // the rate it was made at
    hv.setInt16(16, 0, true);                   // output gain
    head[18] = 0;                               // mapping family: mono or stereo
    pages.push(oggPage([head], 0, serial, sequence++, 0x02));

    const vendor = ascii('VoluLab');
    const tags = new Uint8Array(8 + 4 + vendor.length + 4);
    tags.set(ascii('OpusTags'));
    new DataView(tags.buffer).setUint32(8, vendor.length, true);
    tags.set(vendor, 12);
    pages.push(oggPage([tags], 0, serial, sequence++, 0));

    // pages of about 50 packets (a second at 20 ms), each ending a packet
    const end = preSkip + length;
    let granule = 0;
    for (let i = 0; i < packets.length; i += 50) {
        const group = packets.slice(i, i + 50);
        granule += samples.slice(i, i + 50).reduce((a, b) => a + b, 0);
        const last = i + 50 >= packets.length;
        pages.push(oggPage(group, last ? Math.min(granule, end) : granule, serial, sequence++, last ? 0x04 : 0));
    }

    const out = new Uint8Array(pages.reduce((sum, p) => sum + p.length, 0));
    let at = 0;
    pages.forEach((p) => {
        out.set(p, at);
        at += p.length;
    });
    return out;
};

// --- Opus through WebCodecs

// the DOM's own names for these are not known to the linter
type EncoderConfig = Parameters<AudioEncoder['configure']>[0];
type Description = ArrayBufferLike | ArrayBufferView;

const opusConfig = (channels: number): EncoderConfig => ({
    codec: 'opus',
    sampleRate: 48000,
    numberOfChannels: channels,
    bitrate: channels > 1 ? 128000 : 64000
});

/** whether this browser can encode Opus for this many channels */
const canEncodeOpus = async (channels: number) => {
    if (typeof AudioEncoder === 'undefined' || channels < 1 || channels > 2) return false;
    try {
        return !!(await AudioEncoder.isConfigSupported(opusConfig(channels))).supported;
    } catch {
        return false;
    }
};

/** the pre-skip an encoder's OpusHead names, where it gives one */
const preSkipOf = (description: Description | undefined) => {
    if (!description) return null;
    const bytes = !ArrayBuffer.isView(description) ? new Uint8Array(description) :
        new Uint8Array((description as ArrayBufferView).buffer, (description as ArrayBufferView).byteOffset, (description as ArrayBufferView).byteLength);
    if (bytes.length < 12 || String.fromCharCode(...bytes.slice(0, 8)) !== 'OpusHead') return null;
    return bytes[10] | (bytes[11] << 8);
};

/**
 * Planar channels at 48 kHz as an Ogg Opus file, or null where the browser
 * cannot encode them.
 */
const encodeOpus = async (channels: Float32Array[]): Promise<Uint8Array | null> => {
    const count = channels.length;
    if (!await canEncodeOpus(count)) return null;
    const length = channels[0].length;

    const packets: Uint8Array[] = [];
    const samples: number[] = [];
    let description: Description | undefined;
    let failure: Error | null = null;
    const encoder = new AudioEncoder({
        output: (chunk, meta) => {
            const data = new Uint8Array(chunk.byteLength);
            chunk.copyTo(data);
            packets.push(data);
            samples.push(Math.round((chunk.duration ?? 20000) * 48000 / 1e6));
            if (meta?.decoderConfig?.description) description = meta.decoderConfig.description;
        },
        error: (e) => {
            failure = e;
        }
    });
    encoder.configure(opusConfig(count));

    // libopus's look-ahead at 48 kHz, where the encoder does not say
    const lookAhead = 312;
    // the input runs on by the look-ahead in silence, so the packets
    // cover every sample once the decoder has dropped the pre-skip
    const padded = length + 960 * 2;
    const block = 48000;
    for (let at = 0; at < padded; at += block) {
        const n = Math.min(block, padded - at);
        const planar = new Float32Array(n * count);
        for (let c = 0; c < count; c++) {
            const from = channels[c].subarray(Math.min(at, length), Math.min(at + n, length));
            planar.set(from, c * n);
        }
        const data = new AudioData({
            format: 'f32-planar',
            sampleRate: 48000,
            numberOfFrames: n,
            numberOfChannels: count,
            timestamp: Math.round(at / 48000 * 1e6),
            data: planar
        });
        encoder.encode(data);
        data.close();
    }
    await encoder.flush();
    encoder.close();
    if (failure) throw failure;

    const preSkip = preSkipOf(description) ?? lookAhead;
    return muxOggOpus(packets, samples, count, preSkip, length);
};

// --- WAV

/** planar channels as a 16-bit PCM WAV file */
const encodeWav = (channels: Float32Array[], sampleRate: number) => {
    const count = channels.length;
    const length = channels[0]?.length ?? 0;
    const bytes = new Uint8Array(44 + length * count * 2);
    const v = new DataView(bytes.buffer);
    bytes.set(ascii('RIFF'), 0);
    v.setUint32(4, 36 + length * count * 2, true);
    bytes.set(ascii('WAVEfmt '), 8);
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, count, true);
    v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * count * 2, true);
    v.setUint16(32, count * 2, true);
    v.setUint16(34, 16, true);
    bytes.set(ascii('data'), 36);
    v.setUint32(40, length * count * 2, true);
    let at = 44;
    for (let i = 0; i < length; i++) {
        for (let c = 0; c < count; c++) {
            const s = Math.max(-1, Math.min(1, channels[c][i]));
            v.setInt16(at, Math.round(s * 32767), true);
            at += 2;
        }
    }
    return bytes;
};

export { canEncodeOpus, encodeOpus, encodeWav, muxOggOpus, oggCrc };
