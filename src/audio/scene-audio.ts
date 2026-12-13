import { Mat4, Quat, Vec3 } from 'playcanvas';

import { Element, ElementType } from '../element';

/**
 * An audio track in the scene: the audio output of an import node - a GSV's
 * import node, or the import node of an audio file brought in on its own.
 *
 * A track is one or more segments, each a file the browser decodes on its
 * own, placed on scene time: sample n of a segment plays at
 * `offset + segment.start + n / sampleRate` seconds, and scene time is the
 * timeline's frame over its frame rate. That is GSV_audio's model
 * (docs/format-gsv.md, 10.1), so a track read from a GSV and one dropped in
 * as a file are the same thing: a file is a track of one segment at 0.
 *
 * The encoded files are kept as they came, so a project or a GSV can store
 * them again without encoding anything; the decoded buffers are what plays.
 */

type AudioKind = 'stereo' | 'mono' | 'ambisonic' | 'point';

const AUDIO_KINDS: AudioKind[] = ['stereo', 'mono', 'ambisonic', 'point'];

type AudioSegment = {
    /** seconds after the track's offset */
    start: number;
    /** seconds, as decoded */
    duration: number;
    /** the encoded file, as it came */
    file: Blob;
    /** its file name, for the extension that names its codec */
    name: string;
    /** decoded, or null where the browser could not */
    buffer: AudioBuffer | null;
};

type AudioSettings = {
    /** seconds of scene time sample 0 plays at; may be negative */
    offset: number;
    /** linear */
    gain: number;
    mute: boolean;
    solo: boolean;
    kind: AudioKind;
    /** ambisonic order, 1 to 3 */
    order: number;
    /**
     * Where a point source is: in scene space, or, while it follows an
     * object, in that object's own space - for an object read from a GSV
     * that is the file's space.
     */
    position: [number, number, number];
    /** keyed position, [seconds, x, y, z], linear between; wins over position */
    path: [number, number, number, number][] | null;
    refDistance: number;
    rolloff: number;
    /** GSV_audio's own fields, kept so a track read from one is written back with them */
    id?: string;
    label?: string;
    language?: string;
    default?: boolean;
};

const defaultAudioSettings = (): AudioSettings => ({
    offset: 0,
    gain: 1,
    mute: false,
    solo: false,
    kind: 'stereo',
    order: 1,
    position: [0, 0, 0],
    path: null,
    refDistance: 1,
    rolloff: 1
});

/** what a point source or a sound field can follow: an object or a primitive */
type AudioFollow = {
    name: string;
    scene: unknown;
    entity?: { getWorldTransform(): Mat4 };
    position?: Vec3;
    rotation?: Quat;
};

const finite = (v: unknown, fallback: number) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

// peaks per second of the waveform drawn in the timeline
const PEAK_RATE = 200;

/** the loudest sample of each 1/PEAK_RATE of a second, over all channels */
const peaksOf = (buffer: AudioBuffer) => {
    const step = buffer.sampleRate / PEAK_RATE;
    const count = Math.ceil(buffer.length / step);
    const peaks = new Float32Array(count);
    for (let c = 0; c < buffer.numberOfChannels; c++) {
        const data = buffer.getChannelData(c);
        for (let i = 0; i < count; i++) {
            const a = Math.floor(i * step);
            const b = Math.min(data.length, Math.floor((i + 1) * step));
            let m = peaks[i];
            for (let k = a; k < b; k++) {
                const v = Math.abs(data[k]);
                if (v > m) m = v;
            }
            peaks[i] = m;
        }
    }
    return peaks;
};

const local = new Mat4();

class SceneAudio extends Element {
    name: string;
    settings: AudioSettings;
    segments: AudioSegment[];

    /** the object or primitive a point source or a sound field moves with */
    follow: AudioFollow | null = null;

    /**
     * The object whose import brought the track in (a GSV's GSV_audio), or
     * null for an audio file imported on its own. The track is an output of
     * that import node and leaves and comes back with the object.
     */
    owner: object | null = null;

    /** per segment, the waveform the timeline draws */
    peaks: Float32Array[] = [];

    constructor(name: string, segments: AudioSegment[], settings: AudioSettings = defaultAudioSettings()) {
        super(ElementType.audio);
        this.name = name;
        this.segments = segments;
        this.settings = settings;
        this.peaks = segments.map(s => (s.buffer ? peaksOf(s.buffer) : new Float32Array(0)));
    }

    /** channels of the first decoded segment */
    get channels() {
        return this.segments.find(s => s.buffer)?.buffer.numberOfChannels ?? 0;
    }

    get sampleRate() {
        return this.segments.find(s => s.buffer)?.buffer.sampleRate ?? 0;
    }

    /** seconds from the track's first sample to its last */
    get duration() {
        return this.segments.reduce((end, s) => Math.max(end, s.start + s.duration), 0);
    }

    /** seconds of scene time the track starts and ends at */
    get span(): [number, number] {
        const first = this.segments.reduce((m, s) => Math.min(m, s.start), Infinity);
        return [this.settings.offset + (Number.isFinite(first) ? first : 0), this.settings.offset + this.duration];
    }

    get spatial() {
        return this.settings.kind === 'point' || this.settings.kind === 'ambisonic';
    }

    /**
     * Where what it follows puts its own space, or null for scene space. A
     * primitive's size is not a scale for the sound: only its position and
     * turn are taken.
     */
    followTransform(): Mat4 | null {
        const f = this.follow;
        if (!f?.scene) return null;
        if (f.entity) return f.entity.getWorldTransform();
        if (f.position && f.rotation) return local.setTRS(f.position, f.rotation, Vec3.ONE);
        return null;
    }

    /** the point source's position at `time` seconds of scene time (a path's keys are scene time too), in its own space */
    positionAt(time: number, out: Vec3) {
        const path = this.settings.path;
        if (path?.length) {
            if (time <= path[0][0]) return out.set(path[0][1], path[0][2], path[0][3]);
            for (let i = 1; i < path.length; i++) {
                if (time < path[i][0]) {
                    const a = path[i - 1];
                    const b = path[i];
                    const u = (time - a[0]) / Math.max(1e-9, b[0] - a[0]);
                    return out.set(a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u, a[3] + (b[3] - a[3]) * u);
                }
            }
            const last = path[path.length - 1];
            return out.set(last[1], last[2], last[3]);
        }
        const p = this.settings.position;
        return out.set(p[0], p[1], p[2]);
    }

    /** anything about it changed: settings, name, what it follows */
    changed() {
        this.scene?.events.fire('audio.changed', this);
    }

    remove() {
        this.scene?.events.fire('audio.removed', this);
    }

    /** settings for a project; the segments' files are stored beside it */
    docSerialize() {
        const s = this.settings;
        return {
            name: this.name,
            settings: {
                ...s,
                position: [...s.position],
                path: s.path ? s.path.map(k => [...k]) : null
            },
            segments: this.segments.map(seg => ({ start: seg.start, duration: seg.duration, name: seg.name }))
        };
    }

    docDeserialize(doc: any) {
        if (!doc) return;
        this.name = String(doc.name ?? this.name);
        const s = doc.settings ?? {};
        const d = defaultAudioSettings();
        this.settings.offset = finite(s.offset, d.offset);
        this.settings.gain = Math.max(0, finite(s.gain, d.gain));
        this.settings.mute = !!s.mute;
        this.settings.solo = !!s.solo;
        this.settings.kind = AUDIO_KINDS.includes(s.kind) ? s.kind : d.kind;
        this.settings.order = Math.min(3, Math.max(1, Math.round(finite(s.order, 1))));
        if (Array.isArray(s.position) && s.position.length === 3) {
            this.settings.position = [finite(s.position[0], 0), finite(s.position[1], 0), finite(s.position[2], 0)];
        }
        this.settings.path = Array.isArray(s.path) ?
            s.path.filter((k: unknown) => Array.isArray(k) && k.length === 4).map((k: number[]) => k.map(v => finite(v, 0)) as [number, number, number, number]) :
            null;
        this.settings.refDistance = Math.max(1e-3, finite(s.refDistance, d.refDistance));
        this.settings.rolloff = Math.max(0, finite(s.rolloff, d.rolloff));
        ['id', 'label', 'language'].forEach((key) => {
            if (typeof s[key] === 'string') (this.settings as any)[key] = s[key];
        });
        if (typeof s.default === 'boolean') this.settings.default = s.default;
        this.changed();
    }
}

export {
    AUDIO_KINDS,
    PEAK_RATE,
    SceneAudio,
    defaultAudioSettings,
    peaksOf,
    type AudioFollow,
    type AudioKind,
    type AudioSegment,
    type AudioSettings
};
