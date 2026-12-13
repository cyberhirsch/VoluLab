import { EditOp, MultiOp } from './edit-ops';
import { packKeys } from './keyframes';
import { LOOK_NODES } from './look/nodes';
import { SizeOp } from './look/size';
import { Splat } from './splat';

/**
 * Which cleanup and look nodes (src/look/) a project stores as nodes.
 *
 * A kind marked `stored` is kept with its settings and made again on open
 * (look/register.ts, look.restoreNode): the nodes that change a 4D model's
 * motion and nothing of its data - a 4D model is stored as the file it came
 * from, so the node is all there is of them - and fog, which is no data at
 * all.
 *
 * The others are kept as what they did:
 *  - flicker removal deletes, and is stored with the select and delete
 *    nodes (doc-nodes.ts).
 *  - opacity, colour match and exposure over time put gaussians on grade
 *    palette slots, kept the way a scoped colour node's are: baked into a
 *    PLY's colours, beside a 4D model's file as its grades. What they did
 *    comes back, the node does not - applied again, it would grade twice.
 *  - a still / moving split's other part is an object of the project, as a
 *    split node's is, stored as one.
 *
 * A size node rewrites the sizes in the object's data. It is stored as a
 * node, with its keys, and its rows are given back the sizes they came in
 * with while the objects are written (liftSizeNodes), so it applies again
 * on open. One scoped to a selection the project does not make again (the
 * object's select nodes are not stored) stays baked into the data instead,
 * as do the size nodes before it on the object.
 */
const storeLookNodes = (
    ops: EditOp[],
    cursor: number,
    splats: Splat[],
    placeOf: (op: EditOp) => { at?: number, pos?: number[] },
    baked: Set<EditOp> = new Set()
) => {
    const kinds = new Set(LOOK_NODES.filter(n => n.stored).map(n => n.kind));
    const stored: Record<string, any>[] = [];
    ops.slice(0, cursor).forEach((outer) => {
        const parts = outer instanceof MultiOp ? outer.ops : [outer];
        parts.forEach((op) => {
            if (!kinds.has(op.name) || baked.has(op)) return;
            const node = op as EditOp & { splat: Splat, settings: Record<string, any> };
            const splat = splats.indexOf(node.splat);
            if (splat < 0) return;
            stored.push({
                type: node.name,
                splat,
                settings: node.settings,
                ...(packKeys(node) ? { keys: packKeys(node) } : {}),
                ...(outer.bypassed ? { bypassed: true } : {}),
                ...placeOf(outer)
            });
        });
    });
    return stored;
};

/**
 * Before the objects are written: the applied size nodes that will be
 * stored give their rows back the sizes they came in with, newest first.
 * Returns those left baked in (not to be stored) and a function that puts
 * the lifted ones back. `withNodes[i]`: object i's select nodes are stored.
 */
const liftSizeNodes = (ops: EditOp[], cursor: number, splats: Splat[], withNodes: boolean[]) => {
    const baked = new Set<EditOp>();
    const lifted: SizeOp[] = [];
    const bakedOn = new Set<Splat>();
    const sizes = ops.slice(0, cursor).flatMap(outer => (outer instanceof MultiOp ? outer.ops : [outer])
    .filter(op => op instanceof SizeOp)
    .map(op => ({ op: op as SizeOp, bypassed: !!outer.bypassed })));
    for (let k = sizes.length - 1; k >= 0; --k) {
        const { op, bypassed } = sizes[k];
        const i = splats.indexOf(op.splat);
        if (i < 0) continue;
        if (bypassed) continue;
        if (bakedOn.has(op.splat) || (op.scoped && !withNodes[i]) || !op.lift()) {
            baked.add(op);
            bakedOn.add(op.splat);
            continue;
        }
        lifted.push(op);
    }
    return { baked, putBack: () => lifted.reverse().forEach(op => op.putBack()) };
};

export { storeLookNodes, liftSizeNodes };
