import { ZipReadFileSystem } from '@playcanvas/splat-transform';
import { Mat4, Quat, Vec3 } from 'playcanvas';

import { encodeOpus, encodeWav } from './audio-encode';
import { decodeAudio } from './audio-nodes';
import { AUDIO_KINDS, AudioSegment, AudioSettings, SceneAudio } from './scene-audio';
import { BlobReadSource } from '../io';

/**
 * GSV_audio (docs/format-gsv.md 10.1): a GSV's audio tracks read into audio
 * nodes, and the scene's audio nodes written into a GSV.
 *
 * Read: each track's segments, from the first of its codings - the track's
 * own, then its alternatives - that this browser decodes. Decoding the
 * first segment is the test: a browser's word on what it plays is only a
 * "maybe". The reader holds the whole GSV in memory already, so segments are
 * read whole, not by time window.
 *
 * Write: Opus in Ogg where WebCodecs encodes it (mono and stereo), WAV
 * otherwise - an ambisonic track's four or more channels, and browsers
 * without an Opus encoder. A track longer than SEGMENT_SECONDS is cut into
 * segments of that length. Muted tracks, and those another's solo silences,
 * are left out: the file holds what is heard.
 */

type GsvAudioSegment = { file: string, start: number, duration: number };

type GsvAudioTrack = {
    id: string;
    label?: string;
    language?: string;
    kind: string;
    default?: boolean;
    channels: number;
    sampleRate: number;
    offset?: number;
    gain?: number;
    order?: number;
    position?: number[];
    path?: number[][];
    refDistance?: number;
    rolloff?: number;
    segments: GsvAudioSegment[];
    alternatives?: { codec?: string, segments: GsvAudioSegment[] }[];
};

type GsvAudio = { tracks: GsvAudioTrack[] };

/** seconds of audio per written segment */
const SEGMENT_SECONDS = 30;

/** a track read from a GSV, ready to become an audio node */
type ReadTrack = { name: string, settings: Partial<AudioSettings>, segments: AudioSegment[] };

const readEntry = async (fs: ZipReadFileSystem, name: string) => {
    const source = await fs.createSource(name);
    try {
        const stream = source.read();
        const bytes = await stream.readAll();
        stream.close();
        return bytes;
    } finally {
        source.close();
    }
};

const finite = (v: unknown, fallback: number) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

/** the settings a track's fields give */
const settingsOf = (t: GsvAudioTrack): Partial<AudioSettings> => {
    const kind = AUDIO_KINDS.includes(t.kind as any) ? t.kind as AudioSettings['kind'] : 'stereo';
    const p = Array.isArray(t.position) && t.position.length === 3 ? t.position.map(v => finite(v, 0)) as [number, number, number] : [0, 0, 0] as [number, number, number];
    const path = Array.isArray(t.path) ?
        t.path.filter(k => Array.isArray(k) && k.length === 4).map(k => k.map(v => finite(v, 0)) as [number, number, number, number]) :
        null;
    return {
        kind,
        offset: finite(t.offset, 0),
        gain: Math.max(0, finite(t.gain, 1)),
        order: Math.min(3, Math.max(1, Math.round(finite(t.order, 1)))),
        position: p,
        path: path?.length ? path : null,
        refDistance: Math.max(1e-3, finite(t.refDistance, 1)),
        rolloff: Math.max(0, finite(t.rolloff, 1)),
        ...(typeof t.id === 'string' ? { id: t.id } : {}),
        ...(typeof t.label === 'string' ? { label: t.label } : {}),
        ...(typeof t.language === 'string' ? { language: t.language } : {}),
        ...(typeof t.default === 'boolean' ? { default: t.default } : {})
    };
};

/** a GSV's audio tracks, decoded; tracks no coding of which decodes here are left out */
const readGsvAudio = async (blob: Blob): Promise<{ tracks: ReadTrack[], skipped: string[] }> => {
    const fs = new ZipReadFileSystem(new BlobReadSource(blob));
    const tracks: ReadTrack[] = [];
    const skipped: string[] = [];
    try {
        const meta = JSON.parse(new TextDecoder().decode(await readEntry(fs, 'meta.json')));
        const audio = meta.audio as GsvAudio | undefined;
        if (!Array.isArray(audio?.tracks)) return { tracks, skipped };

        for (const track of audio.tracks) {
            const codings = [track.segments, ...(track.alternatives ?? []).map(a => a.segments)].filter(Array.isArray);
            let segments: AudioSegment[] | null = null;
            for (const coding of codings) {
                const decoded: AudioSegment[] = [];
                for (const seg of coding) {
                    const file = new Blob([await readEntry(fs, seg.file) as BlobPart]);
                    const buffer = await decodeAudio(file);
                    if (!buffer) break;
                    decoded.push({ start: finite(seg.start, 0), duration: buffer.duration, file, name: seg.file.replace(/^.*\//, ''), buffer });
                }
                if (decoded.length === coding.length && decoded.length > 0) {
                    segments = decoded;
                    break;
                }
            }
            const name = track.label ?? track.id ?? `track ${tracks.length + 1}`;
            if (segments) {
                tracks.push({ name, settings: settingsOf(track), segments });
            } else {
                skipped.push(name);
            }
        }
    } finally {
        fs.close();
    }
    return { tracks, skipped };
};

const rot = new Quat();
const v = new Vec3();

/**
 * A track's channels for one written segment, in file space. A sound field
 * not following the object written is oriented in scene space, and is
 * turned into the file's: first order turns as a vector does (ACN Y Z X);
 * higher orders keep their first four channels only.
 */
const channelsOf = (buffer: AudioBuffer, from: number, to: number, ambisonic: boolean, toFile: Mat4 | null) => {
    const count = ambisonic ? Math.min(4, buffer.numberOfChannels) : buffer.numberOfChannels;
    const out: Float32Array[] = [];
    for (let c = 0; c < count; c++) {
        out.push(buffer.getChannelData(c).slice(from, to));
    }
    if (ambisonic && count === 4 && toFile) {
        rot.setFromMat4(toFile);
        const [, y, z, x] = out;
        for (let i = 0; i < x.length; i++) {
            rot.transformVector(v.set(x[i], y[i], z[i]), v);
            x[i] = v.x;
            y[i] = v.y;
            z[i] = v.z;
        }
    }
    return out;
};

type WriteContext = {
    /** the object the GSV is written from: tracks following it are in its space already */
    followed: object | null;
    /** scene space to the file's, for tracks not following it */
    toFile: Mat4 | null;
};

/** the scene's audible tracks as GSV_audio: the meta.json part, and the files */
const writeGsvAudio = async (tracks: SceneAudio[], context: WriteContext) => {
    const solo = tracks.some(t => t.settings.solo);
    const audible = tracks.filter(t => !t.settings.mute && (!solo || t.settings.solo) && t.segments.some(s => s.buffer));
    const files: { name: string, data: Uint8Array }[] = [];
    const meta: GsvAudio = { tracks: [] };
    const ids = new Set<string>();
    const defaults = new Set<string>();

    for (const track of audible) {
        const s = track.settings;
        // a unique id a file name can carry
        const base = (s.id ?? track.name).replace(/[^\w-]+/g, '_').slice(0, 40) || 'track';
        let id = base;
        for (let n = 2; ids.has(id); n++) id = `${base}_${n}`;
        ids.add(id);

        const inFileSpace = context.followed !== null && track.follow === context.followed;
        const toFile = inFileSpace ? null : context.toFile;
        const ambisonic = s.kind === 'ambisonic' && track.channels >= 4;

        const segments: GsvAudioSegment[] = [];
        let channels = 0;
        let sampleRate = 0;
        for (const seg of track.segments) {
            const buffer = seg.buffer;
            if (!buffer) continue;
            sampleRate = buffer.sampleRate;
            const step = Math.round(SEGMENT_SECONDS * buffer.sampleRate);
            for (let from = 0; from < buffer.length; from += step) {
                const to = Math.min(buffer.length, from + step);
                const data = channelsOf(buffer, from, to, ambisonic, toFile);
                channels = data.length;
                const opus = buffer.sampleRate === 48000 ? await encodeOpus(data) : null;
                const name = `audio/${id}_${String(segments.length).padStart(3, '0')}.${opus ? 'opus' : 'wav'}`;
                files.push({ name, data: opus ?? encodeWav(data, buffer.sampleRate) });
                segments.push({ file: name, start: seg.start + from / buffer.sampleRate, duration: (to - from) / buffer.sampleRate });
            }
        }

        // a point source's position, in file space
        const position = (p: number[]) => {
            v.set(p[0], p[1], p[2]);
            toFile?.transformPoint(v, v);
            return [v.x, v.y, v.z];
        };
        const kind = s.kind === 'ambisonic' && !ambisonic ? 'stereo' : s.kind;
        const isDefault = s.default && !defaults.has(kind);
        if (isDefault) defaults.add(kind);

        meta.tracks.push({
            id,
            ...(s.label ?? track.name ? { label: s.label ?? track.name } : {}),
            ...(s.language ? { language: s.language } : {}),
            kind,
            ...(isDefault ? { default: true } : {}),
            channels,
            sampleRate,
            offset: s.offset,
            ...(s.gain !== 1 ? { gain: s.gain } : {}),
            ...(kind === 'ambisonic' ? { order: 1 } : {}),
            ...(kind === 'point' ? {
                position: position(s.position),
                ...(s.path?.length ? { path: s.path.map(k => [k[0], ...position(k.slice(1))]) } : {}),
                refDistance: s.refDistance,
                rolloff: s.rolloff
            } : {}),
            segments
        });
    }

    return meta.tracks.length ? { meta, files } : null;
};

export { readGsvAudio, writeGsvAudio, SEGMENT_SECONDS, type GsvAudio, type GsvAudioTrack, type ReadTrack };
