import { Container } from '@playcanvas/pcui';

import { SceneAudio } from '../audio/scene-audio';
import { isGone } from '../edit-history';
import { AnimTrackEditOp, DatasetOp, PoseOp, EditOp, isImageNode, LightPoseOp, MultiOp, OutputSpec, PlacePivotOp, PortSpec, PrimitivePoseOp, SelectOp, SelectStep, ShapeTransformOp, SourceKind, TransformNodeOp, isDatasetInput, principalOp } from '../edit-ops';
import { Events } from '../events';
import { LOOK_LABELS, LOOK_NODES } from '../look/nodes';
import { SceneCamera } from '../scene-camera';
import { SceneLight } from '../scene-light';
import { ScenePrimitive } from '../scene-primitive';
import { SelectionNodeOp } from '../select-nodes';
import { describeQuery, isParametric } from '../select-query';
import { Splat } from '../splat';
import { MenuEntry, contributeMenuItems, showContextMenu } from './context-menu';
import { SELECTION_NODE_LABELS, selectionNodeAddItems, selectionNodeItems } from './select-nodes-face';


/**
 * The node graph.
 *
 * A view over the edit history rather than a second store: every node is an
 * entry that already exists in EditHistory. Each loaded object gets an import
 * node and the operations touching it hang off that as a chain, so the graph
 * reads as "what has been done to this thing, in order".
 *
 * Nodes past the history cursor are drawn dimmed - they exist, they are simply
 * not currently applied. A bypassed node is drawn struck through: it is being
 * stepped over, and everything after it has been rebuilt without it.
 *
 * Controls follow what a node editor is expected to do:
 *
 *   drag on empty canvas   marquee select
 *   middle-drag, space+drag, alt+drag   pan
 *   wheel                  zoom at the cursor
 *   drag a node            move it; position is remembered
 *   click / shift-click    select / extend
 *   double-click a node    move the history cursor there
 *   F / A                  frame selection / frame all
 *   M                      bypass
 *   Delete                 remove from history; on an import node, delete
 *                          it with what it brought in (undoable)
 *
 * The keys apply while the pane has focus, which a click gives it. Ctrl+A is
 * deliberately left alone: it already selects every gaussian.
 *
 * Free placement is a real position, kept per op, but the layout is only ever
 * a picture of a linear history: there is no rewiring, because the order of
 * the chain is the order the edits happened in.
 *
 * Everything flows left to right: a node's inputs are on its left edge and
 * its output on its right. What a node takes besides its chain comes in
 * through named inputs stacked down its left edge under the title, each
 * labelled - the dataset a train node trains on, say. Those are wired by
 * hand: drag out of a node's output and let go over the node, and the wire
 * goes into the input nearest the pointer that takes what it carries.
 */

const NODE_W = 148;
const NODE_H = 38;
const COL_GAP = 44;
const LANE_GAP = 34;
const PAD = 28;

// one named input's row, stacked under the title band
const PORT_ROW = 14;
// the space under the last row, so its label clears the border
const PORT_FOOT = 4;

// how far left of a node a dropped wire still counts as landing on it: the
// inputs are on that edge, and a wire is aimed at them, not past them
const PORT_REACH = 14;

const MIN_SCALE = 0.3;
const MAX_SCALE = 2.5;

const SVG_NS = 'http://www.w3.org/2000/svg';

// EditOp.name is the internal identifier; these are what a person should read.
// Anything missing falls through to the raw name rather than to a blank node.
// the nodes that transform over time, as the menus offer them
const MOTION_NODES: [string, string][] = [
    ['track', 'graph.addTrackNode'],
    ['stabilise', 'graph.addStabiliseNode'],
    ['align', 'graph.addAlignNode'],
    ['ground plane', 'graph.addGroundNode'],
    ['time warp', 'graph.addTimeWarpNode'],
    ['motion scale', 'graph.addMotionScaleNode'],
    ['motion blur', 'graph.addMotionBlurNode']
];

const OP_LABELS: Record<string, string> = {
    selectAll: 'select all',
    selectNone: 'deselect all',
    selectInvert: 'invert selection',
    selectOp: 'select',
    hideSelection: 'hide selection',
    unhideAll: 'unhide all',
    deleteSelection: 'delete selection',
    reset: 'restore deleted',
    entityTransform: 'transform',
    transformNode: 'transform',
    deleteNode: 'delete',
    trimNode: 'trim',
    retimeNode: 'retime',
    loopNode: 'loop',
    freezeNode: 'freeze frame',
    offsetNode: 'time offset',
    trackNode: 'track',
    stabiliseNode: 'stabilise',
    alignNode: 'align',
    groundNode: 'ground plane',
    timeWarpNode: 'time warp',
    motionScaleNode: 'motion scale',
    motionBlurNode: 'motion blur',
    splatsTransform: 'transform splats',
    setPivot: 'place pivot',
    setLocalFrame: 'local frame',
    shapeTransform: 'selection volume',
    setSplatColor: 'colour',
    scopedColor: 'colour',
    multiOp: 'combined edit',
    addSplat: 'add object',
    splatRename: 'rename',
    merge: 'merge',
    switch: 'switch',
    layer: 'layer',
    instance: 'instance',
    splitNode: 'split',
    voxelise: 'voxelise',
    addVoxels: 'import voxels',
    dataset: 'import',
    rgbdImport: 'import rgb-d',
    rgbdPoints: 'points',
    pose: 'pose',
    resize: 'resize',
    camera: 'camera',
    light: 'light',
    lightPose: 'aim light',
    relight: 'relight',
    primitive: 'primitive',
    primitivePose: 'move primitive',
    train: 'train',
    crop: 'crop',
    cleanup: 'cleanup',
    decimate: 'decimate',
    setShBands: 'sh bands',
    debugView: 'debug view',
    output: 'output',
    renderPasses: 'render passes',
    viewer: 'viewer',
    cache: 'cache',
    stats: 'stats',
    // the cleanup and look nodes
    ...LOOK_LABELS,
    ...SELECTION_NODE_LABELS
};

// A bundled edit is named by the member that does the work, not by the fact
// that it was bundled - "combined edit" tells you nothing about a transform.
const opLabel = (op: EditOp) => {
    const principal = principalOp(op);
    return OP_LABELS[principal.name] ?? OP_LABELS[op.name] ?? op.name;
};

// What a select node shows on its second line: the gesture, or how many of
// them, since a refined selection is one node holding several steps.
const describeSteps = (steps: SelectStep[]) => {
    if (!steps.length) return 'empty';
    if (steps.length === 1) return describeQuery(steps[0].query);
    return `${steps.length} steps`;
};

// how a mesh input combines, in the fewest characters that still read
const MESH_MODES: Record<string, string> = { set: 'in', add: '+', remove: '−', intersect: '∩' };

// ...and with a primitive wired in, that first: it is taken ahead of the steps
const describeSelect = (op: SelectOp) => {
    const mesh = op.mesh ? `${MESH_MODES[op.mesh.mode]} ${op.mesh.source.name}` : '';
    if (!op.steps.length) return mesh || 'empty';
    return mesh ? `${mesh} · ${describeSteps(op.steps)}` : describeSteps(op.steps);
};

// Pointer capture throws on an id the element does not hold - a pointer that
// was already released, or one the browser cancelled underneath us. Neither is
// worth losing a drag over, so both directions are advisory.
const capturePointer = (el: Element, pointerId: number) => {
    try {
        el.setPointerCapture(pointerId);
    } catch (e) {
        // carry on without it; events still arrive while the pointer is over us
    }
};

const releasePointer = (el: Element, pointerId: number) => {
    try {
        el.releasePointerCapture(pointerId);
    } catch (e) {
        // already gone
    }
};

/**
 * Edits that exist only so a gesture can be undone.
 *
 * The graph answers one question - how was this scene built - and these
 * answer a different one. Placing the pivot, dragging the selection
 * sphere, moving a keyframe: all real history entries, all undoable, and
 * none of them structure. Drawing them fills the graph with a chain of
 * nodes that a reader has to look past to find the edits that matter.
 *
 * A bundled edit is not caught here: a transform arrives wrapped with the
 * pivot placement that went with it, and the transform is the point of
 * the bundle.
 */
const isGestureOnly = (op: EditOp) => {
    return op instanceof AnimTrackEditOp ||
        op instanceof PlacePivotOp ||
        op instanceof ShapeTransformOp ||
        op instanceof LightPoseOp ||
        op instanceof PrimitivePoseOp;
};

// The object an op belongs to, or null for ops that act on the scene at large
// (the pivot, a selection volume, an animation track). MultiOp is grouped by
// its first member, which is what its members share in practice.
const opSplat = (op: EditOp): Splat | null => {
    if (op instanceof MultiOp) {
        for (const nested of op.ops) {
            const splat = opSplat(nested);
            if (splat) return splat;
        }
        return null;
    }
    return ((op as any).splat as Splat) ?? null;
};

/**
 * The pose node whose cameras a node hands on: the pose node itself, or a
 * transform node on its cameras. Its wire carries those cameras as the
 * nodes in its lane leave them.
 */
const camerasOf = (key: object): PoseOp | null => {
    if (key instanceof PoseOp) return key;
    const subject = key instanceof TransformNodeOp ? key.subject : null;
    return subject instanceof PoseOp ? subject : null;
};

/**
 * What a transform node can be put on besides an object, out of a node in
 * its lane: a light, a primitive, a camera object, a pose node's cameras.
 */
const placeableOf = (node: { key: object, splat: unknown }): object | null => {
    const cameras = camerasOf(node.key);
    if (cameras) return cameras;
    const s = node.splat;
    return s instanceof SceneLight || s instanceof ScenePrimitive || s instanceof SceneCamera ? s : null;
};

// What a wire dragged out of a node carries. A select node's wire carries its
// selection and the object under it, so an input that takes either can have it.
interface Offer {
    kind: SourceKind;
    source: object;
}

interface NodeModel {
    /** history index this node moves the cursor past, or -1 for an import */
    index: number;
    kind: string;
    name: string;
    x: number;
    y: number;
    applied: boolean;
    splat: Splat | null;
    /** set on selections: false where the query can be run again */
    frozen?: boolean;
    select?: boolean;
    colour?: boolean;
    bypassed?: boolean;
    /** first in its chain - an import has nothing feeding it */
    isSource?: boolean;
    /** last in its chain by nature - an output writes, it does not pass on */
    terminal?: boolean;
    /** named inputs besides the chain's, as the op declares them */
    ports?: PortSpec[];
    /** what its output carries, named beside it: images, cameras */
    outLabel?: string;
    /** several named outputs in place of the one, a row each down the right edge (an RGB-D import node) */
    outputs?: OutputSpec[];
    /** what a wire dragged out of this node carries, most specific first */
    offers?: Offer[];
    /**
     * An import node's audio output, a row under its inputs: the tracks a
     * GSV brought in beside its object, or an audio file's one track
     */
    audio?: SceneAudio[];
    /** what to key a stored position and a selection against */
    key: object;
}

interface EdgeModel {
    from: NodeModel;
    to: NodeModel;
    /** the named input it arrives at, rather than the chain's */
    port?: string;
    /** the named output it leaves from, for a node with several */
    out?: string;
}

// A node is its title band, plus a row per named input under it. The chain's
// input and the output sit level with the title; the named inputs each have a
// row of their own, so a node grows down with what it takes.
const nodeH = (node: NodeModel) => {
    const rows = Math.max(node.ports?.length ?? 0, node.outputs?.length ?? 0) + (node.audio?.length ? 1 : 0);
    return rows ? NODE_H + rows * PORT_ROW + PORT_FOOT : NODE_H;
};

// an import node's audio output: the row after its named inputs
const audioY = (node: NodeModel) => NODE_H + Math.max(node.ports?.length ?? 0, node.outputs?.length ?? 0) * PORT_ROW + PORT_ROW / 2;

// where a named output sits down the node's right edge; the chain's output for none
const outY = (node: NodeModel, name?: string) => {
    const k = name ? (node.outputs ?? []).findIndex(o => o.name === name) : -1;
    return k < 0 ? NODE_H / 2 : NODE_H + k * PORT_ROW + PORT_ROW / 2;
};

// where a named input sits down the node's left edge, from its top
const portY = (node: NodeModel, name: string) => {
    const ports = node.ports ?? [];
    const k = Math.max(0, ports.findIndex(p => p.name === name));
    return NODE_H + k * PORT_ROW + PORT_ROW / 2;
};

// an op declares its named inputs itself; the graph only draws them
const portsOf = (op: EditOp): PortSpec[] | undefined => {
    const ports = (op as any).ports as PortSpec[] | undefined;
    return ports?.length ? ports : undefined;
};

class GraphPanel extends Container {
    private events: Events;

    private stage: HTMLElement;
    private edges: SVGSVGElement;
    private empty: HTMLElement;

    // view transform, applied to the stage as a whole
    private tx = PAD;
    private ty = PAD;
    private scale = 1;

    /**
     * Selected nodes, keyed by the op (or splat) they stand for rather than by
     * history index, so a selection survives ops being removed ahead of it.
     */
    private selection = new Set<object>();

    /**
     * Where a node has been dragged to. Absent means "wherever the automatic
     * layout puts it", so a graph nobody has arranged still arranges itself.
     * Weak, because the key is the op and history is free to forget it.
     */
    private positions = new WeakMap<object, { x: number, y: number }>();

    /** held while the space bar is down, which turns a drag into a pan */
    private spaceHeld = false;

    private marquee: HTMLElement;

    /** the models behind what is currently drawn, for hit tests and framing */
    private nodes: NodeModel[] = [];
    private currentEdges: EdgeModel[] = [];

    /** a history index asked for before the node existed - see graph.selectIndex */
    private pendingSelect: number | null = null;
    /** a node asked for by its key - see graph.selectKey */
    private pendingKey: object | null = null;

    constructor(events: Events, args = {}) {
        args = {
            ...args,
            id: 'graph-panel',
            class: 'panel'
        };

        super(args);

        this.events = events;

        // the panel is a viewport onto a larger stage
        this.dom.classList.add('gn-viewport');

        this.stage = document.createElement('div');
        this.stage.className = 'gn-stage';

        this.edges = document.createElementNS(SVG_NS, 'svg');
        this.edges.classList.add('gn-edges');
        this.stage.appendChild(this.edges);

        this.marquee = document.createElement('div');
        this.marquee.className = 'gn-marquee';
        this.marquee.hidden = true;
        this.stage.appendChild(this.marquee);

        this.empty = document.createElement('div');
        this.empty.className = 'gn-empty';
        this.empty.textContent = 'right-click to add an import node';

        this.dom.appendChild(this.stage);
        this.dom.appendChild(this.empty);

        // the pane takes focus so its keyboard shortcuts reach it, without
        // joining the tab order - it is a canvas, not a form control
        this.dom.tabIndex = -1;
        this.dom.addEventListener('pointerdown', () => this.dom.focus({ preventScroll: true }));

        // the viewport swallows pointer events so panning here doesn't also
        // orbit the camera underneath
        ['pointerdown', 'pointerup', 'pointermove', 'wheel', 'dblclick'].forEach((name) => {
            this.dom.addEventListener(name, (event: Event) => event.stopPropagation());
        });

        this.bindNavigation();

        const refresh = () => this.rebuild();
        events.on('edit.changed', refresh);
        // an import or pose node's progress line is its second line here;
        // stages can come many a second, so one rebuild per frame at most
        let statusFrame = 0;
        events.on('dataset.statusChanged', () => {
            if (statusFrame) return;
            statusFrame = requestAnimationFrame(() => {
                statusFrame = 0;
                this.rebuild();
            });
        });

        // Something added a node and wants it open. It may not exist yet - the
        // add is queued - so the request is held and honoured by the first
        // rebuild that can see it.
        events.on('graph.selectIndex', (index: number) => {
            this.pendingSelect = index;
            this.rebuild();
        });
        // the same for a node known by its key: an import node, which has
        // no history index
        events.on('graph.selectKey', (key: object) => {
            this.pendingKey = key;
            this.rebuild();
        });
        events.on('scene.elementAdded', refresh);
        events.on('scene.elementRemoved', refresh);

        // where a node was dragged to, for a project to keep and put back
        events.function('graph.position', (key: object) => this.positions.get(key) ?? null);
        events.on('graph.setPosition', (key: object, at: { x: number, y: number }) => {
            this.positions.set(key, { x: at.x, y: at.y });
        });
        events.on('splat.name', refresh);

        // The panel is built before main.ts has registered the scene and
        // history accessors it reads, so the first draw waits for the current
        // synchronous startup to finish rather than asking too early.
        queueMicrotask(refresh);
    }

    /** Screen point (client coords) to stage coords. */
    private toStage(clientX: number, clientY: number) {
        const rect = this.dom.getBoundingClientRect();
        return {
            x: (clientX - rect.left - this.tx) / this.scale,
            y: (clientY - rect.top - this.ty) / this.scale
        };
    }

    /**
     * Canvas gestures: a plain drag marquee-selects, a middle drag or a
     * modified drag pans, the wheel zooms at the cursor.
     */
    private bindNavigation() {
        let mode: 'none' | 'pan' | 'marquee' = 'none';
        let startX = 0;
        let startY = 0;
        let originX = 0;
        let originY = 0;
        let anchor = { x: 0, y: 0 };
        let additive = false;

        this.dom.addEventListener('pointerdown', (e: PointerEvent) => {
            // a drag that started on a node is that node's, not the canvas's
            if ((e.target as HTMLElement).closest('.gn-node')) return;
            if (e.button !== 0 && e.button !== 1) return;

            startX = e.clientX;
            startY = e.clientY;
            // middle button, space, or alt all pan - the three habits people
            // arrive with from other node editors
            mode = (e.button === 1 || this.spaceHeld || e.altKey) ? 'pan' : 'marquee';

            if (mode === 'pan') {
                originX = this.tx;
                originY = this.ty;
                this.dom.classList.add('gn-panning');
            } else {
                additive = e.shiftKey || e.ctrlKey;
                if (!additive) this.setSelection([]);
                anchor = this.toStage(e.clientX, e.clientY);
                this.marquee.hidden = false;
                this.layoutMarquee(anchor, anchor);
            }

            capturePointer(this.dom, e.pointerId);
            e.preventDefault();
        });

        this.dom.addEventListener('pointermove', (e: PointerEvent) => {
            if (mode === 'pan') {
                this.tx = originX + (e.clientX - startX);
                this.ty = originY + (e.clientY - startY);
                this.applyTransform();
            } else if (mode === 'marquee') {
                const now = this.toStage(e.clientX, e.clientY);
                this.layoutMarquee(anchor, now);
                this.selectWithin(anchor, now, additive);
            }
        });

        const endDrag = (e: PointerEvent) => {
            if (mode === 'none') return;
            mode = 'none';
            // clean up what is visible first: releasing a capture that is no
            // longer held throws, and a stuck marquee is worse than a warning
            this.dom.classList.remove('gn-panning');
            this.marquee.hidden = true;
            releasePointer(this.dom, e.pointerId);
        };
        this.dom.addEventListener('pointerup', endDrag);
        this.dom.addEventListener('pointercancel', endDrag);

        // space is a held modifier, so it is tracked rather than acted on
        const onKeyUpDown = (down: boolean) => (e: KeyboardEvent) => {
            if (e.code === 'Space') this.spaceHeld = down;
        };
        window.addEventListener('keydown', onKeyUpDown(true));
        window.addEventListener('keyup', onKeyUpDown(false));
        // a keyup that lands in another window never arrives here
        window.addEventListener('blur', () => {
            this.spaceHeld = false;
        });

        this.dom.addEventListener('keydown', (e: KeyboardEvent) => this.onKeyDown(e));

        this.dom.addEventListener('wheel', (e: WheelEvent) => {
            e.preventDefault();
            const rect = this.dom.getBoundingClientRect();
            const px = e.clientX - rect.left;
            const py = e.clientY - rect.top;

            const next = Math.max(MIN_SCALE, Math.min(MAX_SCALE, this.scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1)));
            // keep the point under the cursor fixed while the scale changes
            const k = next / this.scale;
            this.tx = px - (px - this.tx) * k;
            this.ty = py - (py - this.ty) * k;
            this.scale = next;
            this.applyTransform();
        }, { passive: false });

        this.dom.addEventListener('dblclick', (e: MouseEvent) => {
            if ((e.target as HTMLElement).closest('.gn-node')) return;
            this.frame(false);
        });

        // right-click on empty canvas: adding, plus a way back to the origin.
        // The event carries on up to the pane, which appends its own items.
        this.dom.addEventListener('contextmenu', (e: MouseEvent) => {
            if ((e.target as HTMLElement).closest('.gn-node')) return;
            this.setSelection([]);
            contributeMenuItems(e, [
                ...this.addItems(),
                'separator',
                { label: 'frame all', hint: 'A', action: () => this.frame(false) },
                { label: 'select all nodes', action: () => this.setSelection(this.nodes.map(n => n.key)) }
            ]);
        });
    }

    private applyTransform() {
        this.stage.style.transform = `translate(${this.tx}px, ${this.ty}px) scale(${this.scale})`;
    }

    private layoutMarquee(a: { x: number, y: number }, b: { x: number, y: number }) {
        this.marquee.style.left = `${Math.min(a.x, b.x)}px`;
        this.marquee.style.top = `${Math.min(a.y, b.y)}px`;
        this.marquee.style.width = `${Math.abs(a.x - b.x)}px`;
        this.marquee.style.height = `${Math.abs(a.y - b.y)}px`;
    }

    /** Anything the marquee touches, not only what it encloses. */
    private selectWithin(a: { x: number, y: number }, b: { x: number, y: number }, additive: boolean) {
        const x0 = Math.min(a.x, b.x);
        const x1 = Math.max(a.x, b.x);
        const y0 = Math.min(a.y, b.y);
        const y1 = Math.max(a.y, b.y);

        const hit = this.nodes.filter(n => n.x < x1 && n.x + NODE_W > x0 && n.y < y1 && n.y + nodeH(n) > y0);
        this.setSelection(additive ? [...this.selection, ...hit.map(n => n.key)] : hit.map(n => n.key));
    }

    /** Fit the view to everything, or to the selection. */
    private frame(selectionOnly: boolean) {
        const subset = selectionOnly ?
            this.nodes.filter(n => this.selection.has(n.key)) :
            this.nodes;
        const shown = subset.length ? subset : this.nodes;
        if (!shown.length) {
            this.tx = PAD;
            this.ty = PAD;
            this.scale = 1;
            this.applyTransform();
            return;
        }

        const x0 = Math.min(...shown.map(n => n.x));
        const y0 = Math.min(...shown.map(n => n.y));
        const x1 = Math.max(...shown.map(n => n.x + NODE_W));
        const y1 = Math.max(...shown.map(n => n.y + nodeH(n)));

        const rect = this.dom.getBoundingClientRect();
        const fit = Math.min(
            (rect.width - PAD * 2) / Math.max(1, x1 - x0),
            (rect.height - PAD * 2) / Math.max(1, y1 - y0)
        );
        // only ever zoom out to fit - blowing two nodes up to fill the pane
        // reads as a bug rather than as framing
        this.scale = Math.max(MIN_SCALE, Math.min(1, fit));
        this.tx = (rect.width - (x1 - x0) * this.scale) / 2 - x0 * this.scale;
        this.ty = (rect.height - (y1 - y0) * this.scale) / 2 - y0 * this.scale;
        this.applyTransform();
    }

    private setSelection(keys: object[]) {
        this.selection = new Set(keys);
        this.announce();
        this.rebuild();
    }

    /** Change the selection and restyle the drawn nodes, keeping the elements. */
    private setSelectionInPlace(keys: object[]) {
        this.selection = new Set(keys);
        this.announce();
        [...this.stage.querySelectorAll<HTMLElement>('.gn-node')].forEach((el) => {
            const n = this.nodes[Number(el.dataset.nodeKey)];
            el.classList.toggle('gn-selected', !!n && this.selection.has(n.key));
        });
    }

    /**
     * Tell the node pane what to show. It edits one thing at a time, so it
     * hears about a single selection and is told to show nothing when there
     * are several. An import node has no history index but does have an
     * object, which is what its settings are.
     */
    private announce() {
        const only = this.selection.size === 1 ?
            this.nodes.find(n => this.selection.has(n.key)) : null;
        this.events.fire('graph.selected', {
            index: only && only.index !== -1 ? only.index : null,
            // the op itself, so a listener keeps the right node when ops
            // ahead of it are removed or moved and the index shifts
            op: only && only.index !== -1 ? only.key : null,
            splat: only?.splat ?? null,
            // an audio file's import node: its track
            audio: only?.key instanceof SceneAudio ? only.key : null,
            isImport: !!only && only.index === -1 && (!!only.splat || only.key instanceof SceneAudio)
        });
    }

    /** The ops behind the current selection, as history indices. */
    private selectedIndices(): number[] {
        return this.nodes
        .filter(n => this.selection.has(n.key) && n.index !== -1)
        .map(n => n.index)
        .sort((a, b) => a - b);
    }

    /**
     * Delete what is selected. An import node - an object's, an audio
     * file's, a capture's - goes with what it alone brought in: its object
     * and that object's audio, and the nodes on the object's chain, as one
     * step undo takes back (RemoveImportOp). A capture's resize, crop and
     * pose nodes stay, unwired, unless they are selected too; then they go
     * in the same step. Anything else selected is taken out of the history
     * as before.
     */
    private removeSelected() {
        const selected = this.nodes.filter(n => this.selection.has(n.key));
        const targets: object[] = [];
        selected.forEach((n) => {
            if (n.index === -1 && n.splat instanceof Splat) targets.push(n.splat);
            else if (n.index === -1 && n.key instanceof SceneAudio) targets.push(n.key);
            else if (n.key instanceof DatasetOp) targets.push(n.key);
        });

        const goneWith = new Set<object>(targets);
        const capture = targets.some(t => t instanceof DatasetOp);
        const hidden: EditOp[] = [];
        const indices: number[] = [];
        selected.forEach((n) => {
            if (n.index === -1 || targets.includes(n.key)) return;
            const op = n.key as EditOp;
            // on a deleted object's chain: it goes with the object
            if (isGone(op, goneWith)) return;
            // a capture's chain, selected with its import node
            const camerasOf = op instanceof TransformNodeOp && op.subject instanceof PoseOp;
            if (capture && (isImageNode(op) || op instanceof PoseOp || camerasOf)) {
                hidden.push(op);
                return;
            }
            indices.push(n.index);
        });
        if (!targets.length && !indices.length) return;

        this.setSelection([]);
        if (indices.length) this.events.invoke('edit.removeAt', indices.sort((a, b) => a - b));
        if (targets.length) this.events.fire('edit.removeImports', targets, hidden);
    }

    private bypassSelected() {
        const nodes = this.nodes.filter(n => this.selection.has(n.key) && n.index !== -1);
        if (!nodes.length) return;
        // one gesture, one outcome: if anything is on, the group goes off
        const turnOff = nodes.some(n => !n.bypassed);
        nodes.forEach(n => this.events.invoke('edit.setBypassed', n.index, turnOff));
    }

    private onKeyDown(e: KeyboardEvent) {
        switch (e.key) {
            case 'Delete':
            case 'Backspace':
                this.removeSelected();
                break;
            case 'm':
            case 'M':
                this.bypassSelected();
                break;
            case 'f':
            case 'F':
                this.frame(true);
                break;
            case 'a':
            case 'A':
                // deliberately not ctrl+A: that already means "select every
                // gaussian" everywhere else in the app, and a pane that
                // redefines it depending on focus is worse than one binding
                if (e.ctrlKey || e.metaKey) return;
                this.frame(false);
                break;
            case 'Escape':
                this.setSelection([]);
                break;
            default:
                return;
        }
        e.preventDefault();
        e.stopPropagation();
    }

    /**
     * Lay the history out as one chain per object.
     *
     * Lanes are seeded from the scene rather than from history, so an object
     * that was loaded from disk - which never produced an AddSplatOp - still
     * gets an import node to hang its edits off.
     */
    private build(): { nodes: NodeModel[]; edges: EdgeModel[] } {
        const { ops, cursor } = (this.events.invoke('edit.history') ?? { ops: [], cursor: 0 }) as
            { ops: EditOp[]; cursor: number };
        const splats = (this.events.invoke('scene.allSplats') ?? []) as Splat[];

        // what deleted import nodes took out: not drawn, and a wire from
        // one into a node that stays is drawn cut
        const gone = (this.events.invoke('edit.gone') ?? new Set()) as Set<object>;

        // lane key -> the nodes in it, left to right. Insertion order of the
        // map is the row order on screen.
        const lanes = new Map<object | null, NodeModel[]>();
        const laneOf = (key: object | null) => {
            if (!lanes.has(key)) lanes.set(key, []);
            return lanes.get(key);
        };

        // y is filled in below, once every lane exists and the rows are known
        const add = (key: object | null, node: Omit<NodeModel, 'x' | 'y'>) => {
            const lane = laneOf(key);
            lane.push({ ...node, x: lane.length * (NODE_W + COL_GAP), y: 0 });
        };

        // An object produced by a node is not an import - its lane starts at
        // the node that made it, and the inputs to that node are where it came
        // from. Without this a merged object would show a source it never had.
        const produced = new Set<Splat>();
        ops.forEach((op) => {
            const out = (op as any).output as Splat;
            if (out) produced.add(out);
        });

        splats.forEach((splat) => {
            if (produced.has(splat)) return;
            const audio = (this.events.invoke('audio.of', splat) ?? []) as SceneAudio[];
            add(splat, {
                index: -1,
                kind: 'import',
                name: splat.name ?? 'object',
                applied: true,
                splat,
                ...(audio.length ? { audio } : {}),
                key: splat
            });
        });

        // An audio file imported on its own is an import node with an audio
        // output and no object. Its follow input takes an object or a
        // primitive, which a point source or a sound field moves with.
        ((this.events.invoke('audio.list') ?? []) as SceneAudio[]).forEach((track) => {
            if (track.owner) return;
            add(track, {
                index: -1,
                kind: 'import',
                name: track.name,
                applied: true,
                splat: null,
                terminal: true,
                audio: [track],
                ports: [{ name: 'follow', label: 'follow', accepts: ['object', 'primitive'], source: track.follow && !gone.has(track.follow) ? track.follow : null }],
                key: track
            });
        });

        // nodes that consume more than the object they sit on
        const crossLinks: { op: EditOp, node: NodeModel }[] = [];

        const livePorts = (op: EditOp) => portsOf(op)?.map(p => (p.source && gone.has(p.source) ? { ...p, source: null } : p));

        ops.forEach((op, i) => {
            if (isGestureOnly(op) || isGone(op, gone)) {
                return;
            }

            const produces = (op as any).output as Splat;
            if (produces) {
                // a dataset import produces a lane marker, not a scene
                // object - it gets a lane like anything produced, but a
                // click on it must not become a scene selection
                const sceneOutput = (produces as any).dataset ? null : produces;
                add(produces, {
                    index: i,
                    kind: opLabel(op),
                    // a node fed by something outside the graph (a training
                    // dataset) says what that was; otherwise count its inputs
                    name: (op as any).sourceLabel ?? `${((op as any).inputs?.length ?? 0)} inputs`,
                    applied: i < cursor,
                    splat: sceneOutput,
                    bypassed: !!op.bypassed,
                    ports: livePorts(op),
                    outLabel: (op as any).outputLabel,
                    outputs: (op as any).outputPorts,
                    key: op
                });
                // a node with named inputs is wired through those alone, and
                // one that takes nothing in (a light, a dataset) is a source
                if (!portsOf(op) && ((op as any).inputs ?? []).length > 0) {
                    const lane = laneOf(produces);
                    crossLinks.push({ op, node: lane[lane.length - 1] });
                }
                return;
            }

            // A transform node on a light, a primitive, a camera object or a
            // pose node's cameras goes in the lane that thing has, after
            // the node that made it - a pose node's lane is its output's.
            const placed = op instanceof TransformNodeOp && !(op.subject instanceof Splat) ? op.subject : null;
            const placedLane = placed instanceof PoseOp ? placed.output : placed;
            if (placedLane && lanes.has(placedLane)) {
                add(placedLane, {
                    index: i,
                    kind: opLabel(op),
                    name: placed instanceof PoseOp ? 'cameras' : ((placed as { name?: string }).name ?? ''),
                    applied: i < cursor,
                    // a click on it selects the light, primitive or camera
                    splat: placed instanceof PoseOp ? null : placed as unknown as Splat,
                    bypassed: !!op.bypassed,
                    outLabel: placed instanceof PoseOp ? 'cameras' : undefined,
                    key: op
                });
                return;
            }

            const splat = opSplat(op);
            // Some nodes belong to no object and to no chain: a train node
            // before its first run, whose only wire is the one from the
            // import node feeding it, and a camera node, which shapes the
            // picture rather than editing anything. Both stand free in a
            // lane of their own. The scene lane is for the rest - ops that
            // act on the scene but own nothing in it.
            const pendingProducer = op.name === 'train' || op.name === 'camera';
            const key = splat && splats.includes(splat) ? splat : (pendingProducer ? op : null);
            if (key === null && laneOf(null).length === 0) {
                add(null, { index: -1, kind: 'scene', name: '', applied: true, splat: null, key: lanes });
            }

            // A colour node stands on its own. Consecutive changes are merged
            // into one op before they ever reach here (see edit.addColour), so
            // there is nothing left to fold - and folding would have made a
            // second colour node impossible to see.
            if (op.name === 'setSplatColor' || op.name === 'scopedColor') {
                add(key, {
                    index: i,
                    kind: 'colour',
                    name: op.name === 'scopedColor' ? 'selection' : 'object',
                    applied: i < cursor,
                    splat,
                    colour: true,
                    bypassed: !!op.bypassed,
                    key: op
                });
                return;
            }

            // a selection shows what it selects by, not merely that it selected
            const select = op instanceof SelectOp ? op : null;
            const steps = select?.steps ?? [];
            const rule = op instanceof SelectionNodeOp;
            add(key, {
                index: i,
                kind: select ? 'select' : opLabel(op),
                // a pending producer (a train node before its first run) sits
                // here too, and names its dataset rather than nothing
                name: select ? describeSelect(select) : ((op as any).sourceLabel ?? ''),
                applied: i < cursor,
                splat,
                select: !!select || rule,
                // render passes, viewer and stats are taps: nothing is fed from them
                terminal: ['output', 'renderPasses', 'viewer', 'stats'].includes(op.name),
                bypassed: !!op.bypassed,
                // frozen only when nothing in it can be re-run
                frozen: steps.length && !select?.mesh ? steps.every(s => !isParametric(s.query)) : undefined,
                ports: livePorts(op),
                outLabel: (op as any).outputLabel,
                key: op
            });

            // a pending producer that consumes something still owes the
            // graph that edge - unless it is wired through named inputs
            if (!portsOf(op) && ((op as any).inputs ?? []).length > 0) {
                const lane = laneOf(key);
                crossLinks.push({ op, node: lane[lane.length - 1] });
            }
        });

        const nodes: NodeModel[] = [];
        const edges: EdgeModel[] = [];

        // each lane is as tall as its tallest node, so a node with named
        // inputs pushes the lanes under it down rather than into them
        let laneTop = 0;
        [...lanes.values()].forEach((lane) => {
            const top = laneTop;
            laneTop += Math.max(...lane.map(nodeH)) + LANE_GAP;
            lane.forEach((node, col) => {
                node.y = top;
                // a node fed from elsewhere is not a source, whatever its column
                node.isSource = col === 0 && !crossLinks.some(l => l.node === node);
                // edges follow the chain, which is the history order, not
                // wherever the node has since been dragged
                if (col > 0) edges.push({ from: lane[col - 1], to: node });
                nodes.push(node);
            });
        });

        // The DAG proper: an edge from the last node of each input's lane into
        // the node that consumes it. The chain edges above say "then"; these
        // say "from", which is the distinction that makes this a graph rather
        // than a set of parallel lists.
        crossLinks.forEach(({ op, node }) => {
            const inputs = ((op as any).inputs ?? []) as Splat[];
            inputs.forEach((input) => {
                const lane = lanes.get(input);
                if (!lane?.length) return;
                edges.push({ from: lane[lane.length - 1], to: node });
            });
        });

        // A named input's edge comes from whatever feeds it: an object's
        // wire from the end of its lane, which is the object as its edits
        // leave it, and anything else's from its own node.
        nodes.forEach((node) => {
            node.ports?.forEach((port) => {
                if (!port.source) return;
                // a pose node's cameras come from the end of its lane, as
                // the transform nodes there leave them
                const lane = lanes.get(port.source) ?? (port.source instanceof PoseOp ? lanes.get(port.source.output) : undefined);
                // a node with several outputs: from the RGB-D import node itself, at the named one
                const many = port.sourcePort ? nodes.find(n => n.key === port.source && n.outputs?.length) : undefined;
                const from = many ?? (lane?.length ? lane[lane.length - 1] : nodes.find(n => n.key === port.source));
                if (from) edges.push({ from, to: node, port: port.name, ...(many ? { out: port.sourcePort } : {}) });
            });
        });

        // Columns: a node stands right of everything that feeds it, so every
        // wire runs forward. A chain keeps its order; a node fed from another
        // lane - a merge, a train node fed by an import, a select fed by a
        // primitive - moves along to clear its sources, and the rest of its
        // chain with it. Bounded, in case a wire ever closes a loop.
        const column = new Map<NodeModel, number>();
        lanes.forEach(lane => lane.forEach((node, col) => column.set(node, col)));
        for (let pass = 0; pass < nodes.length; pass++) {
            let moved = false;
            edges.forEach(({ from, to }) => {
                if (column.get(to) <= column.get(from)) {
                    column.set(to, column.get(from) + 1);
                    moved = true;
                }
            });
            if (!moved) break;
        }
        nodes.forEach((node) => {
            node.x = column.get(node) * (NODE_W + COL_GAP);
            // a node that has been moved keeps where it was put
            const placed = this.positions.get(node.key);
            if (placed) {
                node.x = placed.x;
                node.y = placed.y;
            }
        });

        // what each node's wire carries, for the inputs it can be dropped on
        nodes.forEach((node) => {
            const offers: Offer[] = [];
            // a capture's wires: photos (an import or image node), cameras (a pose node)
            if (isDatasetInput(node.key)) offers.push({ kind: 'images', source: node.key });
            const cameras = camerasOf(node.key);
            if (cameras) offers.push({ kind: 'cameras', source: cameras });
            if (node.select) offers.push({ kind: 'selection', source: node.key });
            if (node.splat instanceof Splat) offers.push({ kind: 'object', source: node.splat });
            if (node.splat instanceof ScenePrimitive) offers.push({ kind: 'primitive', source: node.splat });
            node.offers = offers;
        });

        return { nodes, edges };
    }

    private rebuild() {
        const { nodes, edges } = this.build();
        this.nodes = nodes;

        // a selection outlives a rebuild, but not the disappearance of what it
        // pointed at - an op removed from history takes its entry with it
        const live = new Set(nodes.map(n => n.key));
        const before = this.selection.size;
        [...this.selection].forEach(k => !live.has(k) && this.selection.delete(k));
        if (this.selection.size !== before) {
            this.nodes = nodes;
            this.announce();
        }

        if (this.pendingKey !== null) {
            const wanted = nodes.find(n => n.key === this.pendingKey);
            if (wanted) {
                this.pendingKey = null;
                this.selection = new Set([wanted.key]);
                this.nodes = nodes;
                this.announce();
            }
        }

        if (this.pendingSelect !== null) {
            const wanted = nodes.find(n => n.index === this.pendingSelect);
            if (wanted) {
                this.pendingSelect = null;
                // straight to the field: setSelection would rebuild again, and
                // this is already the rebuild that found it
                this.selection = new Set([wanted.key]);
                this.nodes = nodes;
                this.announce();
            }
        }

        [...this.stage.querySelectorAll('.gn-node')].forEach(n => n.remove());
        this.edges.replaceChildren();

        this.empty.hidden = nodes.length > 0;

        this.drawEdges(edges);

        nodes.forEach((node, i) => {
            const el = this.buildNode(node);
            // the array position identifies the element for a drag, which moves
            // nodes without going through a rebuild
            el.dataset.nodeKey = `${i}`;
            this.stage.appendChild(el);
        });

        this.applyTransform();
    }

    private buildNode(node: NodeModel): HTMLElement {
        const el = document.createElement('div');
        el.className = 'gn-node';
        if (!node.applied) el.classList.add('gn-pending');
        if (node.index === -1) el.classList.add('gn-source');
        // a stored hit set rather than a query that can be turned
        if (node.frozen) el.classList.add('gn-frozen');
        el.style.left = `${node.x}px`;
        el.style.top = `${node.y}px`;
        el.style.width = `${NODE_W}px`;
        const h = nodeH(node);
        el.style.height = `${h}px`;
        // the title stays centred in its band, above the input rows
        if (h > NODE_H) el.style.paddingBottom = `${h - NODE_H}px`;

        const kind = document.createElement('div');
        kind.className = 'gn-node-kind';
        kind.textContent = node.kind;
        el.appendChild(kind);

        if (node.name) {
            const name = document.createElement('div');
            name.className = 'gn-node-name';
            name.textContent = node.name;
            name.title = node.name;
            el.appendChild(name);
        }

        // the chain's input, level with the title - only where an edge arrives
        if (!node.isSource) {
            const inPort = document.createElement('div');
            inPort.className = 'gn-port gn-port-in';
            inPort.style.top = `${NODE_H / 2 - 3}px`;
            el.appendChild(inPort);
        }

        // Named inputs down the left edge under the title, a row each with
        // its name beside it. They are drawn whether wired or not: an
        // unwired one is somewhere to aim.
        if (node.ports) {
            const rule = document.createElement('div');
            rule.className = 'gn-port-rule';
            rule.style.top = `${NODE_H - 1}px`;
            el.appendChild(rule);
        }
        node.ports?.forEach((port) => {
            const y = portY(node, port.name);
            const stud = document.createElement('div');
            stud.className = 'gn-port gn-port-in gn-port-named';
            if (port.source) stud.classList.add('gn-port-wired');
            stud.style.top = `${y - 3}px`;
            stud.dataset.accepts = port.accepts.join(' ');
            stud.title = port.source ? port.label : `${port.label}: drag a wire here`;
            el.appendChild(stud);

            const label = document.createElement('div');
            label.className = 'gn-port-label';
            if (port.source) label.classList.add('gn-port-wired');
            label.textContent = port.label;
            label.style.top = `${y}px`;
            el.appendChild(label);
        });

        // several named outputs, a row each down the right edge, each its own wire
        node.outputs?.forEach((out) => {
            const y = outY(node, out.name);
            const stud = document.createElement('div');
            stud.className = 'gn-port gn-port-out';
            stud.style.top = `${y - 3}px`;
            stud.title = `${out.label}: drag out to wire it`;
            this.bindPortDrag(stud, node, { name: out.name, offers: [{ kind: out.kind, source: node.key }] });
            el.appendChild(stud);

            const label = document.createElement('div');
            label.className = 'gn-port-label gn-port-label-out';
            label.textContent = out.label;
            label.style.top = `${y}px`;
            el.appendChild(label);
        });
        if (node.outputs?.length && !node.ports) {
            const rule = document.createElement('div');
            rule.className = 'gn-port-rule';
            rule.style.top = `${NODE_H - 1}px`;
            el.appendChild(rule);
        }

        // an output writes a file; nothing hangs off the far side of it
        if (!node.terminal && !node.outputs?.length) {
            const outPort = document.createElement('div');
            outPort.className = 'gn-port gn-port-out';
            outPort.style.top = `${NODE_H / 2 - 3}px`;
            outPort.title = node.outLabel ? `${node.outLabel}: drag out to attach a node` : 'drag out to attach a node';
            this.bindPortDrag(outPort, node);
            el.appendChild(outPort);
        }
        // an import node's audio output, in a row of its own under the inputs
        if (node.audio?.length) {
            const y = audioY(node);
            if (!node.ports && !node.outputs?.length) {
                const rule = document.createElement('div');
                rule.className = 'gn-port-rule';
                rule.style.top = `${NODE_H - 1}px`;
                el.appendChild(rule);
            }
            const stud = document.createElement('div');
            stud.className = 'gn-port gn-port-audio';
            stud.style.top = `${y - 3}px`;
            stud.title = node.audio.map(t => t.name).join(', ');
            el.appendChild(stud);

            const label = document.createElement('div');
            label.className = 'gn-port-label gn-port-label-out';
            label.textContent = node.audio.length > 1 ? `audio ×${node.audio.length}` : 'audio';
            label.style.top = `${y}px`;
            el.appendChild(label);
        }

        // and what it carries, named the way inputs are: on the title's
        // first line, at the output's side, clear of the name under it
        if (node.outLabel) {
            const label = document.createElement('div');
            label.className = 'gn-port-label gn-port-label-out';
            label.textContent = node.outLabel;
            label.style.top = '14px';
            el.appendChild(label);
        }

        if (this.selection.has(node.key)) el.classList.add('gn-selected');
        if (node.bypassed) el.classList.add('gn-bypassed');

        // Click selects - that is what puts a node's parameters in the node
        // pane. Moving the history cursor is the heavier action, so it takes
        // the deliberate gesture rather than the casual one.
        el.title = node.index === -1 ?
            (node.splat ? 'click to select this object' : 'edits not tied to one object') :
            'click to edit · double-click to move the history here';

        this.bindNodeDrag(el, node);

        if (node.index !== -1) {
            el.addEventListener('dblclick', (e) => {
                e.stopPropagation();
                // the cursor sits after the op, so this step is the last applied
                this.events.fire('edit.goto', node.index + 1);
            });
        }

        el.addEventListener('contextmenu', (e) => {
            if (!this.selection.has(node.key)) this.setSelection([node.key]);
            const many = this.selection.size > 1;
            contributeMenuItems(e, [
                ...this.addItems(),
                'separator',
                {
                    label: node.bypassed ? 'enable' : 'bypass',
                    hint: 'M',
                    disabled: node.index === -1,
                    action: () => this.bypassSelected()
                },
                {
                    label: many ? `remove ${this.selection.size} nodes` : 'remove node',
                    hint: 'Del',
                    disabled: node.index === -1,
                    action: () => this.removeSelected()
                },
                {
                    label: 'move history here',
                    disabled: node.index === -1 || many,
                    action: () => this.events.fire('edit.goto', node.index + 1)
                },
                ...this.reorderItems(node, many),
                // a wired input can be cut loose again
                ...(node.ports ?? []).filter(port => port.source).map(port => ({
                    label: `disconnect ${port.label}`,
                    action: () => this.events.fire('graph.disconnect', node.key, port.name)
                }))
            ]);
        });

        return el;
    }

    /**
     * Move a node up or down its object's chain: past the neighbour before
     * or after it in the same lane, which is where it lands in the history
     * too. Offered only where the history allows it - not past a node it
     * consumes or that consumes it.
     */
    private reorderItems(node: NodeModel, many: boolean): MenuEntry[] {
        if (node.index === -1 || many || !node.splat) return [];
        const lane = this.nodes
        .filter(n => n.splat === node.splat && n.index !== -1)
        .sort((a, b) => a.index - b.index);
        const at = lane.indexOf(node);
        const before = lane[at - 1];
        const after = lane[at + 1];
        const can = (to?: NodeModel) => !!to && this.events.invoke('edit.canMove', node.index, to.index);
        return [
            {
                label: 'move up the chain',
                disabled: !can(before),
                action: () => this.events.invoke('edit.move', node.index, before.index)
            },
            {
                label: 'move down the chain',
                disabled: !can(after),
                action: () => this.events.invoke('edit.move', node.index, after.index)
            }
        ];
    }

    /** The node a dropped wire landed on, counting a margin off its input edge. */
    private nodeAt(at: { x: number, y: number }, except: NodeModel) {
        return this.nodes.find(n => n !== except &&
            at.x >= n.x - PORT_REACH && at.x <= n.x + NODE_W &&
            at.y >= n.y && at.y <= n.y + nodeH(n));
    }

    /**
     * The input a wire dropped on a node goes into: of those that take what
     * it carries, the one nearest the pointer. The wire gives each input the
     * most specific thing it carries that the input takes.
     */
    private portFor(target: NodeModel, offers: Offer[], at: { x: number, y: number }) {
        const fits = (target.ports ?? [])
        .map(port => ({ port, offer: offers.find(o => port.accepts.includes(o.kind)) }))
        .filter(fit => fit.offer);
        const distance = (port: PortSpec) => Math.abs(target.y + portY(target, port.name) - at.y);
        fits.sort((a, b) => distance(a.port) - distance(b.port));
        return fits[0] ?? null;
    }

    /**
     * Drag out of an output port to attach something.
     *
     * A link is drawn to the pointer while dragging. Let go over a node with
     * an input that takes what this one carries, and the wire goes into it.
     * Let go anywhere else, and the nodes that can act on this object are
     * offered: the chain is linear, so attaching one means appending to that
     * object's chain - there is nowhere else a new node could go.
     */
    private bindPortDrag(port: HTMLElement, node: NodeModel, out?: { name: string, offers: Offer[] }) {
        port.addEventListener('pointerdown', (e: PointerEvent) => {
            if (e.button !== 0) return;
            // the node's own drag handler must not also claim this press
            e.stopPropagation();
            e.preventDefault();

            const offers = out?.offers ?? node.offers ?? [];
            const from = { x: node.x + NODE_W, y: node.y + outY(node, out?.name) };
            const link = document.createElementNS(SVG_NS, 'path');
            link.setAttribute('class', 'gn-link');
            this.edges.appendChild(link);

            // the inputs this wire could go into light up while it is held
            const kinds = offers.map(o => o.kind);
            const ready = [...this.stage.querySelectorAll<HTMLElement>('.gn-port-named')].filter((stud) => {
                if (stud.parentElement === port.parentElement) return false;
                return (stud.dataset.accepts ?? '').split(' ').some(k => kinds.includes(k as SourceKind));
            });
            ready.forEach(stud => stud.classList.add('gn-port-ready'));

            // and an object's wire merges into any other object it is
            // dropped on, unless that node has an input of its own for it
            const own = node.splat instanceof Splat ? node.splat : null;
            const mergesInto = (target: NodeModel) => {
                return own && target.splat instanceof Splat && target.splat !== own &&
                    !(target.ports ?? []).some(p => p.accepts.includes('object'));
            };
            const merging = own ? [...this.stage.querySelectorAll<HTMLElement>('.gn-node')].filter((el) => {
                const target = this.nodes[Number(el.dataset.nodeKey)];
                return target && mergesInto(target);
            }) : [];
            merging.forEach(el => el.classList.add('gn-merge-ready'));

            const draw = (to: { x: number, y: number }) => {
                const bend = Math.max(24, Math.abs(to.x - from.x) * 0.5);
                link.setAttribute('d', `M ${from.x} ${from.y} C ${from.x + bend} ${from.y}, ${to.x - bend} ${to.y}, ${to.x} ${to.y}`);
            };
            draw(from);

            const move = (ev: PointerEvent) => draw(this.toStage(ev.clientX, ev.clientY));

            // the menus open in the window the graph is in, which is not the
            // main one when the pane is detached
            const doc = port.ownerDocument;

            const finish = (ev: PointerEvent) => {
                port.removeEventListener('pointermove', move);
                // eslint-disable-next-line no-use-before-define
                port.removeEventListener('pointerup', up);
                // eslint-disable-next-line no-use-before-define
                port.removeEventListener('pointercancel', cancel);
                releasePointer(port, ev.pointerId);
                link.remove();
                ready.forEach(stud => stud.classList.remove('gn-port-ready'));
                merging.forEach(el => el.classList.remove('gn-merge-ready'));
            };

            // a cancelled drag drops nothing
            const cancel = (ev: PointerEvent) => finish(ev);

            const up = (ev: PointerEvent) => {
                finish(ev);

                // released over a node with an input that takes this wire?
                // then it goes in - an import node's dataset into a train node
                const at = this.toStage(ev.clientX, ev.clientY);
                const target = this.nodeAt(at, node);
                const fit = target ? this.portFor(target, offers, at) : null;
                if (fit) {
                    this.events.fire('graph.connect', target.key, fit.port.name, fit.offer.source);
                    return;
                }

                // an RGB-D stream released over nothing: a points node for it
                if (out && out.offers[0]?.kind !== 'images') {
                    showContextMenu(doc, ev.clientX, ev.clientY, [{
                        label: 'points',
                        action: () => {
                            this.events.invoke('rgbd.addPoints', node.key)?.then?.((op: object) => {
                                if (op) this.positions.set(op, { x: at.x, y: at.y - NODE_H / 2 });
                            });
                        }
                    }]);
                    return;
                }
                if (target && mergesInto(target)) {
                    this.events.invoke('graph.merge', own, target.splat);
                    return;
                }

                const cameras = camerasOf(node.key);
                if (isDatasetInput(node.key) || cameras) {
                    // released over nothing: offer what a dataset can feed,
                    // created at the drop point and wired up. Photos go on
                    // to a resize, a crop, a pose or a train node; cameras
                    // to a transform node or a train node
                    const dataset = node.key;
                    const place = (op: object) => this.positions.set(op, { x: at.x, y: at.y - NODE_H / 2 });
                    const images = isDatasetInput(dataset) ? dataset : null;
                    showContextMenu(doc, ev.clientX, ev.clientY, [
                        ...(images ? [{
                            label: 'resize',
                            action: () => place(this.events.invoke('resize.addNode', images))
                        }, {
                            label: 'crop',
                            action: () => place(this.events.invoke('crop.addImageNode', images))
                        }, {
                            label: 'pose',
                            action: () => place(this.events.invoke('pose.addNode', images))
                        }] : []),
                        ...(cameras ? [{
                            label: 'transform',
                            action: () => this.events.fire('graph.addTransformNode', cameras)
                        }] : []),
                        {
                            label: 'train',
                            action: () => {
                                const op = this.events.invoke('training.addNode');
                                const port = images ? 'images' : 'cameras';
                                // the input it goes into lands under the pointer
                                this.positions.set(op, { x: at.x, y: at.y - portY({ ports: op.ports } as NodeModel, port) });
                                this.events.fire('graph.connect', op, port, images ?? cameras);
                            }
                        }
                    ]);
                    return;
                }

                // a light's, a primitive's or a camera's lane holds that
                // thing, not an object to edit: only a transform goes on it
                const placeable = placeableOf(node);
                if (placeable) {
                    showContextMenu(doc, ev.clientX, ev.clientY, [{
                        label: 'transform',
                        action: () => this.events.fire('graph.addTransformNode', placeable)
                    }]);
                    return;
                }

                // only an object's lane takes these
                const splat = node.splat instanceof Splat ? node.splat : null;
                const items: MenuEntry[] = splat ? [
                    {
                        label: 'select',
                        action: () => this.events.fire('graph.addSelectNode', splat)
                    },
                    {
                        label: 'colour',
                        action: () => this.events.fire('graph.addColourNode', splat)
                    },
                    {
                        label: 'crop',
                        action: () => this.events.fire('graph.addCropNode', splat)
                    },
                    {
                        label: 'transform',
                        action: () => this.events.fire('graph.addTransformNode', splat)
                    },
                    {
                        label: 'delete',
                        action: () => this.events.fire('graph.addDeleteNode', splat)
                    },
                    {
                        label: 'trim',
                        action: () => this.events.fire('graph.addTrimNode', splat)
                    },
                    {
                        label: 'retime',
                        action: () => this.events.fire('graph.addRetimeNode', splat)
                    },
                    {
                        label: 'loop',
                        action: () => this.events.fire('graph.addLoopNode', splat)
                    },
                    {
                        label: 'freeze frame',
                        action: () => this.events.fire('graph.addFreezeNode', splat)
                    },
                    {
                        label: 'time offset',
                        action: () => this.events.fire('graph.addOffsetNode', splat)
                    },
                    // transforming over time (motion-nodes.ts)
                    ...MOTION_NODES.map(([label, event]) => ({
                        label,
                        action: () => this.events.fire(event, splat)
                    })),
                    {
                        label: 'split',
                        action: () => this.events.fire('graph.addSplitNode', splat)
                    },
                    // the cleanup and look nodes
                    ...LOOK_NODES.map(n => ({
                        label: n.label,
                        action: () => this.events.fire('graph.addLookNode', n.kind, splat)
                    })),
                    {
                        label: 'merge',
                        action: () => this.events.fire('graph.addMergeNode', splat)
                    },
                    {
                        label: 'switch',
                        action: () => this.events.fire('graph.addSwitchNode', splat)
                    },
                    {
                        label: 'layer',
                        action: () => this.events.fire('graph.addLayerNode', splat)
                    },
                    {
                        label: 'instance',
                        action: () => this.events.fire('graph.addInstanceNode', splat)
                    },
                    {
                        label: 'cleanup',
                        action: () => this.events.fire('graph.addCleanupNode', splat)
                    },
                    {
                        label: 'decimate',
                        action: () => this.events.fire('graph.addDecimateNode', splat)
                    },
                    {
                        label: 'sh bands',
                        action: () => this.events.fire('graph.addShBandsNode', splat)
                    },
                    {
                        label: 'relight',
                        action: () => this.events.fire('graph.addRelightNode', splat)
                    },
                    {
                        label: 'debug view',
                        action: () => this.events.fire('graph.addDebugViewNode', splat)
                    },
                    ...selectionNodeItems(this.events, splat),
                    {
                        label: 'voxelise',
                        action: () => this.events.invoke('graph.voxelise', splat)
                    },
                    {
                        label: 'render passes',
                        action: () => this.events.fire('graph.addRenderPassesNode', splat)
                    },
                    {
                        label: 'viewer',
                        action: () => this.events.fire('graph.addViewerNode', splat)
                    },
                    {
                        label: 'cache',
                        action: () => this.events.fire('graph.addCacheNode', splat)
                    },
                    {
                        label: 'stats',
                        action: () => this.events.fire('graph.addStatsNode', splat)
                    },
                    {
                        label: 'output',
                        action: () => this.events.fire('graph.addOutputNode', splat)
                    }
                ] : [
                    { label: 'nothing attaches here', disabled: true, action: () => {} }
                ];
                showContextMenu(doc, ev.clientX, ev.clientY, items);
            };

            port.addEventListener('pointermove', move);
            port.addEventListener('pointerup', up);
            port.addEventListener('pointercancel', cancel);
            capturePointer(port, e.pointerId);
        });
    }

    /**
     * Drag to move, click to select.
     *
     * The two share a gesture, so a press only becomes a move once the pointer
     * has travelled far enough that it cannot have been meant as a click.
     */
    private bindNodeDrag(el: HTMLElement, node: NodeModel) {
        const THRESHOLD = 3;

        el.addEventListener('pointerdown', (e: PointerEvent) => {
            if (e.button !== 0) return;
            e.stopPropagation();
            el.focus?.();

            const startX = e.clientX;
            const startY = e.clientY;
            const extend = e.shiftKey || e.ctrlKey;

            // pressing an unselected node selects it, so a drag moves what you
            // pressed. Pressing one already in the selection leaves the group
            // alone, so a drag can move several at once.
            // Without a rebuild: a rebuild would replace this element, and
            // the drag and the click below are bound to it.
            if (!this.selection.has(node.key)) {
                this.setSelectionInPlace(extend ? [...this.selection, node.key] : [node.key]);
            } else if (extend) {
                this.setSelectionInPlace([...this.selection].filter(k => k !== node.key));
                return;
            }

            const moving = this.nodes.filter(n => this.selection.has(n.key));
            const origins = moving.map(n => ({ node: n, x: n.x, y: n.y }));
            let dragging = false;

            const move = (ev: PointerEvent) => {
                const dx = (ev.clientX - startX) / this.scale;
                const dy = (ev.clientY - startY) / this.scale;
                if (!dragging && Math.hypot(ev.clientX - startX, ev.clientY - startY) < THRESHOLD) return;
                dragging = true;

                origins.forEach(({ node: n, x, y }) => {
                    n.x = x + dx;
                    n.y = y + dy;
                    this.positions.set(n.key, { x: n.x, y: n.y });
                });
                // move the drawn nodes directly rather than rebuilding, so a
                // drag stays smooth; the edges are redrawn to follow
                this.repositionDrawn();
            };

            const finish = (ev: PointerEvent) => {
                el.removeEventListener('pointermove', move);
                // eslint-disable-next-line no-use-before-define
                el.removeEventListener('pointerup', up);
                el.removeEventListener('pointercancel', finish);
                releasePointer(el, ev.pointerId);
            };

            const up = (ev: PointerEvent) => {
                finish(ev);
                if (dragging) return;

                // A press on a node already in the selection kept the group, so
                // a drag could move all of it. Releasing without having dragged
                // means it was a click after all, which picks out just this one.
                if (!extend && this.selection.size > 1) this.setSelectionInPlace([node.key]);
                // a light node's lane is its light, which is selected as a
                // light rather than as an object; a primitive's likewise
                if (node.splat instanceof SceneLight) {
                    this.events.fire('light.select', node.splat);
                } else if (node.splat instanceof ScenePrimitive) {
                    this.events.fire('primitive.select', node.splat);
                } else if (node.splat) {
                    this.events.fire('selection', node.splat);
                }
            };

            // listeners before the capture: capturing can fail, and a drag that
            // never listens is worse than a drag that leaves the element
            el.addEventListener('pointermove', move);
            el.addEventListener('pointerup', up);
            el.addEventListener('pointercancel', finish);
            capturePointer(el, e.pointerId);
        });
    }

    /** Push current model positions into the DOM without a full rebuild. */
    private repositionDrawn() {
        [...this.stage.querySelectorAll('.gn-node')].forEach((el) => {
            const n = this.nodes[Number((el as HTMLElement).dataset.nodeKey)];
            if (!n) return;
            (el as HTMLElement).style.left = `${n.x}px`;
            (el as HTMLElement).style.top = `${n.y}px`;
        });
        this.drawEdges(this.currentEdges);
    }

    /** Redraw the connecting curves from the models' current positions. */
    private drawEdges(edges: EdgeModel[]) {
        this.currentEdges = edges;
        this.edges.replaceChildren();

        const width = Math.max(...this.nodes.map(n => n.x + NODE_W), 0) + PAD;
        const height = Math.max(...this.nodes.map(n => n.y + nodeH(n)), 0) + PAD;
        this.edges.setAttribute('width', `${width}`);
        this.edges.setAttribute('height', `${height}`);
        this.edges.setAttribute('viewBox', `0 0 ${width} ${height}`);

        edges.forEach(({ from, to, port, out }) => {
            // out of the right edge, into the left: the chain's input level
            // with the title, a named input at its own row
            const x1 = from.x + NODE_W;
            const y1 = from.y + outY(from, out);
            const x2 = to.x;
            const y2 = to.y + (port ? portY(to, port) : NODE_H / 2);
            // the bend keeps a backwards edge from cutting straight through the
            // node it comes out of, once things have been dragged around
            const bend = Math.max(24, Math.abs(x2 - x1) * 0.5);

            const path = document.createElementNS(SVG_NS, 'path');
            path.setAttribute('d', `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`);
            const classes = ['gn-edge'];
            if (!to.applied) classes.push('gn-pending');
            if (to.bypassed || from.bypassed) classes.push('gn-edge-bypassed');
            path.setAttribute('class', classes.join(' '));
            this.edges.appendChild(path);
        });
    }

    /**
     * Merging by name, beside dropping one object's wire on another. One
     * entry each rather than a submenu, because a scene with enough objects
     * to need one is not the case this is for.
     */
    private mergeItems(splat: Splat | null): MenuEntry[] {
        if (!splat) return [];
        const others = ((this.events.invoke('scene.allSplats') ?? []) as Splat[])
        .filter(s => s !== splat && s.visible);
        if (!others.length) return [];

        return [
            'separator',
            ...others.map(other => ({
                label: `merge with ${other.name ?? 'object'}`,
                action: () => {
                    this.events.invoke('graph.merge', splat, other);
                }
            }))
        ];
    }

    /** The "add" half of the graph's context menu, shared by node and canvas. */
    private addItems(): MenuEntry[] {
        const splat = this.events.invoke('selection') as Splat;
        return [
            {
                // an import node is a loaded object, so adding one is the load.
                // Always available - it is how the graph gets its first object,
                // and everything else needs one to hang off.
                label: 'add import node',
                action: () => this.events.invoke('scene.import')
            },
            {
                // folder mode: dataset folders, photo sets and file piles alike
                label: 'add import node (folder)',
                action: () => this.events.invoke('scene.importFolder')
            },
            {
                // training is the other way an object enters the graph: the
                // node arrives pending, and its face in the node pane runs it
                label: 'add training node',
                action: () => this.events.invoke('training.addNode')
            },
            {
                // an RGB-D recording's pixels into gaussians, wired by hand:
                // rgb, depth and cameras from an RGB-D import node
                label: 'add points node',
                action: () => this.events.invoke('rgbd.addPoints')
            },
            {
                // the capture's nodes, wired by hand: poses for photos,
                // photos shrunk or cropped before they are posed
                label: 'add pose node',
                action: () => this.events.invoke('pose.addNode')
            },
            {
                label: 'add resize node',
                action: () => this.events.invoke('resize.addNode')
            },
            {
                // a crop of the photos (2d mode); a crop of an object's
                // gaussians is added from its wire
                label: 'add crop node',
                action: () => this.events.invoke('crop.addImageNode')
            },
            {
                // the camera node shapes the picture rather than the objects,
                // so it needs nothing selected
                label: 'add camera node',
                action: () => this.events.invoke('camera.addNode')
            },
            {
                // a light lights whatever is there, so like the camera it
                // needs nothing selected. What glows in the capture, or a
                // primitive's surface, is wired into its source input.
                label: 'add light node',
                action: () => this.events.invoke('light.addNode')
            },
            // a shape for other nodes to take in; it needs nothing selected
            ...(['box', 'sphere', 'cylinder'] as const).map(kind => ({
                label: `add ${kind} node`,
                action: () => this.events.invoke('primitive.addNode', kind)
            })),
            {
                label: 'add select node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addSelectNode')
            },
            ...selectionNodeAddItems(this.events, splat),
            {
                label: 'add colour node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addColourNode')
            },
            {
                label: 'add crop node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addCropNode')
            },
            {
                // the object moved, turned and scaled, by numbers
                label: 'add transform node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addTransformNode')
            },
            {
                // removes what the select nodes above it selected, or the rest
                label: 'add delete node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addDeleteNode')
            },
            {
                // a 4D model's sequence cut to a range of its frames
                label: 'add trim node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addTrimNode')
            },
            {
                // a 4D model's sequence faster, slower or backwards
                label: 'add retime node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addRetimeNode')
            },
            {
                // a 4D model's sequence repeated, or there and back
                label: 'add loop node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addLoopNode')
            },
            {
                // a 4D model held at one of its frames
                label: 'add freeze frame node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addFreezeNode')
            },
            {
                // a 4D model's sequence moved along the timeline
                label: 'add time offset node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addOffsetNode')
            },
            // transforming over time (motion-nodes.ts)
            ...MOTION_NODES.map(([label, event]) => ({
                label: `add ${label} node`,
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire(event)
            })),
            {
                // what the select nodes above selected, as an object of its own
                label: 'add split node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addSplitNode')
            },
            // the cleanup and look nodes
            ...LOOK_NODES.map(n => ({
                label: `add ${n.label} node`,
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addLookNode', n.kind)
            })),
            {
                // the selected object and every other one shown, as one
                label: 'add merge node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addMergeNode')
            },
            {
                // one of the selected object and the others shown at a time
                label: 'add switch node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addSwitchNode')
            },
            {
                // the branch as a layer of the layer list
                label: 'add layer node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addLayerNode')
            },
            {
                // copies of the object elsewhere, its data shared
                label: 'add instance node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addInstanceNode')
            },
            {
                label: 'add cleanup node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addCleanupNode')
            },
            {
                label: 'add decimate node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addDecimateNode')
            },
            {
                label: 'add sh bands node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addShBandsNode')
            },
            {
                // shadows, occlusion and de-light for this object; one per
                // object, so asking again opens the one it has
                label: 'add relight node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addRelightNode')
            },
            {
                // the object false-coloured by a channel of its data
                label: 'add debug view node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addDebugViewNode')
            },
            {
                // beauty, alpha, depth, velocity and matte sequences for a compositor
                label: 'add render passes node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addRenderPassesNode')
            },
            {
                // the stream at this point in the viewport, without moving the end of the chain
                label: 'add viewer node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addViewerNode')
            },
            {
                // keeps what the nodes above it resolved, per frame
                label: 'add cache node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addCacheNode')
            },
            {
                // count, still and moving, memory, bounds, change per frame
                label: 'add stats node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addStatsNode')
            },
            {
                label: 'add output node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.fire('graph.addOutputNode')
            },
            {
                label: 'add voxelise node',
                disabled: !splat,
                hint: splat ? undefined : 'no object',
                action: () => this.events.invoke('graph.voxelise')
            },
            ...this.mergeItems(splat)
        ];
    }
}

export { GraphPanel };
