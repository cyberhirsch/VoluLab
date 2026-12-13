import { DatasetOp, isImageNode, PoseOp, type DatasetInput, type EditOp } from '../edit-ops';
import type { Events } from '../events';
import type { Scene } from '../scene';
import type { Splat } from '../splat';
import { applyHints, hintsFromMetadata, PackedVideoReader, sniffPackedVideo } from './packed-video';
import { RgbdImportOp, RgbdPointsOp } from './rgbd-ops';
import { RgbdFrameSource, type RgbdOrigin } from './rgbd-source';
import { defaultRgbdSettings, PACKED_LAYOUTS, rgbdSettingsFrom, type PackedLayout, type RgbdReader, type RgbdSettings } from './rgbd-types';
import { fileSetFromFiles, fileSetFromZip, rgbdLayoutOf, SequenceReader } from './sequence-reader';
import { i18n } from '../ui/localization';

/**
 * RGB-D imports: an import node that reads the recording and hands on its
 * streams, and a points node that turns them into an object (rgbd-ops.ts).
 *
 *   rgbd.import (origin, name, packing?, points?) -> Splat | null
 *       both nodes, wired; the object beside what the scene has
 *   rgbd.open (importOp) -> Promise          read its recording
 *   rgbd.addPoints (importOp?) -> RgbdPointsOp
 *       a points node, wired to an import node's outputs when given one
 *   rgbd.rebuild (pointsOp) -> Promise       its wires or settings changed
 *   rgbd.applyPacking (importOp, settings)   how a packed video is read
 *   rgbd.applyPoints (pointsOp, settings)    how the pixels become gaussians
 *   rgbd.sourceOf (splat) -> RgbdFrameSource | null
 *   rgbd.toCapture (importOp) / rgbd.replaceCapture (datasetOp, file, ...)
 *       read a video the other way: camera footage, or RGB-D
 */

/** a reader for where the recording is; `settings` matter for a packed video only */
const openReader = async (origin: RgbdOrigin, settings: RgbdSettings): Promise<RgbdReader> => {
    switch (origin.kind) {
        case 'files':
            return await SequenceReader.open(fileSetFromFiles(origin.files));
        case 'zip':
            return await SequenceReader.open(await fileSetFromZip(origin.blob));
        case 'video':
            return await PackedVideoReader.open(origin.file, settings, origin.meta ? await origin.meta.data.text() : undefined);
        default:
            throw new Error(`cannot read '${origin.name}'`);
    }
};

/** is this set of paths an RGB-D image sequence */
const isRgbdSequence = (names: string[]) => rgbdLayoutOf(names) !== null;

/** is this zip an RGB-D image sequence (sniffed by its entries) */
const isRgbdZip = async (zip: Blob) => {
    try {
        const files = await fileSetFromZip(zip);
        files.close?.();
        return isRgbdSequence(files.names);
    } catch {
        return false;
    }
};

/** a video's name says it is packed RGB-D */
const looksPackedVideo = (name: string) => /rgbd|depthkit|record3d|r3d|combined|packed/i.test(name);

/**
 * Is a video camera footage (for the capture path: frames, poses) or a
 * packed RGB-D video, and packed how? Settled by the video's metadata or
 * its first frames; where they leave it open the user is asked, with the
 * likely packing chosen. Null: the user cancelled.
 */
const classifyVideo = async (events: Events, file: Blob, name: string, metadata?: string): Promise<{ kind: 'video' } | { kind: 'rgbd', settings: Partial<RgbdSettings> } | null> => {
    // a Record3D or Depthkit metadata file dropped with it settles it
    const hints = metadata ? hintsFromMetadata(metadata) : null;
    if (hints) return { kind: 'rgbd', settings: {} };
    let sniffed;
    try {
        sniffed = await sniffPackedVideo(file);
    } catch {
        // what the browser cannot decode goes the capture path, which says so
        return { kind: 'video' };
    }
    // a name that says RGB-D is worth a question, not a guess
    if (sniffed.verdict === 'video' && looksPackedVideo(name)) sniffed = { ...sniffed, verdict: 'unsure' };
    if (sniffed.verdict === 'video') return { kind: 'video' };
    if (sniffed.verdict === 'rgbd') return { kind: 'rgbd', settings: { layout: sniffed.layout, encoding: sniffed.encoding } };
    events.fire('stopSpinner');
    try {
        const result = await events.invoke('showPopup', {
            type: 'okcancel',
            header: i18n.t('rgbd.ask-header'),
            message: `${name}: ${i18n.t('rgbd.ask-message')}`,
            icon: false,
            select: {
                value: sniffed.layout,
                options: [
                    ...PACKED_LAYOUTS.map(layout => ({ v: layout, t: `${i18n.t('rgbd.ask-rgbd')} (${i18n.t(`rgbd.layout-${layout}`)})` })),
                    { v: 'video', t: i18n.t('rgbd.ask-video') }
                ]
            }
        });
        if (result?.action !== 'ok') return null;
        if (result.value === 'video') return { kind: 'video' };
        return { kind: 'rgbd', settings: { layout: result.value as PackedLayout, encoding: sniffed.encoding } };
    } finally {
        events.fire('startSpinner');
    }
};

const registerRgbdEvents = (events: Events, scene: Scene) => {
    const sourceOf = (splat: Splat | null) => {
        const source = splat ? events.invoke('sequence.sourceOf', splat) : null;
        return source instanceof RgbdFrameSource ? source : null;
    };
    const history = () => (events.invoke('edit.history') as { ops: EditOp[] }).ops;
    const sourceOfOp = (op: RgbdPointsOp) => sourceOf(op.output);

    events.function('rgbd.sourceOf', sourceOf);

    /**
     * A points node's source, telling its panel and its node in the graph
     * when a frame fails, comes back, or has nothing in it - a frame that
     * did not come in used to leave only a console line.
     */
    const sourceFor = (op: RgbdPointsOp, name: string) => {
        const source = new RgbdFrameSource(scene, op, name);
        source.onChange = () => {
            const status = source.error ? `${i18n.t('rgbd.frame-failed')}: ${source.error.slice(0, 80)}` : undefined;
            if (status !== op.status) {
                op.status = status;
                events.fire('dataset.statusChanged', op);
            }
            events.fire('rgbd.changed', op);
        };
        return source;
    };

    // what the first frames of a video say about it, for checking the detection
    events.function('rgbd.sniff', (file: Blob) => sniffPackedVideo(file));

    /** read an import node's recording; its colour frames are its photos where they are files */
    const open = async (op: RgbdImportOp) => {
        op.status = i18n.t('rgbd.reading');
        events.fire('dataset.statusChanged', op);
        try {
            op.reader?.destroy();
            op.reader = await openReader(op.origin, op.packing);
            if (op.reader instanceof PackedVideoReader) op.reader.setSettings(op.packing);
            if (op.reader instanceof SequenceReader) {
                const images = await op.reader.colorImages();
                op.source = { kind: 'images', images };
                op.original = op.source;
            }
            op.status = undefined;
        } catch (error) {
            op.status = `${i18n.t('rgbd.cannot-read')} - ${String(error?.message ?? error).slice(0, 120)}`;
            throw error;
        } finally {
            events.fire('dataset.statusChanged', op);
            events.fire('edit.changed');
        }
    };
    events.function('rgbd.open', open);

    /** the points nodes an import node feeds */
    const fedBy = (op: RgbdImportOp) => history().filter(o => o instanceof RgbdPointsOp &&
        [o.rgbOp, o.depthOp, o.camerasOp, o.confidenceOp].includes(op)) as RgbdPointsOp[];

    /** make a points node's object again: its wires or its settings changed */
    const rebuild = async (op: RgbdPointsOp) => {
        const source = sourceOfOp(op);
        if (!source) return;
        source.refresh();
        events.fire('rgbd.changed', op);
        await events.invoke('sequence.reload', op.output);
        events.fire('rgbd.changed', op);
    };
    events.function('rgbd.rebuild', rebuild);

    // played without the editor's columns (rgbd-source.ts): the frame it
    // stopped on is read again with them, for the nodes and exports
    events.on('timeline.playing', (playing: boolean) => {
        if (playing) return;
        history().forEach((op) => {
            if (op instanceof RgbdPointsOp && op.output && sourceOfOp(op)?.columnsStale) {
                events.invoke('sequence.reload', op.output)?.catch?.((e: unknown) => console.error(e));
            }
        });
    });

    /**
     * A points node, with an object of its own playing beside the scene;
     * wired to every output of `from` when given.
     */
    const addPoints = async (from?: RgbdImportOp, settings?: Partial<RgbdSettings>) => {
        const op = new RgbdPointsOp(scene, rgbdSettingsFrom(settings ?? {}, defaultRgbdSettings()));
        if (from) {
            op.connect('rgb', from);
            op.connect('depth', from);
            op.connect('cameras', from);
            if (from.info?.hasConfidence) op.connect('confidence', from);
        }
        const name = from?.sourceName ?? i18n.t('rgbd.points');
        const source = sourceFor(op, name);
        if (from?.info && op.settings.mode === 'frames' && from.info.fps > 0) {
            events.fire('timeline.setFrameRate', from.info.fps);
        }
        const splat = await events.invoke('sequence.add', source) as Splat | null;
        if (!splat) return null;
        splat.name = name;
        op.output = splat;
        events.fire('edit.add', op);
        return op;
    };
    events.function('rgbd.addPoints', addPoints);

    events.function('rgbd.import', async (origin: RgbdOrigin, name: string, given?: Partial<RgbdSettings>, points?: Partial<RgbdSettings>) => {
        const op = new RgbdImportOp(origin, rgbdSettingsFrom(given ?? {}, defaultRgbdSettings()));
        await open(op);
        if (op.reader instanceof PackedVideoReader && op.reader.hints.source) {
            // what the video's metadata says goes over what was guessed
            op.packing = applyHints(op.packing, op.reader.hints);
            op.reader.setSettings(op.packing);
        }
        op.sourceName = name;
        op.output.name = name;
        events.fire('edit.add', op);
        const pointsOp = await addPoints(op, points);
        return pointsOp?.output ?? null;
    });

    // a project's import node: read again, waiting for its wires
    events.function('rgbd.restoreImport', (origin: RgbdOrigin, name: string, packing: Partial<RgbdSettings>) => {
        const op = new RgbdImportOp(origin, rgbdSettingsFrom(packing ?? {}, defaultRgbdSettings()));
        op.sourceName = name;
        op.output.name = name;
        return op;
    });

    // and its points node, with the object it made, stored as the frame it showed
    events.function('rgbd.adoptPoints', (op: RgbdPointsOp, splat: Splat) => {
        op.output = splat;
        const source = sourceFor(op, splat.name);
        return events.invoke('sequence.adopt', splat, source);
    });

    // wires into a points node
    events.on('graph.connect', (op: EditOp, port: string, source: object) => {
        if (op instanceof RgbdPointsOp && op.connect(port, source)) {
            rebuild(op).catch(e => console.error(e));
            events.fire('edit.changed');
        }
    });
    events.on('graph.disconnect', (op: EditOp, port: string) => {
        if (op instanceof RgbdPointsOp) {
            op.disconnect(port);
            rebuild(op).catch(e => console.error(e));
            events.fire('edit.changed');
        }
    });

    events.function('rgbd.applyPacking', async (op: RgbdImportOp, given: Partial<RgbdSettings>) => {
        const before = op.packing;
        op.packing = rgbdSettingsFrom({ ...before, ...given }, before);
        if (op.reader instanceof PackedVideoReader) op.reader.setSettings(op.packing);
        events.fire('dataset.statusChanged', op);
        events.fire('edit.changed');
        for (const points of fedBy(op)) await rebuild(points);
    });

    events.function('rgbd.applyPoints', async (op: RgbdPointsOp, given: Partial<RgbdSettings>) => {
        const before = op.settings;
        op.settings = rgbdSettingsFrom({ ...before, ...given }, before);
        const fps = op.depthOp?.info?.fps;
        if (op.settings.mode === 'frames' && before.mode !== 'frames' && fps > 0) {
            events.fire('timeline.setFrameRate', fps);
        }
        events.fire('edit.changed');
        await rebuild(op);
    });

    /** an import node and the capture chain it fed, for removing them as one step */
    const chainOf = (op: DatasetOp) => {
        const ops = history();
        const chain = new Set<DatasetInput>([op]);
        for (let grew = true; grew;) {
            grew = false;
            ops.forEach((o) => {
                if (isImageNode(o) && o.datasetOp && chain.has(o.datasetOp) && !chain.has(o)) {
                    chain.add(o);
                    grew = true;
                }
            });
        }
        const poses = ops.filter(o => o instanceof PoseOp && o.datasetOp && chain.has(o.datasetOp)) as PoseOp[];
        return { chain: [...chain].filter(o => o !== op) as EditOp[], poses };
    };

    /**
     * A capture import node's video is an RGB-D video after all: the RGB-D
     * nodes take its place, and it goes with the resize, crop and pose
     * nodes it fed (a pose job under way is stopped), as one step undo
     * takes back.
     */
    events.function('rgbd.replaceCapture', async (op: DatasetOp, file: Blob, name: string, given?: Partial<RgbdSettings>) => {
        let settings = given;
        if (!settings) {
            // asked for by hand: packed the way its frames look
            const sniffed = await sniffPackedVideo(file).catch((): null => null);
            settings = sniffed?.score ? { layout: sniffed.layout, encoding: sniffed.encoding } : {};
        }
        events.fire('startSpinner');
        let splat: Splat | null = null;
        try {
            splat = await events.invoke('rgbd.import', { kind: 'video', name, file }, name, settings) as Splat | null;
        } catch (error) {
            await events.invoke('showPopup', { type: 'error', header: i18n.t('popup.error-loading'), message: `${error?.message ?? error} while loading '${name}'` });
        } finally {
            events.fire('stopSpinner');
        }
        if (!splat) return null;
        const { chain, poses } = chainOf(op);
        poses.forEach(p => events.fire('pose.cancel', p));
        events.fire('edit.removeImports', [op], [...chain, ...poses]);
        return splat;
    });

    /**
     * An RGB-D import node's video is camera footage after all: a capture
     * import node (and its pose node) takes its place; the points nodes it
     * fed go with it, objects and all, as one step.
     */
    events.function('rgbd.toCapture', async (op: RgbdImportOp) => {
        if (op.origin.kind !== 'video') return null;
        const { file, name } = op.origin;
        const capture = await events.invoke('import.videoAsCapture', file, name);
        if (!capture) return null;
        const points = fedBy(op).filter(p => [p.depthOp, p.rgbOp].includes(op));
        const { chain, poses } = chainOf(op);
        events.fire('edit.removeImports', [op, ...points.map(p => p.output).filter(Boolean)], [...chain, ...poses]);
        return capture;
    });
};

export { classifyVideo, isRgbdSequence, isRgbdZip, looksPackedVideo, openReader, registerRgbdEvents };
