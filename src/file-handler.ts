import { Mat4, path, Quat, Vec3 } from 'playcanvas';

import { AUDIO_EXTENSIONS, isAudioFile } from './audio/audio-nodes';
import { readGsvAudio, writeGsvAudio } from './audio/gsv-audio';
import { SceneAudio } from './audio/scene-audio';
import { CreateDropHandler } from './drop-handler';
import { ElementType } from './element';
import { Events } from './events';
import { BrowserFileSystem, MappedReadFileSystem } from './io';
import { heicToJpeg, isHeic } from './io/heic';
import { readVox } from './io/read/vox';
import { isPackedMetadata } from './rgbd/packed-video';
import { classifyVideo, isRgbdSequence, isRgbdZip } from './rgbd/rgbd-import';
import type { RgbdOrigin } from './rgbd/rgbd-source';
import type { RgbdSettings } from './rgbd/rgbd-types';
import { Scene } from './scene';
import { Splat } from './splat';
import { bakeDebugColor, SerializeSettings, serializeSog, serializeSpz, serializeViewer, SogSettings, SpzSettings, ViewerExportSettings, WebGPUUnavailableError, writeSplatFile } from './splat-serialize';
import { readGsv, writeGsv } from './tgh/gsv';
import { TghFrameSource } from './tgh/tgh-frame-source';
import { TghModel } from './tgh/tgh-model';
import { BridgeImage } from './training/bridge-client';
import { posesReady } from './training/bridge-ingest';
import { countFiles, isIgnoredFile, isImageSet, listDirectory, looksLikeDataset, packDataset } from './training/dataset';
import { extractVideoFrames, ingestImages, ingestImagesInPlace, ingestVideo } from './training/video-ingest';
import { i18n } from './ui/localization';

// ts compiler and vscode find this type, but eslint does not
type FilePickerAcceptType = unknown;

type ExportType = 'ply' | 'splat' | 'sog' | 'spz' | 'viewer';

type FileType = 'ply' | 'compressedPly' | 'splat' | 'sog' | 'spz' | 'htmlViewer' | 'packageViewer';

interface SceneExportOptions {
    filename: string;
    splatIdx: 'all' | number;
    serializeSettings: SerializeSettings;

    // ply
    compressedPly?: boolean;

    // sog
    sogIterations?: number;

    // spz
    spzVersion?: 3 | 4;

    // viewer
    viewerExportSettings?: ViewerExportSettings;
}

const filePickerTypes: { [key: string]: FilePickerAcceptType } = {
    'ply': {
        description: 'Gaussian Splat PLY File',
        accept: {
            'application/ply': ['.ply']
        }
    },
    'compressedPly': {
        description: 'Compressed Gaussian Splat PLY File',
        accept: {
            'application/ply': ['.ply']
        }
    },
    'sog': {
        description: 'SOG Scene',
        accept: {
            'application/x-gaussian-splat': ['.json', '.sog'],
            'image/webp': ['.webp']
        }
    },
    'lcc': {
        description: 'LCC Scene',
        accept: {
            'application/x-lcc': ['.lcc', '.lcc2', '.bin']
        }
    },
    'splat': {
        description: 'Splat File',
        accept: {
            'application/x-gaussian-splat': ['.splat']
        }
    },
    'ksplat': {
        description: 'KSplat File',
        accept: {
            'application/x-gaussian-splat': ['.ksplat']
        }
    },
    'spz': {
        description: 'SPZ File (Niantic)',
        accept: {
            'application/x-gaussian-splat': ['.spz']
        }
    },
    'npz': {
        description: 'TGH Checkpoint (Volumetric Video)',
        accept: {
            'application/x-numpy': ['.npz']
        }
    },
    'gsv': {
        description: 'Gaussian Splat Video',
        accept: {
            'application/x-gaussian-splat-video': ['.gsv']
        }
    },
    'audio': {
        description: 'Audio',
        accept: {
            'audio/*': AUDIO_EXTENSIONS
        }
    },
    'pointCloud': {
        description: 'Point Cloud',
        accept: {
            'application/octet-stream': ['.las', '.laz', '.pcd', '.xyz', '.pts']
        }
    },
    'vox': {
        description: 'MagicaVoxel Model',
        accept: {
            'application/octet-stream': ['.vox']
        }
    },
    'dataset': {
        description: 'Capture Dataset (zip / video / images)',
        accept: {
            'application/zip': ['.zip'],
            'video/*': ['.mp4', '.mov', '.webm', '.mkv'],
            'image/*': ['.jpg', '.jpeg', '.png', '.heic', '.heif'],
            'text/csv': ['.csv']
        }
    },
    'indexTxt': {
        description: 'Colmap Poses (Images.txt)',
        accept: {
            'text/plain': ['.txt']
        }
    },
    'htmlViewer': {
        description: 'Viewer HTML',
        accept: {
            'text/html': ['.html']
        }
    },
    'packageViewer': {
        description: 'Viewer ZIP',
        accept: {
            'application/zip': ['.zip']
        }
    }
};

const allImportTypes = {
    description: 'Supported Files',
    accept: {
        'application/ply': ['.ply'],
        'application/x-gaussian-splat': ['.json', '.sog', '.splat', '.ksplat', '.spz'],
        'image/webp': ['.webp'],
        'application/x-lcc': ['.lcc', '.lcc2', '.bin'],
        'application/x-numpy': ['.npz'],
        'application/x-gaussian-splat-video': ['.gsv'],
        'application/octet-stream': ['.las', '.laz', '.pcd', '.xyz', '.pts', '.vox'],
        'application/zip': ['.zip'],
        'video/mp4': ['.mp4', '.mov', '.webm', '.mkv'],
        'image/jpeg': ['.jpg', '.jpeg', '.png'],
        'image/heic': ['.heic', '.heif'],
        'text/csv': ['.csv'],
        'text/plain': ['.txt'],
        'audio/*': AUDIO_EXTENSIONS
    }
};

// determine if all files share a common filename prefix followed by
// a frame number, e.g. "frame0001.ply", "frame0002.ply", etc.
const isPlySequence = (filenames: string[]) => {
    if (filenames.length < 2) {
        return false;
    }

    // eslint-disable-next-line regexp/no-super-linear-backtracking
    const regex = /(.*?)(\d+)(?:\.compressed)?\.ply$/;
    const baseMatch = filenames[0].match(regex);
    if (!baseMatch) {
        return false;
    }

    for (let i = 1; i < filenames.length; i++) {
        const thisMatch = filenames[i].match(regex);
        if (!thisMatch || thisMatch[1] !== baseMatch[1]) {
            return false;
        }
    }

    return true;
};

// SOG has a meta.json file; streamed SOG has a lod-meta.json file.
const isSog = (filenames: string[]) => {
    const count = (extension: string) => filenames.reduce((sum, f) => sum + (f.endsWith(extension) ? 1 : 0), 0);
    return count('lod-meta.json') === 1 || count('meta.json') === 1;
};

// The LCC file contains meta.lcc, index.bin, data.bin and shcoef.bin (optional).
// LCC2 comprises a meta.lcc2 file and .sog/.spz chunk files.
const isLcc = (filenames: string[]) => {
    const count = (extension: string) => filenames.reduce((sum, f) => sum + (f.endsWith(extension) ? 1 : 0), 0);
    return count('.lcc') === 1 || count('.lcc2') === 1;
};

type ImportFile = {
    filename: string;
    url?: string;
    contents?: File;
    handle?: FileSystemFileHandle;
};

const vec = new Vec3();

// load inria camera poses from json file
const loadCameraPoses = async (file: ImportFile, events: Events) => {
    const response = new Response(file.contents);
    const json = await response.json();

    if (json.length > 0) {
        // sort entries by trailing number if it exists
        const sorter = (a: any, b: any) => {
            const avalue = a.id ?? a.img_name?.match(/\d*$/)?.[0];
            const bvalue = b.id ?? b.img_name?.match(/\d*$/)?.[0];
            return (avalue && bvalue) ? parseInt(avalue, 10) - parseInt(bvalue, 10) : 0;
        };

        json.sort(sorter).forEach((pose: any, i: number) => {
            if (pose.hasOwnProperty('position') && pose.hasOwnProperty('rotation')) {
                const p = new Vec3(pose.position);
                const z = new Vec3(pose.rotation[0][2], pose.rotation[1][2], pose.rotation[2][2]);

                // Use fixed offset along Z-axis direction instead of variable dot product
                vec.copy(z).mulScalar(10).add(p);

                // compute max FOV from intrinsics (vertical or horizontal, whichever is larger)
                let fov = 60;
                if (pose.fx && pose.fy && pose.width && pose.height) {
                    const fovX = 2 * Math.atan(pose.width / (2 * pose.fx)) * (180 / Math.PI);
                    const fovY = 2 * Math.atan(pose.height / (2 * pose.fy)) * (180 / Math.PI);
                    fov = Math.max(fovX, fovY);
                }

                events.fire('camera.addPose', {
                    name: pose.img_name ?? `${file.filename}_${i}`,
                    frame: i,
                    position: new Vec3(-p.x, -p.y, p.z),
                    target: new Vec3(-vec.x, -vec.y, vec.z),
                    fov
                });
            }
        });
    }
};

const removeExtension = (filename: string) => {
    return filename.substring(0, filename.length - path.getExtension(filename).length);
};

// https://colmap.github.io/format.html#images-txt
const loadImagesTxt = async (file: ImportFile, events: Events) => {
    const response = new Response(file.contents);
    const text = await response.text();

    // split into lines, remove comments and empty lines
    const poses = text.split('\n')
    .map(line => line.trim())
    .filter(line => !line.startsWith('#'))      // remove comments
    .filter((_, i) => i % 2 === 0)              // remove every second line
    .map((line, i) => {
        const parts = line.split(' ');
        if (parts.length < 10) {
            return null;
        }
        // the name is the rest of the line: it may contain spaces
        const name = parts.slice(9).join(' ');
        const order = parseInt(removeExtension(name).match(/\d+$/)?.[0], 10);
        return {
            w: parseFloat(parts[1]),
            x: parseFloat(parts[2]),
            y: parseFloat(parts[3]),
            z: parseFloat(parts[4]),
            tx: parseFloat(parts[5]),
            ty: parseFloat(parts[6]),
            tz: parseFloat(parts[7]),
            name: name ?? `${file.filename}_${i}`,
            order: isFinite(order) ? order : i
        };
    })
    .filter(entry => !!entry)
    .sort((a, b) => (a.order < b.order ? -1 : 1));

    const q = new Quat();
    const t = new Vec3();

    poses.forEach((pose, i) => {
        const { w, x, y, z, tx, ty, tz } = pose;

        q.set(x, y, z, w).normalize().invert();
        t.set(-tx, -ty, -tz);
        q.transformVector(t, t);

        q.transformVector(Vec3.BACK, vec);
        vec.mulScalar(10).add(t);

        events.fire('camera.addPose', {
            name: pose.name,
            frame: i,
            position: new Vec3(-t.x, -t.y, t.z),
            target: new Vec3(-vec.x, -vec.y, vec.z)
        });
    });
};

/**
 * Put a freshly set sequence on its first frame. Moving the playhead goes
 * through 'timeline.setFrame', so the timeline's own frame agrees with what
 * is shown; when the playhead already is at 0 that changes nothing and
 * fires nothing, so the frame is announced directly to load it.
 */
const showFirstFrame = (events: Events) => {
    if (events.invoke('timeline.frame') === 0) {
        events.fire('timeline.frame', 0);
    } else {
        events.fire('timeline.setFrame', 0);
    }
};

// initialize file handler events
const initFileHandler = (scene: Scene, events: Events, dropTarget: HTMLElement) => {

    const showLoadError = async (message: string, filename: string) => {
        await events.invoke('showPopup', {
            type: 'error',
            header: i18n.t('popup.error-loading'),
            message: `${message} while loading '${filename}'`
        });
    };

    // A GSV's audio tracks (GSV_audio): audio outputs of the GSV's import
    // node, owned by its object. A point source or a sound field follows
    // the model, whose space is the file's; a plain track plays as it is.
    const importGsvAudio = async (blob: Blob, splat: Splat | null) => {
        const { tracks, skipped } = await readGsvAudio(blob);
        if (!tracks.length && !skipped.length) return;
        for (const { name, settings, segments } of tracks) {
            const track = await events.invoke('audio.addTrack', name, segments, settings, splat) as SceneAudio;
            if (splat && track?.spatial) events.fire('audio.setFollow', track, splat);
        }
        if (skipped.length) {
            await events.invoke('showPopup', {
                type: 'info',
                header: i18n.t('audio.group'),
                message: i18n.t('audio.gsv-skipped', { tracks: skipped.join(', ') })
            });
        }
    };

    // import a TGH volumetric video checkpoint: the model is held in memory
    // and evaluated per frame by a TghFrameSource, so the whole sequence
    // plays from this one file. Played on the GPU, it is an object (and an
    // import node) beside what the scene has already, like a PLY.
    const importTghModel = async (file: ImportFile) => {
        events.fire('startSpinner');
        try {
            const format = file.filename.toLowerCase().endsWith('.gsv') ? 'gsv' : 'npz';
            // a GSV larger than the memory budget plays streamed by time
            // window (gsv-stream-events.ts); smaller ones load whole below
            const streamed = format === 'gsv' ? await events.invoke('stream.import', file) as { splat: Splat | null, blob: Blob | null } | null : null;
            if (streamed) {
                if (streamed.blob) await importGsvAudio(streamed.blob, streamed.splat);
                return;
            }
            const blob: Blob = file.contents ?? await (await fetch(file.url)).blob();
            const model = format === 'gsv' ?
                await readGsv(blob) :
                await TghModel.fromNpz(blob);

            let frames = model.meta.frames;
            if (!frames) {
                // the checkpoint stores no timeline: ask
                events.fire('stopSpinner');
                const result = await events.invoke('showPopup', {
                    type: 'okcancel',
                    header: i18n.t('popup.tgh-frames-header'),
                    message: i18n.t('popup.tgh-frames-message'),
                    input: { value: '300' }
                });
                events.fire('startSpinner');
                if (result.action !== 'ok') {
                    return;
                }
                frames = Math.max(1, Math.floor(parseFloat(result.inputValue))) || 300;
            }

            const name = file.filename.replace(/\.(npz|gsv)$/i, '');
            const source = new TghFrameSource(model, frames, scene, name);
            // kept for the project, which stores the model as this file
            source.origin = { blob, format };
            const splat = await events.invoke('sequence.add', source) as Splat | null;
            if (model.meta.fps) {
                events.fire('timeline.setFrameRate', model.meta.fps);
            }
            if (format === 'gsv') {
                await importGsvAudio(blob, splat);
            }
        } catch (error) {
            await showLoadError(error.message ?? error, file.filename);
        } finally {
            events.fire('stopSpinner');
        }
    };

    // a TGH model playing as the sequence can be written out whole, as a
    // Gaussian Splat Video - lossless, so it loads back as the same model
    // the selected object's model, or else the first in the scene, with
    // the object it plays in
    const playingTgh = () => {
        const sourceOf = (s: Splat | null) => {
            const source = events.invoke('sequence.sourceOf', s);
            return source instanceof TghFrameSource ? source : null;
        };
        const selected = events.invoke('selection') as Splat | null;
        const splat = sourceOf(selected) ? selected : ((events.invoke('scene.allSplats') ?? []) as Splat[]).find(sourceOf) ?? null;
        return splat ? { source: sourceOf(splat), splat } : null;
    };

    events.function('tgh.canExportGsv', () => !!playingTgh());

    // encoding: 'webp' for the compact file, 'f32' for the lossless one;
    // mortonOrder: false keeps the model's row order (webp), for comparing;
    // staticSet: false keeps the gaussians that stand still dynamic
    events.function('tgh.exportGsv', async (encoding: 'f32' | 'webp' = 'webp', mortonOrder = true, staticSet = true) => {
        const playing = playingTgh();
        if (!playing) return;
        const { source } = playing;

        // the compact encoding clusters the SH palette on the GPU
        const device = (scene.graphicsDevice as any).wgpu as GPUDevice | undefined;
        if (encoding === 'webp' && !device) {
            await events.invoke('showPopup', {
                type: 'error',
                header: i18n.t('popup.error'),
                message: i18n.t('popup.webgpu-unavailable')
            });
            return;
        }

        // A debug view on the model is its colour from that node on, so it
        // is what is written: the false colours, with the grades on them, in
        // the place of the model's. All but one of the channels are of the
        // gaussian and hold for the whole sequence. The fade is of one
        // moment - a file that plays cannot hold it - so it is refused
        // rather than written as the frame that happens to be shown.
        // (Rows have to be the model's: a model conditioned per frame on the
        // CPU has other rows, and no motion channels to show.)
        const splat = playing.splat;
        const debug = splat && splat.splatData.numSplats === source.model.numSplats ? splat.debugShown : null;
        if (debug?.channel === 'falloff') {
            await events.invoke('showPopup', {
                type: 'error',
                header: i18n.t('popup.error'),
                message: i18n.t('debug.no-fade-in-4d')
            });
            return;
        }

        const filename = `${source.name}.gsv`;
        let writable: FileSystemWritableFileStream | null = null;
        if (window.showSaveFilePicker) {
            try {
                const handle = await window.showSaveFilePicker({
                    id: 'VoluLabFileExport',
                    types: [filePickerTypes.gsv],
                    suggestedName: filename
                });
                writable = await handle.createWritable();
            } catch (error) {
                if (error.name !== 'AbortError') console.error(error);
                return;
            }
        }

        events.fire('startSpinner');
        try {
            // the audio outputs of the model's import node and of the audio
            // files' own import nodes, as GSV_audio tracks (another model's
            // tracks stay with it); positions go from scene space into the
            // file's, which is the model's own
            const tracks = ((events.invoke('audio.list') ?? []) as SceneAudio[]).filter(t => !t.owner || t.owner === splat);
            const toFile = splat ? new Mat4().copy(splat.entity.getWorldTransform()).invert() : null;
            const audio = tracks.length ? await writeGsvAudio(tracks, { followed: splat, toFile }) : null;
            const blob = await writeGsv(source.model, {
                frames: source.frameCount,
                fps: events.invoke('timeline.frameRate') ?? source.model.meta.fps,
                zUp: source.model.meta.zUp
            }, { encoding, device, mortonOrder, staticSet, audio, colour: debug ? bakeDebugColor(splat) : undefined });
            if (writable) {
                await writable.write(blob);
                await writable.close();
            } else {
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = filename;
                a.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
            }
        } catch (error) {
            await events.invoke('showPopup', {
                type: 'error',
                header: i18n.t('popup.error'),
                message: `${error.message ?? error} while writing '${filename}'`
            });
        } finally {
            events.fire('stopSpinner');
        }
    });

    // An RGB-D recording: an import node of its own beside the scene,
    // played frame by frame or fused (rgbd/rgbd-import.ts)
    const importRgbd = async (origin: RgbdOrigin, settings?: Partial<RgbdSettings>) => {
        events.fire('startSpinner');
        try {
            return await events.invoke('rgbd.import', origin, origin.name, settings) as Splat | null;
        } catch (error) {
            await showLoadError(error.message ?? error, origin.name);
            return null;
        } finally {
            events.fire('stopSpinner');
        }
    };

    // Camera footage: frames go straight to pose estimation (browser or
    // bridge); failing both they land on disk with the COLMAP kit and an
    // import node waits. Also where an RGB-D import node is switched to
    // being footage.
    const importCaptureVideo = async (contents: Blob, filename: string) => {
        if (await posesReady()) {
            // the import node holds the video; its pose node extracts the
            // frames when its job gets its turn, so several videos do not
            // all sit in memory at once
            const file = contents instanceof File ? contents : new File([contents], filename);
            const op = events.invoke('dataset.addNode', { kind: 'video', file }, filename, countFiles([filename]));
            events.invoke('pose.addNode', op, 'sequential');
            return op;
        }
        const wrote = await ingestVideo(contents instanceof File ? contents : new File([contents], filename), events);
        if (wrote) {
            const op = events.invoke('dataset.addNode', null, i18n.t('training.awaiting-poses'), countFiles([filename]));
            op?.markAwaiting(i18n.t('training.awaiting-poses'));
            return op;
        }
        return null;
    };

    events.function('import.videoAsCapture', importCaptureVideo);

    // import splat model(s) - handles single files, SOG, and LCC formats
    const importSplatModel = async (files: ImportFile[], animationFrame: boolean) => {
        try {
            const filenames = files.map(f => f.filename.toLowerCase());

            // Determine the main file based on format
            let mainIndex: number;
            if (filenames.some(f => f === 'meta.json' || f === 'lod-meta.json')) {
                mainIndex = filenames.findIndex(f => f === 'meta.json' || f === 'lod-meta.json');
            } else if (filenames.some(f => f.endsWith('.lcc') || f.endsWith('.lcc2'))) {
                mainIndex = filenames.findIndex(f => f.endsWith('.lcc') || f.endsWith('.lcc2'));
            } else {
                mainIndex = 0;  // Single file case
            }

            const mainFile = files[mainIndex];
            const baseUrl = mainFile.url ? new URL('.', new URL(mainFile.url, window.location.href)).href : undefined;

            // Create file system with all local files, falling back to URL loading
            const fileSystem = new MappedReadFileSystem(baseUrl);
            files.forEach((f) => {
                if (f.contents) fileSystem.addFile(f.filename, f.contents);
            });

            // Multi-file container formats must load by their relative name so the
            // library resolves sibling files against the file system's baseUrl
            // (path-joining a full URL corrupts the 'http://' prefix)
            const lowerMainFilename = mainFile.filename.toLowerCase();
            const isContainer = lowerMainFilename === 'meta.json' || lowerMainFilename === 'lod-meta.json' || lowerMainFilename.endsWith('.lcc') || lowerMainFilename.endsWith('.lcc2');

            // For URL-only single file, use full URL as filename
            const filename = (files.length === 1 && !mainFile.contents && mainFile.url && !isContainer) ?
                mainFile.url :
                mainFile.filename;

            const model = await scene.assetLoader.load(filename, fileSystem, animationFrame);
            if (!model) {
                // user cancelled the load
                return null;
            }
            await scene.add(model);
            return model;
        } catch (error) {
            const displayName = files[0]?.filename ?? 'unknown';
            await showLoadError(error.message ?? error, displayName);
        }
    };

    // figure out what the set of files are (ply sequence, document, sog set, ply) and then import them
    const importFiles = async (files: ImportFile[], animationFrame = false, videosChecked = false): Promise<Splat[]> => {
        // Thumbs.db, desktop.ini and the like ride along in dropped folders
        files = files.filter(f => !isIgnoredFile(f.filename));

        // HEIC / HEIF photos become JPEGs first, so they are photos like any other
        if (files.some(f => isHeic(f.filename))) {
            events.fire('startSpinner');
            try {
                files = await Promise.all(files.map(async (f) => {
                    if (!isHeic(f.filename)) return f;
                    const data = f.contents ?? (f.url ? await (await fetch(f.url)).blob() : null);
                    if (!data) return f;
                    const contents = await heicToJpeg(data, f.filename);
                    return { filename: contents.name, contents };
                }));
            } catch (error) {
                await showLoadError(error.message ?? error, files.find(f => isHeic(f.filename))?.filename ?? 'heic');
                return [];
            } finally {
                events.fire('stopSpinner');
            }
        }

        const filenames = files.map(f => f.filename.toLowerCase());

        const result: Splat[] = [];

        // Videos are camera footage for the capture path, or packed RGB-D
        // videos: told by a Record3D or Depthkit metadata file dropped
        // with them, by their own metadata or by their first frames, and
        // where none of that settles it the user is asked
        // (rgbd/rgbd-import.ts). An RGB-D video, and the metadata file
        // that went with it, are taken out; the rest is imported as usual.
        const isVideo = (name: string) => ['.mp4', '.mov', '.webm', '.mkv'].some(ext => name.endsWith(ext));
        const videos = files.filter((_, i) => isVideo(filenames[i]));
        if (videos.length && !videosChecked && !isRgbdSequence(filenames)) {
            const metas: ImportFile[] = [];
            for (const f of files) {
                if (/\.(?:json|txt)$/i.test(f.filename) && f.contents && f.contents.size < 4e6 && isPackedMetadata(await f.contents.text())) {
                    metas.push(f);
                }
            }
            const meta = metas[0]?.contents ? { name: metas[0].filename, data: metas[0].contents as Blob } : undefined;
            const metaText = meta ? await meta.data.text() : undefined;
            const taken = new Set<ImportFile>();
            for (const v of videos) {
                const file = v.contents ?? await (await fetch(v.url)).blob();
                events.fire('startSpinner');
                let kind;
                try {
                    kind = await classifyVideo(events, file, v.filename, metaText);
                } finally {
                    events.fire('stopSpinner');
                }
                if (kind?.kind === 'video') continue;
                // cancelled: not imported at all
                taken.add(v);
                if (!kind) continue;
                metas.forEach(m => taken.add(m));
                const splat = await importRgbd({ kind: 'video', name: v.filename, file, ...(meta ? { meta } : {}) }, kind.settings);
                if (splat) result.push(splat);
            }
            const rest = files.filter(f => !taken.has(f));
            if (!rest.length) return result;
            return [...result, ...await importFiles(rest, animationFrame, true)];
        }

        if (isRgbdSequence(filenames)) {
            // an RGB-D image sequence: colour and depth frames and the camera
            const all = await Promise.all(files.map(async f => ({ name: f.filename, data: (f.contents ?? await (await fetch(f.url)).blob()) as Blob })));
            const splat = await importRgbd({ kind: 'files', name: i18n.t('rgbd.sequence-name'), files: all });
            if (splat) result.push(splat);
        } else if (isPlySequence(filenames)) {
            // handle ply sequence
            events.fire('sequence.setPlyFrames', files.map(f => f.contents));
            showFirstFrame(events);
        } else if (isSog(filenames) || isLcc(filenames)) {
            const model = await importSplatModel(files, animationFrame);
            if (model) result.push(model);
        } else if (looksLikeDataset(filenames)) {
            // a capture dataset - posed cameras plus images - becomes a
            // pending train node, packed as one zip for the trainer
            events.fire('startSpinner');
            try {
                const { zip, name } = await packDataset(files);
                events.invoke('dataset.addNode', { kind: 'bytes', bytes: zip, name: `${name}.zip` }, name);
            } finally {
                events.fire('stopSpinner');
            }
        } else {
            // check for unrecognized file types
            const known = [
                '.vlp', '.ssproj', '.ply', '.splat', '.sog', '.webp', 'images.txt', '.json', '.ksplat', '.spz', '.npz', '.gsv',
                '.zip', '.csv', '.mp4', '.mov', '.webm', '.mkv', '.jpg', '.jpeg', '.png',
                '.las', '.laz', '.pcd', '.xyz', '.pts', '.vox', ...AUDIO_EXTENSIONS
            ];
            for (let i = 0; i < filenames.length; i++) {
                const filename = filenames[i].toLowerCase();
                if (known.every(ext => !filename.endsWith(ext))) {
                    await showLoadError('Unrecognized file type', filename);
                    return;
                }
            }

            // a set of bare photos is a dataset waiting for poses: an import
            // node holds them and a pose node poses them right here, in the
            // browser or by the bridge; failing both they are copied out
            // with the COLMAP kit and the import node waits
            const imageFiles = files.filter((f, i) => /\.(?:jpg|jpeg|png)$/.test(filenames[i]));
            if (imageFiles.length > 1 && imageFiles.length === files.length) {
                if (await posesReady()) {
                    // named by path: same-named photos in subfolders stay apart
                    const images: BridgeImage[] = imageFiles.map(f => ({ name: f.filename, data: f.contents as Blob }));
                    const op = events.invoke('dataset.addNode', { kind: 'images', images }, 'photos', countFiles(imageFiles.map(f => f.filename)));
                    // large photos get a resize node in front of the pose node
                    await events.invoke('pose.addNodeFor', op, 'exhaustive');
                    return result;
                }
                const wrote = await ingestImages(imageFiles.map(f => f.contents), events);
                if (wrote) {
                    const op = events.invoke('dataset.addNode', null, i18n.t('training.awaiting-poses'), countFiles(imageFiles.map(f => f.filename)));
                    op?.markAwaiting(i18n.t('training.awaiting-poses'));
                }
                return result;
            }

            // one photo alone cannot be posed - say so instead of silence
            if (imageFiles.length === 1 && files.length === 1) {
                await events.invoke('showPopup', {
                    type: 'info',
                    header: i18n.t('training.dataset'),
                    message: i18n.t('import.single-image')
                });
                return result;
            }

            // handle multiple files as independent imports
            for (let i = 0; i < files.length; i++) {
                const filename = filenames[i].toLowerCase();

                if (filename.endsWith('.vlp') || filename.endsWith('.ssproj')) {
                    // load a project: .vlp, or a legacy .ssproj
                    await events.invoke('doc.load', files[i].contents ?? (await fetch(files[i].url)).arrayBuffer(), files[i].handle);
                } else if (['.ply', '.splat', '.sog', '.ksplat', '.spz', '.las', '.laz', '.pcd', '.xyz', '.pts'].some(ext => filename.endsWith(ext))) {
                    // gaussian splats, and point clouds arriving as tiny gaussians
                    const model = await importSplatModel([files[i]], animationFrame);
                    if (model) result.push(model);
                } else if (filename.endsWith('images.txt')) {
                    // load colmap frames
                    await loadImagesTxt(files[i], events);
                } else if (filename.endsWith('transforms.json') || filename.endsWith('.csv')) {
                    // a pose file without its images cannot train
                    await events.invoke('showPopup', {
                        type: 'info',
                        header: i18n.t('training.dataset'),
                        message: i18n.t('import.dataset-needs-images')
                    });
                } else if (filename.endsWith('.json')) {
                    // load inria camera poses
                    await loadCameraPoses(files[i], events);
                } else if (filename.endsWith('.npz') || filename.endsWith('.gsv')) {
                    // load a TGH volumetric video checkpoint, or one written
                    // out as a Gaussian Splat Video
                    await importTghModel(files[i]);
                } else if (filename.endsWith('.zip')) {
                    // a zip is a dataset for training - Brush sniffs the
                    // contents. Kept as the blob it is: read when training starts
                    const contents = files[i].contents ?? await (await fetch(files[i].url)).blob();
                    if (await isRgbdZip(contents)) {
                        // unless it holds an RGB-D sequence
                        const splat = await importRgbd({ kind: 'zip', name: files[i].filename, blob: contents });
                        if (splat) result.push(splat);
                        continue;
                    }
                    events.invoke('dataset.addNode', { kind: 'bytes', bytes: contents, name: files[i].filename }, files[i].filename);
                } else if (['.mp4', '.mov', '.webm', '.mkv'].some(ext => filename.endsWith(ext))) {
                    // camera footage (an RGB-D video was taken out above)
                    const contents = files[i].contents ?? new File([await (await fetch(files[i].url)).blob()], files[i].filename);
                    await importCaptureVideo(contents, files[i].filename);
                } else if (isAudioFile(filename)) {
                    // an audio file: an import node with an audio output, played with the timeline
                    const contents = files[i].contents ?? await (await fetch(files[i].url)).blob();
                    events.fire('startSpinner');
                    try {
                        const op = await events.invoke('audio.import', contents, files[i].filename);
                        if (!op) await showLoadError(i18n.t('audio.cannot-decode'), files[i].filename);
                    } finally {
                        events.fire('stopSpinner');
                    }
                } else if (filename.endsWith('.vox')) {
                    // a voxel model onto the voxel element
                    const contents = files[i].contents ?? await (await fetch(files[i].url)).blob();
                    const bytes = new Uint8Array(await contents.arrayBuffer());
                    try {
                        const grid = readVox(bytes);
                        if (grid.cells.length > 50000) {
                            await events.invoke('showPopup', {
                                type: 'info',
                                header: files[i].filename,
                                message: i18n.t('import.vox-large-warning')
                            });
                        }
                        events.invoke('vox.import', grid, files[i].filename);
                    } catch (error) {
                        await showLoadError(error.message ?? error, files[i].filename);
                    }
                }
            }
        }

        return result;
    };

    events.function('import', (files: ImportFile[], animationFrame = false) => {
        return importFiles(files, animationFrame);
    });

    // create a file selector element as fallback when showOpenFilePicker isn't available
    let fileSelector: HTMLInputElement;
    if (!window.showOpenFilePicker) {
        fileSelector = document.createElement('input');
        fileSelector.setAttribute('id', 'file-selector');
        fileSelector.setAttribute('type', 'file');
        fileSelector.setAttribute('accept', `.ply,.splat,meta.json,.json,.webp,.vlp,.ssproj,.sog,.lcc,.lcc2,.bin,.txt,.ksplat,.spz,.npz,.gsv,.zip,.csv,.mp4,.mov,.webm,.mkv,.jpg,.jpeg,.png,.heic,.heif,.las,.laz,.pcd,.xyz,.pts,.vox,${AUDIO_EXTENSIONS.join(',')}`);
        fileSelector.setAttribute('multiple', 'true');

        fileSelector.onchange = () => {
            const files = [];
            for (let i = 0; i < fileSelector.files.length; i++) {
                const file = fileSelector.files[i];
                files.push({
                    filename: file.name,
                    contents: file
                });
            }
            importFiles(files);
            fileSelector.value = '';
        };
        document.body.append(fileSelector);
    }

    // create the file drag & drop handler
    CreateDropHandler(dropTarget, (entries, shift) => {
        importFiles(entries.map((e) => {
            return {
                filename: e.filename,
                contents: e.file,
                handle: e.handle
            };
        }));
    });

    // get the list of visible splats containing gaussians
    const getSplats = () => {
        return (scene.getElementsByType(ElementType.splat) as Splat[])
        .filter(splat => splat.visible)
        .filter(splat => splat.numSplats > 0);
    };

    events.function('scene.allSplats', () => {
        return (scene.getElementsByType(ElementType.splat) as Splat[]);
    });

    events.function('scene.splats', () => {
        return getSplats();
    });

    events.function('scene.empty', () => {
        return getSplats().length === 0;
    });

    events.function('scene.import', async () => {
        if (fileSelector) {
            fileSelector.click();
        } else {
            try {
                const handles = await window.showOpenFilePicker({
                    id: 'VoluLabFileImport',
                    multiple: true,
                    excludeAcceptAllOption: false,
                    types: [
                        allImportTypes,
                        filePickerTypes.ply,
                        filePickerTypes.compressedPly,
                        filePickerTypes.splat,
                        filePickerTypes.sog,
                        filePickerTypes.lcc,
                        filePickerTypes.ksplat,
                        filePickerTypes.spz,
                        filePickerTypes.npz,
                        filePickerTypes.gsv,
                        filePickerTypes.pointCloud,
                        filePickerTypes.vox,
                        filePickerTypes.audio,
                        filePickerTypes.dataset,
                        filePickerTypes.indexTxt
                    ]
                });

                const files = [];
                for (let i = 0; i < handles.length; i++) {
                    files.push({
                        filename: handles[i].name,
                        contents: await handles[i].getFile()
                    });
                }

                importFiles(files);

            } catch (error) {
                if (error.name !== 'AbortError') {
                    console.error(error);
                }
            }
        }
    });

    // import a whole folder: a dataset folder attaches to a train node
    // directly (the trainer reads it in place - nothing is copied), a folder
    // of bare photos gets the COLMAP kit written beside them, anything else
    // routes through the regular importer
    events.function('scene.importFolder', async () => {
        try {
            const handle = await window.showDirectoryPicker({
                id: 'VoluLabFolderImport',
                mode: 'readwrite'
            });

            const entries = await listDirectory(handle);
            const names = entries.map(e => e.path);

            if (looksLikeDataset(names)) {
                events.invoke('dataset.addNode', { kind: 'directory', handle }, handle.name);
                return;
            }

            // HEIC photos cannot be read in place: they go the file route,
            // where they become JPEGs
            if (!names.some(isHeic) && names.length > 1 && isImageSet(names)) {
                if (await posesReady()) {
                    const images: BridgeImage[] = await Promise.all(entries.map(async e => ({
                        name: e.path,
                        data: await e.handle.getFile() as Blob
                    })));
                    const op = events.invoke('dataset.addNode', { kind: 'images', images }, handle.name, countFiles(names));
                    // large photos get a resize node in front of the pose node
                    await events.invoke('pose.addNodeFor', op, 'exhaustive');
                    return;
                }
                const wrote = await ingestImagesInPlace(handle, entries, events);
                if (wrote) {
                    const op = events.invoke('dataset.addNode', null, i18n.t('training.awaiting-poses'), countFiles(names));
                    op?.markAwaiting(i18n.t('training.awaiting-poses'));
                }
                return;
            }

            const files: ImportFile[] = await Promise.all(entries.map(async e => ({
                filename: e.path,
                contents: await e.handle.getFile()
            })));
            if (files.length > 0) {
                await importFiles(files);
            }
        } catch (error) {
            if (error.name !== 'AbortError') {
                console.error(error);
            }
        }
    });

    // open a folder
    events.function('scene.openAnimation', async () => {
        try {
            const handle = await window.showDirectoryPicker({
                id: 'VoluLabFileOpenAnimation',
                mode: 'readwrite'
            });

            if (handle) {
                const files = [];
                for await (const value of handle.values()) {
                    if (value.kind === 'file') {
                        const file = await value.getFile();
                        if (file.name.toLowerCase().endsWith('.ply')) {
                            files.push(file);
                        }
                    }
                }
                events.fire('sequence.setPlyFrames', files);
                showFirstFrame(events);
            }
        } catch (error) {
            if (error.name !== 'AbortError') {
                console.error(error);
            }
        }
    });

    events.function('scene.export', async (exportType: ExportType) => {
        const splats = getSplats();
        // a streamed model holds one span of its gaussians, not all of them
        if (events.invoke('stream.blocksWhole', splats)) return;

        const hasFilePicker = !!window.showSaveFilePicker;

        // show viewer export options
        const options = await events.invoke('show.exportPopup', exportType, splats.map(s => s.name), !hasFilePicker) as SceneExportOptions;

        // return if user cancelled
        if (!options) {
            return;
        }

        const fileType: FileType =
            (exportType === 'viewer') ? (options.viewerExportSettings!.type === 'zip' ? 'packageViewer' : 'htmlViewer') :
                (exportType === 'ply') ? (options.compressedPly ? 'compressedPly' : 'ply') :
                    (exportType === 'sog') ? 'sog' :
                        (exportType === 'spz') ? 'spz' : 'splat';

        if (hasFilePicker) {
            try {
                const fileHandle = await window.showSaveFilePicker({
                    id: 'VoluLabFileExport',
                    types: [filePickerTypes[fileType]],
                    suggestedName: options.filename
                });
                await events.invoke('scene.write', fileType, options, await fileHandle.createWritable());
            } catch (error) {
                if (error.name !== 'AbortError') {
                    console.error(error);
                }
            }
        } else {
            await events.invoke('scene.write', fileType, options);
        }
    });

    events.function('scene.write', async (fileType: FileType, options: SceneExportOptions, stream?: FileSystemWritableFileStream) => {
        // SOG, SPZ and viewer exports have their own progress UI, other formats use spinner
        const useSpinner = fileType !== 'sog' && fileType !== 'spz' && fileType !== 'htmlViewer' && fileType !== 'packageViewer';

        if (useSpinner) {
            events.fire('startSpinner');
        }

        try {
            // setTimeout so spinner/progress has a chance to activate
            await new Promise<void>((resolve) => {
                setTimeout(resolve);
            });

            const { filename, splatIdx, serializeSettings, viewerExportSettings } = options;

            // Create FileSystem for output
            const fs = new BrowserFileSystem(filename, stream);

            const splats = splatIdx === 'all' ? getSplats() : [getSplats()[splatIdx]];

            switch (fileType) {
                case 'ply':
                    await writeSplatFile(splats, serializeSettings, 'ply', 'output.ply', {}, fs);
                    break;
                case 'compressedPly':
                    serializeSettings.minOpacity = 1 / 255;
                    serializeSettings.removeInvalid = true;
                    await writeSplatFile(splats, serializeSettings, 'compressed-ply', 'output.compressed.ply', {}, fs);
                    break;
                case 'splat':
                    await writeSplatFile(splats, serializeSettings, 'splat', 'output.splat', {}, fs);
                    break;
                case 'sog': {
                    const sogSettings: SogSettings = {
                        ...serializeSettings,
                        minOpacity: 1 / 255,
                        removeInvalid: true,
                        iterations: options.sogIterations ?? 10,
                        events
                    };
                    await serializeSog(splats, sogSettings, fs);
                    break;
                }
                case 'spz': {
                    const spzSettings: SpzSettings = {
                        ...serializeSettings,
                        minOpacity: 1 / 255,
                        removeInvalid: true,
                        version: options.spzVersion ?? 4,
                        events
                    };
                    await serializeSpz(splats, spzSettings, fs);
                    break;
                }
                case 'htmlViewer':
                case 'packageViewer':
                    await serializeViewer(splats, serializeSettings, { ...viewerExportSettings!, events }, fs);
                    break;
            }

        } catch (error) {
            if (error instanceof WebGPUUnavailableError) {
                await events.invoke('showPopup', {
                    type: 'error',
                    header: i18n.t('popup.error'),
                    message: i18n.t('popup.webgpu-unavailable')
                });
            } else {
                const message = error instanceof Error ? error.message : String(error);
                await events.invoke('showPopup', {
                    type: 'error',
                    header: i18n.t('popup.error'),
                    message: `${message} while saving file`
                });
            }
        } finally {
            if (useSpinner) {
                events.fire('stopSpinner');
            }
        }
    });
};

export { initFileHandler, ExportType, SceneExportOptions };
