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
}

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
        if (newSource.showFrame) {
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
        return gpuSources.get(of) ?? (of === splat ? source : null);
    });

    events.on('timeline.frame', async (frame: number) => {
        await setFrame(frame);
    });

    // drop references when the scene is cleared (scene.clear destroys the splat)
    events.on('scene.clear', () => {
        release();
        gpuSources = new WeakMap();
    });

    // "Remove Splat" destroys the sequence's splat directly: the sequence
    // goes with it, or every later frame change works on a destroyed element
    // (A deleted import node takes it out as a step of the history, which
    // undo takes back: the sequence keeps it, and waits.)
    events.on('scene.elementRemoved', (element: unknown) => {
        if (splat && element === splat && !events.invoke('edit.applying')) {
            release();
        }
    });

    // Async per-frame advance for the video renderer (render.ts). Awaits the frame
    // swap so the splat is ready to sort, then returns the (persistent) splat when
    // the frame actually changed, or null when it didn't. Name kept for render.ts.
    events.function('plysequence.setFrameAsync', async (frame: number): Promise<Splat | null> => {
        // if a load is already in flight, wait for it (and any frame it
        // chains on) before deciding
        // eslint-disable-next-line no-unmodified-loop-condition
        while (loading && loadingPromise) {
            await loadingPromise.catch((): void => undefined);
        }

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
