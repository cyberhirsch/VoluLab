import { AudioFollow, AudioSegment, AudioSettings, defaultAudioSettings, SceneAudio } from './scene-audio';
import { Element, ElementType } from '../element';
import { Events } from '../events';
import { Scene } from '../scene';
import { ScenePrimitive } from '../scene-primitive';
import { Splat } from '../splat';

/**
 * Audio is an output of an import node.
 *
 * A GSV's GSV_audio tracks belong to the GSV's import node, beside its
 * object: they are listed in its pane, and they leave and come back with
 * the object. An audio file imported on its own is an import node of its
 * own, with an audio output and no object; its one named input, `follow`,
 * takes an object or a primitive, which a point source then sits in and a
 * sound field turns with. A track is a SceneAudio in the scene either way,
 * and the engine and the GSV export take what the scene holds.
 *
 * There is no audio node any more: the track and its settings are what it
 * was, and an import node is where a track comes from.
 */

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
    const tracks = () => (scene.getElementsByType(ElementType.audio) as unknown[]).filter(t => t instanceof SceneAudio) as SceneAudio[];

    // an import's tracks, kept while its object is out of the scene (the
    // import node deleted, and maybe undone again)
    const owned = new Map<object, SceneAudio[]>();

    events.function('audio.list', () => tracks());

    /** the tracks an import brought in with its object */
    events.function('audio.of', (owner: object) => owned.get(owner) ?? []);

    /**
     * A track already decoded: named, its segments, its settings, and the
     * object whose import it came with (null: an audio file on its own,
     * an import node of its own). open: select its import node.
     */
    events.function('audio.addTrack', async (name: string, segments: AudioSegment[], settings?: Partial<AudioSettings>, owner: object | null = null, open = false) => {
        const track = new SceneAudio(name, segments, { ...defaultAudioSettings(), ...(settings ?? {}) });
        track.owner = owner;
        if (owner) {
            owned.set(owner, [...(owned.get(owner) ?? []), track]);
        }
        if (!owner || (owner as Element).scene) {
            await scene.add(track);
        }
        if (open) {
            events.fire('graph.selectKey', owner ?? track);
            events.fire('workspace.reveal', 'node');
        }
        events.fire('edit.changed');
        return track;
    });

    /** a dropped or imported audio file as an import node, or null where it does not decode */
    events.function('audio.import', async (file: Blob, filename: string) => {
        const buffer = await decodeAudio(file);
        if (!buffer) return null;
        const name = filename.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
        const segment: AudioSegment = { start: 0, duration: buffer.duration, file, name: filename.replace(/^.*[\\/]/, ''), buffer };
        return events.invoke('audio.addTrack', name, [segment], { kind: kindFor(buffer.numberOfChannels), order: 1 }, null, true);
    });

    // an import's tracks go and come back with its object
    events.on('scene.elementRemoved', (element: Element) => {
        owned.get(element)?.forEach(track => scene.remove(track));
    });
    events.on('scene.elementAdded', (element: Element) => {
        const list = owned.get(element);
        if (!list?.length) return;
        // after the object is in, as the engine and the graph expect
        Promise.all(list.map(track => scene.add(track))).then(() => events.fire('edit.changed'));
    });

    // a new project: every track goes
    events.on('scene.clear', () => {
        tracks().forEach(track => scene.remove(track));
        owned.clear();
    });

    // the follow input of an audio file's import node: an object or a
    // primitive, wired from the graph
    events.on('graph.connect', (key: object, port: string, source: object) => {
        if (!(key instanceof SceneAudio) || port !== 'follow') return;
        if (source instanceof Splat || source instanceof ScenePrimitive) {
            key.follow = source as unknown as AudioFollow;
            key.changed();
            events.fire('edit.changed');
        }
    });
    events.on('graph.disconnect', (key: object, port: string) => {
        if (!(key instanceof SceneAudio) || port !== 'follow' || !key.follow) return;
        key.follow = null;
        key.changed();
        events.fire('edit.changed');
    });
    events.on('audio.setFollow', (track: SceneAudio, follow: Splat | ScenePrimitive | null) => {
        track.follow = follow as unknown as AudioFollow;
        track.changed();
        events.fire('edit.changed');
    });
};

export { AUDIO_EXTENSIONS, decodeAudio, isAudioFile, kindFor, registerAudioNodes };
