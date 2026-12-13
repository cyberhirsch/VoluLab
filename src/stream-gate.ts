import {
    AddSplatOp,
    AnimTrackEditOp,
    DebugViewOp,
    EditOp,
    EntityTransformOp,
    MultiOp,
    RemoveImportOp,
    SetShBandsOp,
    SplatRenameOp,
    TimeOp,
    TransformNodeOp
} from './edit-ops';
import { AlignOp, GroundPlaneOp, MotionBlurOp, MotionScaleOp } from './motion-nodes';
import { Splat } from './splat';

/**
 * Which edits a streamed model takes (gsv-stream-source.ts).
 *
 * A streamed object holds one span of its model, and its rows are that
 * span's: they are swapped as the playhead moves. An op that keeps rows -
 * a selection, a deletion, a look, a measure, an export of the data - would
 * be worked out on one span and applied to the next, which holds other
 * gaussians in those rows. Rather than keep each kind of node's results by
 * a stable row id and re-apply them on every swap, such ops are refused on
 * a streamed object, and the editor offers to load the model whole.
 *
 * What is let through acts on the object, not on its rows: its transform
 * (but not align or ground plane, which fit to the data), the time nodes,
 * the motion scale and blur, the SH bands, the debug views (worked out
 * again for each span), keyframes, renaming, and adding or removing the
 * object itself.
 */
const objectLevel = (op: EditOp) => {
    if (op instanceof AlignOp || op instanceof GroundPlaneOp) return false;
    return op instanceof EntityTransformOp ||
        op instanceof TransformNodeOp ||
        op instanceof TimeOp ||
        op instanceof MotionScaleOp ||
        op instanceof MotionBlurOp ||
        op instanceof SetShBandsOp ||
        op instanceof DebugViewOp ||
        op instanceof AnimTrackEditOp ||
        op instanceof SplatRenameOp ||
        op instanceof AddSplatOp ||
        op instanceof RemoveImportOp;
};

// the streamed objects among an op's own fields, arrays and one level of
// plain objects included
const streamedIn = (op: object): Splat | null => {
    const seen = new Set<unknown>();
    const look = (value: unknown, depth: number): Splat | null => {
        if (!value || typeof value !== 'object' || seen.has(value)) return null;
        seen.add(value);
        if (value instanceof Splat) return value.stream ? value : null;
        if (depth > 1) return null;
        const values = Array.isArray(value) ? value : (Object.getPrototypeOf(value) === Object.prototype || depth === 0 ? Object.values(value) : []);
        for (const v of values) {
            const found = look(v, depth + 1);
            if (found) return found;
        }
        return null;
    };
    return look(op, 0);
};

/** The streamed object an op would act on the rows of, or null when it may go ahead. */
const refusedOnStream = (op: EditOp): Splat | null => {
    if (op instanceof MultiOp) {
        for (const child of op.ops) {
            const found = refusedOnStream(child);
            if (found) return found;
        }
        return null;
    }
    if (objectLevel(op)) return null;
    return streamedIn(op);
};

export { refusedOnStream };
