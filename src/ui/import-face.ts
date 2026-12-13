import { Container } from '@playcanvas/pcui';

import { ImportPhotos } from './import-photos';
import { i18n } from './localization';
import { resolveDropPayload } from '../drop-handler';
import { DatasetOp, EditOp, PoseMatcher, PoseOp, describeCounts, isImageNode, type DatasetInput } from '../edit-ops';
import { Events } from '../events';
import { isHeic, withHeicAsJpeg } from '../io/heic';
import { classifyVideo } from '../rgbd/rgbd-import';
import { BridgeImage } from '../training/bridge-client';
import { posesReady } from '../training/bridge-ingest';
import { isIgnoredFile, isImageSet, listDirectory, looksLikeDataset, packDataset } from '../training/dataset';
import { ensureWrite, ingestImages, ingestImagesInPlace, ingestVideo } from '../training/video-ingest';

/**
 * The dataset import node's face, mounted in the node pane like the colour
 * panel and the train face. This is where a dataset enters or is swapped:
 * folder mode, file mode and file-list mode, by picker or by drop. The
 * train node consuming this one only trains - the pickers live here.
 */

class ImportFace extends Container {
    private events: Events;
    private op: DatasetOp | null = null;

    private sourceLabel: HTMLElement;
    private countsLine: HTMLElement;
    private rgbdRow: HTMLElement;
    private noticeLine: HTMLElement;
    private photos: ImportPhotos;

    constructor(events: Events, args = {}) {
        args = {
            ...args,
            id: 'import-face'
        };

        super(args);

        this.events = events;

        // the node pane holds elements, not instances - the binding has to
        // travel with the dom
        (this.dom as any).bindNode = (op: DatasetOp | null) => {
            this.op = op;
            this.photos.bind(op);
            this.refresh();
        };

        const section = document.createElement('div');
        section.className = 'tf-section';
        const head = document.createElement('div');
        head.className = 'tf-heading';
        head.textContent = i18n.t('training.dataset');
        section.appendChild(head);
        this.dom.appendChild(section);

        const pickRow = document.createElement('div');
        pickRow.className = 'tf-row';
        section.appendChild(pickRow);

        const button = (label: string, action: () => void) => {
            const el = document.createElement('button');
            el.className = 'tf-button';
            el.type = 'button';
            el.textContent = label;
            el.addEventListener('click', action);
            pickRow.appendChild(el);
            return el;
        };
        button(i18n.t('training.pick-folder'), () => this.pickFolder());
        button(i18n.t('training.pick-files'), () => this.pickFiles());

        this.sourceLabel = document.createElement('div');
        this.sourceLabel.className = 'tf-source';
        section.appendChild(this.sourceLabel);

        // what it holds: images, videos, pose files
        this.countsLine = document.createElement('div');
        this.countsLine.className = 'tf-source';
        this.countsLine.hidden = true;
        section.appendChild(this.countsLine);

        this.noticeLine = document.createElement('div');
        this.noticeLine.className = 'tf-notice';
        this.noticeLine.hidden = true;
        section.appendChild(this.noticeLine);

        // a video that is a packed RGB-D video after all: an RGB-D import
        // node takes this one's place
        this.rgbdRow = document.createElement('div');
        this.rgbdRow.className = 'tf-row';
        this.rgbdRow.hidden = true;
        const toRgbd = document.createElement('button');
        toRgbd.className = 'tf-button';
        toRgbd.type = 'button';
        toRgbd.textContent = i18n.t('rgbd.to-rgbd');
        toRgbd.title = i18n.t('rgbd.to-rgbd-tip');
        toRgbd.addEventListener('click', () => {
            const source = this.op?.original as any;
            if (source?.kind === 'video') {
                this.events.invoke('rgbd.replaceCapture', this.op, source.file, source.file.name ?? this.op.sourceName)?.catch?.(() => {});
            }
        });
        this.rgbdRow.appendChild(toRgbd);
        section.appendChild(this.rgbdRow);

        // the photos it holds, which of them go on, their thumbnails
        this.photos = new ImportPhotos(events);
        this.dom.appendChild(this.photos.dom);

        // drops aimed at this node stay here rather than falling through to
        // the scene importer - folders, file lists and single files alike
        this.dom.addEventListener('dragover', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
        this.dom.addEventListener('drop', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!e.dataTransfer) return;
            // resolve synchronously - the DataTransfer dies after the first await
            resolveDropPayload(e.dataTransfer).then(async (payload) => {
                if (payload.directory) {
                    await this.attachDirectory(payload.directory);
                } else if (payload.files.length > 0) {
                    await this.acceptFiles(payload.files.map(f => f.file), payload.files.map(f => f.filename));
                }
            }).catch(() => {});
        });

        // the bridge reports its stages onto whichever node it works for
        events.on('dataset.statusChanged', (op: DatasetOp) => {
            if (op === this.op) {
                this.refresh();
                this.photos.refresh();
            }
        });

        // a pose node naming a photo it could not place
        events.on('import.highlight', (op: DatasetOp, name: string) => {
            if (op === this.op) this.photos.highlight(name);
        });
    }

    private async pickFolder() {
        try {
            // readwrite so a folder of bare photos can take its COLMAP kit
            const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
            await this.attachDirectory(handle);
        } catch (e) {
            // cancelled
        }
    }

    private pickFiles() {
        const input = document.createElement('input');
        input.type = 'file';
        input.multiple = true;
        input.accept = '.zip,.ply,.jpg,.jpeg,.png,.webp,.csv,.json,.txt,.bin,.mp4,.mov,.webm,.mkv,video/*';
        input.onchange = () => {
            const files = Array.from(input.files ?? []);
            if (files.length > 0) this.acceptFiles(files).catch(() => {});
        };
        input.click();
    }

    /**
     * Folder mode: a dataset folder attaches whole (Brush reads it in
     * place), a folder of bare photos gets the COLMAP kit written beside
     * them, anything else is not a dataset.
     */
    private async attachDirectory(handle: FileSystemDirectoryHandle) {
        const entries = await listDirectory(handle);
        const names = entries.map(e => e.path);

        // HEIC photos cannot be read in place: they come in as JPEG files
        if (!looksLikeDataset(names) && names.some(isHeic)) {
            const files = await Promise.all(entries.map(e => e.handle.getFile()));
            await this.acceptFiles(files, names);
            return;
        }

        if (looksLikeDataset(names)) {
            this.setSource({ kind: 'directory', handle }, handle.name);
            return;
        }

        if (names.length > 1 && isImageSet(names)) {
            // the photos are posed right here (browser or bridge); failing
            // both the COLMAP kit lands next to them for a manual run
            if (await posesReady()) {
                const images: BridgeImage[] = await Promise.all(entries.map(async e => ({
                    name: e.path,
                    data: await e.handle.getFile() as Blob
                })));
                this.runPose({ kind: 'images', images }, 'exhaustive', handle.name);
            } else if (await ensureWrite(handle)) {
                await ingestImagesInPlace(handle, entries, this.events);
                this.markAwaiting();
            } else {
                // the browser refused to write into the dropped folder:
                // fall back to copying the photos out beside a fresh kit
                const files = await Promise.all(entries.map(e => e.handle.getFile()));
                if (await ingestImages(files, this.events)) {
                    this.markAwaiting();
                }
            }
            return;
        }

        this.notice(i18n.t('import.folder-unrecognized'));
    }

    /** File and file-list mode: route whatever was picked or dropped. */
    private async acceptFiles(heicFiles: File[], heicNames?: string[]) {
        // HEIC / HEIF photos become JPEGs first
        let allFiles = heicFiles;
        let names = heicNames;
        if ((heicNames ?? heicFiles.map(f => f.name)).some(isHeic)) {
            try {
                ({ files: allFiles, names } = await withHeicAsJpeg(heicFiles, heicNames));
            } catch (error) {
                this.notice(String(error?.message ?? error));
                return;
            }
        }
        // Thumbs.db, desktop.ini and the like ride along in dropped folders
        const allNames = names ?? allFiles.map(f => f.name);
        const keep = allNames.map(n => !isIgnoredFile(n));
        const files = allFiles.filter((_, i) => keep[i]);
        const filenames = allNames.filter((_, i) => keep[i]);
        const lower = filenames.map(f => f.toLowerCase());

        if (files.length === 1) {
            const file = files[0];
            const name = lower[0];
            if (file.type.startsWith('video/') || ['.mp4', '.mov', '.webm', '.mkv'].some(ext => name.endsWith(ext))) {
                // a packed RGB-D video is not footage to pose: it becomes
                // an RGB-D import node in this one's place
                const kind = await classifyVideo(this.events, file, file.name);
                if (!kind) return;
                if (kind.kind === 'rgbd') {
                    if (this.op) await this.events.invoke('rgbd.replaceCapture', this.op, file, file.name, kind.settings);
                    return;
                }
                if (await posesReady()) {
                    // the video is held here; its pose node extracts the
                    // frames and poses them - nothing touches disk
                    this.runPose({ kind: 'video', file }, 'sequential', file.name);
                } else if (await ingestVideo(file, this.events)) {
                    this.markAwaiting();
                }
            } else if (name.endsWith('.zip') || name.endsWith('.ply')) {
                // kept as the file it is: read when training starts
                this.setSource({ kind: 'bytes', bytes: file, name: file.name }, file.name);
            } else if (isImageSet([name])) {
                this.notice(i18n.t('import.single-image'));
            } else {
                this.notice(i18n.t('import.dataset-needs-images'));
            }
            return;
        }

        if (looksLikeDataset(filenames)) {
            // several files forming one dataset: pack them into a zip
            this.events.fire('startSpinner');
            try {
                const { zip, name } = await packDataset(files.map((f, i) => ({ filename: filenames[i], contents: f })));
                this.setSource({ kind: 'bytes', bytes: zip, name: `${name}.zip` }, name);
            } finally {
                this.events.fire('stopSpinner');
            }
            return;
        }

        if (isImageSet(lower)) {
            // bare photos are posed in place (browser or bridge); failing
            // both they are copied out with the COLMAP kit for a manual run
            if (await posesReady()) {
                this.runPose({ kind: 'images', images: files.map((f, i) => ({ name: filenames[i], data: f as Blob })) }, 'exhaustive', 'photos');
            } else if (await ingestImages(files, this.events)) {
                this.markAwaiting();
            }
            return;
        }

        this.notice(i18n.t('import.folder-unrecognized'));
    }

    /**
     * Photos or a video, held here as they are: the pose node this one
     * feeds poses them, and one is made when there is none - with a
     * resize node between when the photos are large.
     */
    private runPose(source: { kind: 'images', images: BridgeImage[] } | { kind: 'video', file: File }, matcher: PoseMatcher, label: string) {
        const op = this.op;
        if (!op) return;
        const { ops } = this.events.invoke('edit.history') as { ops: EditOp[] };
        // fed directly, or through image nodes (resize, 2d crop)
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
        const images = [...chain].filter(o => o !== op);
        const fed = ops.filter(o => o instanceof PoseOp && o.datasetOp && chain.has(o.datasetOp)) as PoseOp[];
        fed.forEach((pose) => {
            pose.matcher = matcher;
        });
        this.setSource(source, label);
        if (fed.length) return;
        if (images.length) {
            this.events.invoke('pose.addNode', images[images.length - 1], matcher);
        } else {
            this.events.invoke('pose.addNodeFor', op, matcher);
        }
    }

    private setSource(source: unknown, name: string) {
        if (!this.op) return;
        this.op.status = undefined;
        this.op.setSource(source, name);
        this.op.counts = undefined;
        // the subset it keeps applies to what came in; the nodes after it
        // start again either way
        this.events.fire('import.applySubset', this.op, true);
        this.refresh();
        this.photos.refresh();
    }

    /** The dataset is out being posed; the node waits for its return. */
    private markAwaiting() {
        if (this.op) {
            this.op.status = undefined;
            this.op.markAwaiting(i18n.t('training.awaiting-poses'));
            this.events.fire('edit.changed');
        }
        this.refresh();
    }

    private notice(text: string) {
        this.noticeLine.textContent = text;
        this.noticeLine.hidden = false;
    }

    private refresh() {
        const op = this.op;
        if (!op) return;
        this.noticeLine.hidden = true;
        this.sourceLabel.textContent = op.status ??
            (op.source || op.awaitingPoses ?
                op.sourceName :
                i18n.t('training.no-dataset'));
        this.rgbdRow.hidden = (op.original as any)?.kind !== 'video';
        const counts = describeCounts(op.counts, (kind, n) => `${i18n.t(`import.count-${kind}`)}: ${n}`);
        this.countsLine.textContent = counts;
        this.countsLine.hidden = !counts;
    }
}

export { ImportFace };
