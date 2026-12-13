import type { EditOp } from '../edit-ops';
import type { Events } from '../events';
import type { Scene } from '../scene';
import type { Splat } from '../splat';
import { RgbdImportOp, RgbdPointsOp } from './rgbd-ops';
import { RgbdFrameSource, type RgbdOrigin } from './rgbd-source';
import { defaultRgbdSettings, rgbdSettingsFrom, type RgbdReader, type RgbdSettings } from './rgbd-types';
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
 *   rgbd.applyPoints (pointsOp, settings)    how the pixels become gaussians
 *   rgbd.sourceOf (splat) -> RgbdFrameSource | null
 */

/** a reader for where the recording is */
const openReader = async (origin: RgbdOrigin, settings: RgbdSettings): Promise<RgbdReader> => {
    switch (origin.kind) {
        case 'files':
            return await SequenceReader.open(fileSetFromFiles(origin.files));
        case 'zip':
            return await SequenceReader.open(await fileSetFromZip(origin.blob));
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

const registerRgbdEvents = (events: Events, scene: Scene) => {
    const sourceOf = (splat: Splat | null) => {
        const source = splat ? events.invoke('sequence.sourceOf', splat) : null;
        return source instanceof RgbdFrameSource ? source : null;
    };
    const history = () => (events.invoke('edit.history') as { ops: EditOp[] }).ops;
    const sourceOfOp = (op: RgbdPointsOp) => sourceOf(op.output);

    events.function('rgbd.sourceOf', sourceOf);

    /** read an import node's recording; its colour frames are its photos where they are files */
    const open = async (op: RgbdImportOp) => {
        op.status = i18n.t('rgbd.reading');
        events.fire('dataset.statusChanged', op);
        try {
            op.reader?.destroy();
            op.reader = await openReader(op.origin, op.packing);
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
        const source = new RgbdFrameSource(scene, op, name);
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
        const source = new RgbdFrameSource(scene, op, splat.name);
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

};

export { isRgbdSequence, isRgbdZip, openReader, registerRgbdEvents };
