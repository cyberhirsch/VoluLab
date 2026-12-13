import type { ZipReadFileSystem } from '@playcanvas/splat-transform';

import { entryBlob, type ProjectFile } from './doc-datasets';
import { DatasetOp, PoseOp, type EditOp } from './edit-ops';
import type { Events } from './events';
import { RgbdImportOp, RgbdPointsOp } from './rgbd/rgbd-ops';
import type { RgbdOrigin } from './rgbd/rgbd-source';
import { rgbdSettingsFrom } from './rgbd/rgbd-types';
import type { Splat } from './splat';

/**
 * How a project keeps the RGB-D nodes.
 *
 * An import node's recording goes into the project as it came: the files
 * of a sequence (`rgbd_<i>/<k>`), or the one zip, video or Record3D file
 * (`rgbd_<i>.bin`, a packed video's metadata file beside it), and the
 * packing it is read with. It is read again on load.
 *
 * A points node keeps its settings, what feeds each of its inputs - an
 * RGB-D import node by its place in `rgbdImports`, a capture import node
 * by its place among the import nodes stored, a pose node by its place
 * among those - and its object, stored with the other objects as the
 * frame it showed; on load it plays from the timeline's frame again.
 */

type Place = (op: EditOp | undefined) => { at?: number, pos?: number[] };
type Later = (stored: any, add: () => EditOp | null) => void;

const storeRgbd = (ops: EditOp[], cursor: number, splats: Splat[], placeOf: Place) => {
    const applied = ops.slice(0, cursor);
    const imports = applied.filter(o => o instanceof RgbdImportOp) as RgbdImportOp[];
    const points = applied.filter(o => o instanceof RgbdPointsOp) as RgbdPointsOp[];
    // the capture import and pose nodes, as doc-datasets.ts lists them
    const datasets = applied.filter(o => o instanceof DatasetOp && o.name === 'dataset');
    const poses = applied.filter(o => o instanceof PoseOp);
    const files: ProjectFile[] = [];
    const flags = (op: EditOp) => (op.bypassed ? { bypassed: true } : {});

    const storedImports = imports.map((op, i) => {
        const o = op.origin;
        let origin: object;
        if (o.kind === 'files') {
            origin = {
                kind: 'files',
                name: o.name,
                names: o.files.map((f, k) => {
                    files.push({ name: `rgbd_${i}/${k}`, data: f.data });
                    return f.name;
                })
            };
        } else {
            const blob = o.kind === 'video' ? o.file : o.blob;
            files.push({ name: `rgbd_${i}.bin`, data: blob });
            const meta = o.kind === 'video' && o.meta ? o.meta : null;
            if (meta) files.push({ name: `rgbd_${i}.meta`, data: meta.data });
            origin = { kind: o.kind, name: o.name, ...(meta ? { meta: meta.name } : {}) };
        }
        return { name: op.sourceName, origin, packing: { ...op.packing }, ...flags(op), ...placeOf(op) };
    });

    const refOf = (source: object | undefined) => {
        if (source instanceof RgbdImportOp && imports.includes(source)) return { rgbd: imports.indexOf(source) };
        if (source instanceof PoseOp && poses.includes(source)) return { pose: poses.indexOf(source) };
        if (source instanceof DatasetOp && datasets.includes(source)) return { dataset: datasets.indexOf(source) };
        return null;
    };
    const storedPoints = points.map(op => ({
        settings: { ...op.settings },
        inputs: {
            rgb: refOf(op.rgbOp),
            depth: refOf(op.depthOp),
            cameras: refOf(op.camerasOp),
            confidence: refOf(op.confidenceOp)
        },
        ...(op.output && splats.includes(op.output) ? { splat: splats.indexOf(op.output) } : {}),
        ...flags(op),
        ...placeOf(op)
    }));

    return {
        document: storedImports.length || storedPoints.length ? { rgbdImports: storedImports, rgbdPoints: storedPoints } : {},
        files
    };
};

/**
 * Put the RGB-D nodes back: the import nodes read again, the points nodes
 * at their places in the history. The returned step wires the points
 * nodes once everything is in and sets them playing.
 */
const restoreRgbd = async (document: any, file: Blob, zipFs: ZipReadFileSystem, loaded: Splat[], later: Later, events: Events) => {
    const storedImports: any[] = Array.isArray(document.rgbdImports) ? document.rgbdImports : [];
    const storedPoints: any[] = Array.isArray(document.rgbdPoints) ? document.rgbdPoints : [];
    if (!storedImports.length && !storedPoints.length) return () => {};

    const imports: (RgbdImportOp | null)[] = [];
    for (let i = 0; i < storedImports.length; i++) {
        const stored = storedImports[i];
        const o = stored?.origin;
        let origin: RgbdOrigin | null = null;
        try {
            if (o?.kind === 'files') {
                const files = [];
                for (let k = 0; k < o.names.length; k++) {
                    files.push({ name: o.names[k], data: await entryBlob(file, zipFs, `rgbd_${i}/${k}`) });
                }
                origin = { kind: 'files', name: o.name, files };
            } else if (o?.kind === 'zip' || o?.kind === 'r3d') {
                origin = { kind: o.kind, name: o.name, blob: await entryBlob(file, zipFs, `rgbd_${i}.bin`) };
            } else if (o?.kind === 'video') {
                const meta = o.meta ? { name: o.meta, data: await entryBlob(file, zipFs, `rgbd_${i}.meta`) } : undefined;
                origin = { kind: 'video', name: o.name, file: new File([await entryBlob(file, zipFs, `rgbd_${i}.bin`)], o.name), ...(meta ? { meta } : {}) };
            }
        } catch (error) {
            console.warn(`project: RGB-D import node ${i} lost its files: ${error?.message ?? error}`);
        }
        if (!origin) {
            imports.push(null);
            continue;
        }
        const op = events.invoke('rgbd.restoreImport', origin, stored?.name ?? origin.name, stored?.packing) as RgbdImportOp;
        op.bypassed = !!stored?.bypassed;
        try {
            await events.invoke('rgbd.open', op);
        } catch (error) {
            console.warn(`project: RGB-D import node ${i} cannot be read: ${error?.message ?? error}`);
        }
        imports.push(op);
        later(stored, () => {
            events.fire('edit.add', op);
            return op;
        });
    }

    const points: { op: RgbdPointsOp, stored: any }[] = [];
    storedPoints.forEach((stored) => {
        const splat = typeof stored?.splat === 'number' ? loaded[stored.splat] : null;
        if (!splat) return;
        const op = new RgbdPointsOp(splat.scene, rgbdSettingsFrom(stored?.settings ?? {}));
        op.output = splat;
        op.bypassed = !!stored?.bypassed;
        points.push({ op, stored });
        later(stored, () => {
            events.fire('edit.add', op);
            return op;
        });
    });

    return () => {
        const { ops } = events.invoke('edit.history') as { ops: EditOp[] };
        const datasets = ops.filter(o => o instanceof DatasetOp && o.name === 'dataset');
        const poses = ops.filter(o => o instanceof PoseOp);
        const sourceOf = (ref: any): object | null => {
            if (typeof ref?.rgbd === 'number') return imports[ref.rgbd] ?? null;
            if (typeof ref?.pose === 'number') return poses[ref.pose] ?? null;
            if (typeof ref?.dataset === 'number') return datasets[ref.dataset] ?? null;
            return null;
        };
        points.forEach(({ op, stored }) => {
            ['rgb', 'depth', 'cameras', 'confidence'].forEach((port) => {
                const source = sourceOf(stored?.inputs?.[port]);
                if (source) op.connect(port, source);
            });
            const played = events.invoke('rgbd.adoptPoints', op, op.output) as Promise<void>;
            played?.catch?.((e: unknown) => console.error(e));
        });
    };
};

export { restoreRgbd, storeRgbd };
