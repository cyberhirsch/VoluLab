import { AudioFollow, AudioSegment, AudioSettings, defaultAudioSettings, SceneAudio } from './scene-audio';
import { EditOp, PortSpec } from '../edit-ops';
import { Events } from '../events';
import { Scene } from '../scene';
import { ScenePrimitive } from '../scene-primitive';
import { Splat } from '../splat';

/**
 * The audio node: one track in the scene, for the timeline to play.
 *
 * Like a primitive node it makes the thing it stands for and takes nothing
 * in along a chain. Its one named input, `follow`, takes an object or a
 * primitive: a point source then sits in that thing's own space and moves
 * with it, and a sound field turns with it. Settings are edited in place
 * from its face (ui/audio-face.ts), as a light's are.
 */
class AudioOp {
    name = 'audio';

    inputs: Splat[] = [];
    /** the track this node puts in the scene */
    output: SceneAudio;
    scene: Scene;
    bypassed?: boolean;

    constructor(scene: Scene, output: SceneAudio) {
        this.scene = scene;
        this.output = output;
    }

    get ports(): PortSpec[] {
        return [{ name: 'follow', label: 'follow', accepts: ['object', 'primitive'], source: (this.output?.follow as object) ?? null }];
    }

    /** what the graph writes under the node's title */
    get sourceLabel() {
        return this.output?.name ?? 'audio';
    }

    async do() {
        await this.scene.add(this.output);
    }

    undo() {
        this.scene.remove(this.output);
    }

    destroy() {
        this.output?.destroy();
    }
}

/** file name endings taken as audio */
const AUDIO_EXTENSIONS = ['.wav', '.mp3', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.flac', '.weba'];

const isAudioFile = (filename: string) => {
    const lower = filename.toLowerCase();
    return AUDIO_EXTENSIONS.some(ext => lower.endsWith(ext));
};

// Decoded at 48 kHz, Opus's rate, whatever the output runs at: a source
// node resamples on the way out, and a GSV written from these keeps a rate.
let decoder: OfflineAudioContext | null = null;

/** a file as an audio buffer, or null where this browser cannot decode it */
const decodeAudio = async (file: Blob): Promise<AudioBuffer | null> => {
    decoder ??= new OfflineAudioContext(1, 1, 48000);
    try {
        return await decoder.decodeAudioData(await file.arrayBuffer());
    } catch {
        return null;
    }
};

/** the kind a file's channels suggest: 4, 9 or 16 are taken as ambisonics */
const kindFor = (channels: number): AudioSettings['kind'] => {
    if (channels === 1) return 'mono';
    if (channels === 4 || channels === 9 || channels === 16) return 'ambisonic';
    return 'stereo';
};

const registerAudioNodes = (events: Events, scene: Scene) => {
    const tracks = () => (events.invoke('audio.engine')?.tracks ?? []) as SceneAudio[];
    const history = () => (events.invoke('edit.history') ?? { ops: [], cursor: 0 }) as { ops: EditOp[], cursor: number };

    events.function('audio.list', () => tracks());

    /**
     * An audio node for a track already decoded: named, its segments, its
     * settings. quiet: as a project or a GSV opens, without taking the
     * graph's open node.
     */
    events.function('audio.addNode', (name: string, segments: AudioSegment[], settings?: Partial<AudioSettings>, quiet = false) => {
        const track = new SceneAudio(name, segments, { ...defaultAudioSettings(), ...(settings ?? {}) });
        const op = new AudioOp(scene, track);
        const index = history().cursor;
        events.fire('edit.add', op);
        if (!quiet) {
            events.fire('graph.selectIndex', index);
            events.fire('workspace.reveal', 'node');
        }
        return op;
    });

    /** a dropped or imported audio file as an audio node, or null where it does not decode */
    events.function('audio.import', async (file: Blob, filename: string) => {
        const buffer = await decodeAudio(file);
        if (!buffer) return null;
        const name = filename.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
        const segment: AudioSegment = { start: 0, duration: buffer.duration, file, name: filename.replace(/^.*[\\/]/, ''), buffer };
        return events.invoke('audio.addNode', name, [segment], { kind: kindFor(buffer.numberOfChannels), order: 1 });
    });

    // the follow input: an object or a primitive, wired from the graph
    const opFor = (op: EditOp) => (op instanceof AudioOp ? op : null);
    events.on('graph.connect', (op: EditOp, port: string, source: object) => {
        const audio = opFor(op);
        if (!audio || port !== 'follow') return;
        if (source instanceof Splat || source instanceof ScenePrimitive) {
            audio.output.follow = source as unknown as AudioFollow;
            audio.output.changed();
            events.fire('edit.changed');
        }
    });
    events.on('graph.disconnect', (op: EditOp, port: string) => {
        const audio = opFor(op);
        if (!audio || port !== 'follow' || !audio.output.follow) return;
        audio.output.follow = null;
        audio.output.changed();
        events.fire('edit.changed');
    });
    events.on('audio.setFollow', (track: SceneAudio, follow: Splat | ScenePrimitive | null) => {
        track.follow = follow as unknown as AudioFollow;
        track.changed();
        events.fire('edit.changed');
    });
};

export { AUDIO_EXTENSIONS, AudioOp, decodeAudio, isAudioFile, kindFor, registerAudioNodes };
