import { allocTensors, F32Page, putDynamicRows, putStaticRows, StaticPage } from './gsv-rows';
import { restFrameOf } from './tgh-condition';

/**
 * A worker that turns rows read from a GSV's f32 pages into the columns
 * the GPU plays (gsv-stream.ts), so a streamed model's rows convert on
 * several cores while the main thread reads the next ones and plays.
 * Built as a bundle of its own (rollup.config.mjs) from gsv-rows.ts and
 * tgh-condition.ts, the same code the main thread runs.
 */

/** One run of adjacent rows of a page, and the blocks it is made of. */
type ConvertJob = {
    id: number;
    K: number;
    isStatic: boolean;
    rows: number;
    // the page's attributes for exactly these rows
    data: StaticPage | F32Page;
    // the blocks the rows belong to, in order: rows, level, segment
    pieces: { count: number, level: number, segment: number }[];
};

type ConvertResult = {
    id: number;
    // the columns in frameColumnNames order, then velocity and time, then falloff
    columns: Float32Array[];
    velocityTime: Float32Array;
    falloff: Float32Array;
};

/** The conversion itself: also what runs on the main thread when no worker can. */
const convertRows = (job: ConvertJob): ConvertResult => {
    const { K, isStatic, rows, data, pieces } = job;
    const tensors = allocTensors(rows, K, false);
    let o = 0;
    for (const piece of pieces) {
        if (isStatic) {
            putStaticRows(tensors, o, data as StaticPage, o, piece.count, 3, K);
        } else {
            putDynamicRows(tensors, o, data as F32Page, o, piece.count, K, piece.level, piece.segment);
        }
        o += piece.count;
    }
    const frame = restFrameOf(tensors, rows, K);
    return { id: job.id, columns: [...frame.props.values()], velocityTime: frame.velocityTime, falloff: frame.falloff };
};

// in a worker: answer jobs, handing the columns back without a copy
if (typeof self !== 'undefined' && typeof (self as any).WorkerGlobalScope !== 'undefined' && self instanceof (self as any).WorkerGlobalScope) {
    self.onmessage = (message: MessageEvent<ConvertJob>) => {
        try {
            const result = convertRows(message.data);
            const transfer = [...result.columns.map(c => c.buffer), result.velocityTime.buffer, result.falloff.buffer];
            (self as any).postMessage(result, transfer);
        } catch (error) {
            (self as any).postMessage({ id: message.data.id, error: String(error?.message ?? error) });
        }
    };
}

export { convertRows, type ConvertJob, type ConvertResult };
