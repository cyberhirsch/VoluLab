import { ElementType } from '../element';
import { Events } from '../events';
import { Scene } from '../scene';
import type { Splat } from '../splat';
import { readGsv } from './gsv';
import { blobRangeSource, GsvStream, RangeSource, urlRangeSource } from './gsv-stream';
import { defaultBudgetMB, GsvStreamSource, MB } from './gsv-stream-source';
import { TghFrameSource } from './tgh-frame-source';
import { i18n } from '../ui/localization';

/**
 * Opening a GSV streamed, the budget it streams within, and what happens
 * when an edit needs the whole model (gsv-stream-source.ts, stream-gate.ts).
 *
 * A GSV is streamed when the whole of it, played, would take more memory
 * than the budget; below that it loads whole, exactly as before.
 */
const registerStreamEvents = (events: Events, scene: Scene) => {
    // the budget for one resident span, MB (a preference: 'stream.budget')
    let budgetMB = defaultBudgetMB();

    events.function('stream.budget', () => budgetMB);
    events.on('stream.setBudget', (value: number) => {
        if (!(value > 0)) return;
        budgetMB = value;
        events.fire('stream.budget', budgetMB);
    });

    const sourceOf = (splat: Splat | null) => {
        const source = splat ? events.invoke('sequence.sourceOf', splat) : null;
        return source instanceof GsvStreamSource ? source : null;
    };

    const streamedSplats = () => (scene.getElementsByType(ElementType.splat) as Splat[]).filter(s => !!sourceOf(s));

    events.function('stream.sourceOf', (splat: Splat) => sourceOf(splat));

    // the playhead is past what is resident: playback holds (timeline.ts)
    events.function('stream.buffering', () => streamedSplats().some(s => sourceOf(s).isBuffering && s.visible));

    /**
     * A .gsv to import: streamed when it is larger than the budget, and
     * then added to the scene here, resolving to its object and the file;
     * null when it is small enough to load whole (the caller does).
     */
    events.function('stream.import', async (file: { filename: string, url?: string, contents?: File }) => {
        let source: RangeSource | null = null;
        const blob = file.contents ?? null;
        if (blob) {
            source = blobRangeSource(blob);
        } else if (file.url) {
            source = await urlRangeSource(file.url);
        }
        if (!source) return null;

        const stream = await GsvStream.open(source);
        const budget = budgetMB * MB;
        if (stream.totalRows * stream.bytesPerRow <= budget) {
            return null;
        }
        const fits = stream.plan(Math.floor(budget / stream.bytesPerRow));

        const meta = stream.meta;
        const fps = meta.time?.fps ?? null;
        const frames = meta.time?.frames ?? (meta.time?.duration && fps ? Math.round(meta.time.duration * fps) : 300);
        const name = file.filename.replace(/\.gsv$/i, '');
        const streamed = new GsvStreamSource(stream, frames, scene, events, name, { blob: blob ?? undefined, url: file.url });

        events.fire('progressStart', i18n.t('stream.loading', { name }), false);
        let splat: Splat | null = null;
        try {
            splat = await events.invoke('sequence.add', streamed) as Splat | null;
        } finally {
            events.fire('progressEnd');
        }
        if (fps) {
            events.fire('timeline.setFrameRate', fps);
        }
        const gb = (n: number) => (n / 1024 ** 3).toFixed(1);
        console.log(`GSV streamed: ${stream.totalRows} rows, window ${stream.W}, span ${stream.spanRows} rows (${gb(stream.spanRows * stream.bytesPerRow)} GB of ${gb(budget)} GB)`);
        if (!fits) {
            await events.invoke('showPopup', {
                type: 'info',
                header: i18n.t('stream.header'),
                message: i18n.t('stream.over-budget', { need: gb(stream.spanRows * stream.bytesPerRow), budget: gb(budget) })
            });
        }
        return { splat, blob };
    });

    /**
     * Load a streamed model whole, in the place of the stream: the same
     * object, now holding every gaussian, so the edits that need rows work.
     */
    events.function('stream.loadWhole', async (splat: Splat) => {
        const streamed = sourceOf(splat);
        if (!streamed) return false;
        events.fire('startSpinner');
        try {
            const blob = streamed.blob ?? await (await fetch(streamed.url)).blob();
            const model = await readGsv(blob);
            const source = new TghFrameSource(model, streamed.frameCount, scene, streamed.name);
            source.origin = { blob, format: 'gsv' };
            const data = await source.getFrame(0);
            streamed.destroy();
            await splat.replaceData(data.asset, source.gpuMotion);
            events.invoke('sequence.replaceSource', splat, source);
            source.showFrame(splat, events.invoke('timeline.frame') ?? 0);
            events.fire('stream.state', null);
            return true;
        } catch (error) {
            await events.invoke('showPopup', {
                type: 'error',
                header: i18n.t('popup.error'),
                message: `${error.message ?? error}`
            });
            return false;
        } finally {
            events.fire('stopSpinner');
        }
    });

    // what loading a streamed model whole would take, and the offer to
    let asking = false;
    const offerWhole = async (splat: Splat, message: string) => {
        const streamed = sourceOf(splat);
        if (!streamed || asking) return;
        asking = true;
        try {
            const gb = ((streamed.stream.totalRows * streamed.stream.bytesPerRow * 2) / 1024 ** 3).toFixed(1);
            const result = await events.invoke('showPopup', {
                type: 'okcancel',
                header: i18n.t('stream.header'),
                message: `${i18n.t(message)} ${i18n.t('stream.load-whole', { need: gb })}`
            });
            if (result?.action === 'ok') {
                await events.invoke('stream.loadWhole', splat);
            }
        } finally {
            asking = false;
        }
    };

    // an edit on a streamed object's rows (stream-gate.ts)
    events.on('stream.refused', (splat: Splat) => {
        offerWhole(splat, 'stream.refused');
    });

    /**
     * Whether an export or a project save has to stop for a streamed
     * object: it would write the resident span only. Says so and offers
     * the model whole; true when the caller has to stop.
     */
    events.function('stream.blocksWhole', (splats?: Splat[]) => {
        const streamed = (splats ?? streamedSplats()).find(s => !!sourceOf(s));
        if (!streamed) return false;
        offerWhole(streamed, 'stream.no-export');
        return true;
    });

    events.on('stream.error', (_source: GsvStreamSource, error: any) => {
        events.invoke('showPopup', {
            type: 'error',
            header: i18n.t('stream.header'),
            message: `${error?.message ?? error}`
        });
    });
};

export { registerStreamEvents };
