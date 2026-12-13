import { ZipReadFileSystem } from '@playcanvas/splat-transform';

import { decodeAudio } from './audio-nodes';
import { AUDIO_KINDS, AudioSegment, AudioSettings } from './scene-audio';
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

export { readGsvAudio, SEGMENT_SECONDS, type GsvAudio, type GsvAudioTrack, type ReadTrack };
