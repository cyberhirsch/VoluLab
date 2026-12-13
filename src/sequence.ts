import { Asset, Quat } from 'playcanvas';

import { ElementType } from './element';
import { Events } from './events';
import { loadGSplatData, MappedReadFileSystem, validateGSplatData } from './io';
import { Scene } from './scene';
import { Splat } from './splat';

type FrameData = {
    asset: Asset;
    rotation: Quat;
};

// A source of animation frames. getFrame produces a ready gsplat Asset (plus the
// orientation to apply when the persistent splat is first created) for a frame.
interface FrameSource {
    readonly frameCount: number;
    getFrame(index: number): Promise<FrameData>;
    destroy(): void;

    // A source played on the GPU (a 4D model): its getFrame gives one asset,
    // used for every frame, and showFrame moves the persistent splat to
    // another frame without new data.
    showFrame?(splat: Splat, index: number): void;

    // A source loaded frame by frame that plays beside the others (an
    // RGB-D recording) rather than in the one slot: each has an object
    // of its own, as a model played on the GPU does.
    readonly beside?: boolean;

    // A beside source that puts a frame into its object itself, in place
    // of getFrame and a swap; false where it cannot, and getFrame is used
    playInto?(splat: Splat, index: number, alive: () => boolean): Promise<boolean>;

    // A frame of a beside source did not come in or could not be shown:
    // the source says so where the user looks (its node's panel)
    failed?(error: unknown): void;
}

/** a source loaded frame by frame into an object of its own, beside the others */
type Player = {
    source: FrameSource;
    splat: Splat;
    current: number;
    loading: Promise<void> | null;
    next: number;
};

// PLY sequence: a set of frameNNNN.ply files, sorted by trailing frame number.
class PlyFrameSource implements FrameSource {
    private files: File[];
    private scene: Scene;

    constructor(files: File[], scene: Scene) {
        this.scene = scene;

        // eslint-disable-next-line regexp/no-super-linear-backtracking
        const regex = /(.*?)(\d+)(?:\.compressed)?\.ply$/;
        const key = (f: File) => f.name?.toLowerCase().match(regex)?.[2];
        this.files = files.slice().sort((a, b) => {
            const av = key(a);
            const bv = key(b);
            return (av && bv) ? parseInt(av, 10) - parseInt(bv, 10) : 0;
        });
    }

    get frameCount() {
        return this.files.length;
    }

    async getFrame(index: number): Promise<FrameData> {
        const file = this.files[index];
        const fileSystem = new MappedReadFileSystem();
        fileSystem.addFile(file.name, file);

        // skipReorder: animation frames prioritise load speed over morton ordering
        const { gsplatData, transform } = await loadGSplatData(file.name, fileSystem, true);
        validateGSplatData(gsplatData);

        const asset = this.scene.assetLoader.createGSplatAsset(gsplatData, file.name);
        return { asset, rotation: transform.rotation };
    }

    destroy() {}
}

/**
 * Manages animation-sequence playback (PLY sequence), and the 4D models
 * played on the GPU.
 *
 * A source played on the GPU (a GSV or NPZ model) needs the sequence only
 * for its first frame: after that its object follows the timeline through
 * its own time nodes (Splat.showFrame, editor.ts), so any number can be in
 * the scene at once, and importing one adds it beside the others
 * (`sequence.add`). The source stays known by its object
 * (`sequence.sourceOf`), for the project and the GSV export.
 *
 * A sequence whose frames are loaded one by one (a PLY sequence, a model
 * conditioned on the CPU) is the one in the slot below; another takes its
 * place.
 *
 * A sequence is rendered by a single persistent Splat element whose gaussian data
 * is swapped in place each frame (Splat.replaceData). This keeps the user's
 * whole-model transform and visual properties across frames and avoids the full
 * element teardown/recreate (and scene-reset prompt) of the previous approach.
 */
const registerSequenceEvents = (events: Events, scene: Scene) => {
    let source: FrameSource | null = null;
    let splat: Splat | null = null;
    let currentFrame = -1;
    let loading = false;
    let nextFrame = -1;
    let loadingPromise: Promise<void> | null = null;

    // the GPU-played models, by the object each plays in
    let gpuSources = new WeakMap<Splat, FrameSource>();

    // the sources played frame by frame beside the others, by their object
    let players = new Map<Splat, Player>();

    // apply a frame's data to the persistent splat, creating it on the first frame
    const applyFrame = async (data: FrameData, frame: number, from: FrameSource) => {
        if (!splat) {
            splat = new Splat(data.asset, data.rotation);
            // a GPU-played model gets its motion before it is added: added
            // first, it draws every gaussian at its temporal centre until then
            from.showFrame?.(splat, frame);
            await scene.add(splat);
        } else {
            const target = splat;

            // in-place swap: preserves entity transform, visual props and selection
            await target.replaceData(data.asset);

            // The edits were made against the frame that just went away, so
            // they are re-run against this one - which is what makes a
            // selection or a grade belong to the shot rather than to a still.
            await events.invoke('edit.reapplyAll');
            if (source === from && splat === target) {
                from.showFrame?.(target, frame);
            }
        }
    };

    // release an asset whose load was abandoned (source switched mid-load)
    const discardAsset = (asset: Asset) => {
        asset.registry?.remove(asset);
        asset.unload();
    };

    /**
     * A model played on the GPU into an object of its own, beside whatever
     * is in the scene: its first frame, at the timeline's frame, and the
     * timeline as long as the longest model. Resolves to the object.
     */
    const addGpu = async (from: FrameSource) => {
        const frame = Math.max(0, (events.invoke('timeline.frame') as number) ?? 0);
        const data = await from.getFrame(0);
        const added = new Splat(data.asset, data.rotation);
        // its motion before it is added: added first, it draws every
        // gaussian at its temporal centre until then
        from.showFrame(added, frame);
        const others = (scene.getElementsByType(ElementType.splat) as Splat[]).filter(s => s.motion && s.motionFrames > 0);
        await scene.add(added);
        gpuSources.set(added, from);
        const frames = others.length ? Math.max(events.invoke('timeline.frames') ?? 0, from.frameCount) : from.frameCount;
        events.fire('timeline.setFrames', frames);
        return added;
    };

    // the frame a beside source shows at a timeline frame: a shorter one
    // holds its last frame
    const besideFrame = (player: Player, frame: number) => Math.max(0, Math.min(player.source.frameCount - 1, frame));

    /**
     * Load a frame into a beside source's object. One load at a time per
     * object: a frame asked for meanwhile waits, and only the newest one
     * asked for is loaded after it (scrubbing).
     */
    const playBeside = (player: Player, frame: number, force = false): Promise<void> => {
        const target = besideFrame(player, frame);
        if (player.loading) {
            player.next = target;
            if (force) player.current = -1;
            return player.loading;
        }
        if (!force && target === player.current) return Promise.resolve();
        // out of the scene (its import node deleted): nothing to show
        if (!player.splat.scene) return Promise.resolve();
        player.loading = (async () => {
            try {
                const alive = () => players.get(player.splat) === player && !!player.splat.scene;
                // a source that shows its frames in place itself (an RGB-D video played in real time)
                if (await player.source.playInto?.(player.splat, target, alive)) {
                    if (alive()) {
                        player.current = target;
                        await events.invoke('edit.reapplyAll', [player.splat]);
                    }
                    return;
                }
                const data = await player.source.getFrame(target);
                if (players.get(player.splat) !== player || !player.splat.scene) {
                    discardAsset(data.asset);
                    return;
                }
                await player.splat.replaceData(data.asset);
                player.current = target;
                // the edits on it are run again against this frame
                await events.invoke('edit.reapplyAll', [player.splat]);
            } catch (error) {
                console.error(error);
                player.source.failed?.(error);
            } finally {
                player.loading = null;
                if (player.next !== -1) {
                    const next = player.next;
                    player.next = -1;
                    if (next !== player.current) await playBeside(player, next);
                }
            }
        })();
        return player.loading;
    };

    /** a source played frame by frame beside the others: its first frame, in an object of its own */
    const addBeside = async (from: FrameSource) => {
        const frame = Math.max(0, (events.invoke('timeline.frame') as number) ?? 0);
        const at = Math.max(0, Math.min(from.frameCount - 1, frame));
        const data = await from.getFrame(at);
        const added = new Splat(data.asset, data.rotation);
        await scene.add(added);
        players.set(added, { source: from, splat: added, current: at, loading: null, next: -1 });
        fitTimeline(added); // eslint-disable-line no-use-before-define
        return added;
    };

    /**
     * The timeline as long as a beside source: alone in the scene, its
     * length; with other moving things, at least its length.
     */
    const fitTimeline = (of: Splat) => {
        const own = players.get(of)?.source.frameCount ?? 0;
        if (own <= 1) return;
        const others = (scene.getElementsByType(ElementType.splat) as Splat[]).some(s => s !== of && ((s.motion && s.motionFrames > 0) || (players.get(s)?.source.frameCount ?? 0) > 1));
        events.fire('timeline.setFrames', others ? Math.max(events.invoke('timeline.frames') ?? 0, own) : own);
    };

    // let go of the source and its splat without touching the scene
    const release = () => {
        source?.destroy();
        source = null;
        splat = null;
        currentFrame = -1;
        nextFrame = -1;
    };

    const setSource = (newSource: FrameSource) => {
        source?.destroy();
        source = newSource;
        currentFrame = -1;
        nextFrame = -1;

        // tear down the previous sequence's splat so the new source's first frame
        // is bound as an initial load (applying its rotation/name) rather than
        // swapped onto the old element. splat is cleared first, so the removal
        // below is not taken for the user removing it
        if (splat) {
            const old = splat;
            splat = null;
            scene.remove(old);
            old.destroy();
        }

        events.fire('timeline.frames', source.frameCount);
    };

    const setFrame = async (frame: number) => {
        // a model played on the GPU is asked for every frame: its time
        // nodes may make its sequence longer than the source's own
        if (!source || frame < 0 || (frame >= source.frameCount && !source.showFrame)) {
            return;
        }

        // out of the scene (its import node deleted): nothing to show
        if (splat && !splat.scene) {
            return;
        }

        // coalesce while a frame is in flight (rapid scrubbing)
        if (loading) {
            nextFrame = frame;
            return;
        }

        if (frame === currentFrame) {
            return;
        }

        if (source.showFrame && splat) {
            source.showFrame(splat, frame);
            currentFrame = frame;
            return;
        }

        try {
            await loadFrame(frame); // eslint-disable-line no-use-before-define
        } catch (error) {
            console.error(error);
        }
    };

    // the one place a frame is loaded: setFrame and setFrameAsync both come
    // through here and wait on loadingPromise, so two loads never run at once
    // (two first frames would each create a splat, and one would be orphaned)
    const loadFrame = (frame: number) => {
        const loadSource = source;
        loading = true;
        loadingPromise = (async () => {
            try {
                const data = await loadSource.getFrame(frame);
                if (source !== loadSource) {
                    // source was switched (or the scene cleared) while loading — discard
                    // this frame's asset rather than applying a stale one
                    discardAsset(data.asset);
                } else {
                    // applyFrame swaps data in place; replaceData keeps the previous frame
                    // on screen until the new one has rendered, so no extra wait is needed
                    await applyFrame(data, frame, loadSource);
                    if (source === loadSource) {
                        currentFrame = frame;
                    }
                }
            } finally {
                loading = false;
                loadingPromise = null;

                // process the most recent frame requested while we were loading
                if (nextFrame !== -1) {
                    const frameToLoad = nextFrame;
                    nextFrame = -1;
                    setFrame(frameToLoad);
                }
            }
        })();
        return loadingPromise;
    };

    events.on('sequence.setPlyFrames', (files: File[]) => {
        setSource(new PlyFrameSource(files, scene));
    });

    // a caller-built source (e.g. a TGH model evaluated per frame): one
    // played on the GPU is added beside the others, one loaded frame by
    // frame takes the slot
    events.on('sequence.setSource', (newSource: FrameSource) => {
        if (newSource.beside) {
            addBeside(newSource).catch(e => console.error(e));
        } else if (newSource.showFrame) {
            addGpu(newSource).catch(e => console.error(e));
        } else {
            setSource(newSource);
        }
    });

    /**
     * A source added to the scene, resolving to the object it plays in once
     * its first frame is in: beside the others for one played on the GPU,
     * in the slot for one loaded frame by frame.
     */
    events.function('sequence.add', async (newSource: FrameSource): Promise<Splat | null> => {
        if (newSource.beside) return await addBeside(newSource);
        if (newSource.showFrame) return await addGpu(newSource);
        setSource(newSource);
        await events.invoke('plysequence.setFrameAsync', 0);
        return splat;
    });

    // the sequence in the slot - loaded frame by frame - and its object
    events.function('sequence.source', () => source);
    events.function('sequence.splat', () => splat);

    /**
     * Another source for an object played on the GPU: a streamed model
     * loaded whole (gsv-stream-events.ts) plays on in the same object.
     */
    events.function('sequence.replaceSource', (of: Splat, next: FrameSource) => {
        if (gpuSources.has(of)) gpuSources.set(of, next);
    });

    /** the source an object plays from: a model on the GPU, or the slot's */
    events.function('sequence.sourceOf', (of: Splat | null) => {
        if (!of) return null;
        return gpuSources.get(of) ?? players.get(of)?.source ?? (of === splat ? source : null);
    });

    /**
     * Load a beside source's frame again, its settings changed: in place,
     * keeping the object and the nodes on it. Resolves once it is shown.
     */
    events.function('sequence.reload', (of: Splat) => {
        const player = players.get(of);
        if (!player) return Promise.resolve();
        fitTimeline(of);
        return playBeside(player, Math.max(0, (events.invoke('timeline.frame') as number) ?? 0), true);
    });

    /**
     * An object already in the scene (a project's, stored as the frame it
     * showed) handed to a beside source, which loads the timeline's frame
     * into it. Resolves once that is shown.
     */
    events.function('sequence.adopt', (of: Splat, from: FrameSource) => {
        const player: Player = { source: from, splat: of, current: -1, loading: null, next: -1 };
        players.set(of, player);
        fitTimeline(of);
        return playBeside(player, Math.max(0, (events.invoke('timeline.frame') as number) ?? 0), true);
    });

    // the objects beside sources play in, and the longest of them
    events.function('sequence.beside', () => [...players.keys()]);
    events.function('sequence.besideFrames', () => Math.max(0, ...[...players.values()].map(p => p.source.frameCount)));

    events.on('timeline.frame', async (frame: number) => {
        players.forEach(player => playBeside(player, frame));
        await setFrame(frame);
    });

    // drop references when the scene is cleared (scene.clear destroys the splat)
    events.on('scene.clear', () => {
        release();
        gpuSources = new WeakMap();
        players.forEach(player => player.source.destroy());
        players = new Map();
    });

    // "Remove Splat" destroys the sequence's splat directly: the sequence
    // goes with it, or every later frame change works on a destroyed element
    // (A deleted import node takes it out as a step of the history, which
    // undo takes back: the sequence keeps it, and waits.)
    events.on('scene.elementRemoved', (element: unknown) => {
        if (splat && element === splat && !events.invoke('edit.applying')) {
            release();
        }
        const player = players.get(element as Splat);
        if (player && !events.invoke('edit.applying')) {
            players.delete(player.splat);
            player.source.destroy();
        }
    });

    // Async per-frame advance for the video renderer (render.ts). Awaits the frame
    // swap so the splat is ready to sort, then returns the (persistent) splat when
    // the frame actually changed, or null when it didn't. Name kept for render.ts.
    events.function('plysequence.setFrameAsync', async (frame: number): Promise<Splat | null> => {
        // the beside sources to this frame too, all at once
        const beside = Promise.all([...players.values()].map(player => playBeside(player, frame)));

        // if a load is already in flight, wait for it (and any frame it
        // chains on) before deciding
        // eslint-disable-next-line no-unmodified-loop-condition
        while (loading && loadingPromise) {
            await loadingPromise.catch((): void => undefined);
        }

        await beside;

        if (!source || frame < 0 || (frame >= source.frameCount && !source.showFrame)) {
            return null;
        }

        if (currentFrame === frame) {
            return null;
        }

        if (source.showFrame && splat) {
            source.showFrame(splat, frame);
            currentFrame = frame;
            return splat;
        }

        await loadFrame(frame);
        return splat;
    });
};

export { registerSequenceEvents, type FrameData, type FrameSource };
