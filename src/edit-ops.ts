import { Asset, Color, Mat4, Quat, Vec3 } from 'playcanvas';

import { AnimTrack } from './anim-track';
import { BoxShape } from './box-shape';
import { findOutliersAsync } from './cleanup-worker';
import { GradeParams, gradeMatrix } from './color-grade';
import { MergeOp } from './combine-ops';
import { Element } from './element';
import { composeGrades, toGrade } from './grade-palette';
import { IndexRanges } from './index-ranges';
import { Pivot } from './pivot';
import type { Environment } from './relight/environment';
import type { RelightSettings } from './relight/relighter';
import { Scene } from './scene';
import { SceneCamera } from './scene-camera';
import { SceneLight } from './scene-light';
import { PrimitivePose, ScenePrimitive } from './scene-primitive';
import type { SelectionNodeOp } from './select-nodes';
import { SelectQuery, ShapeQuery, resolveHits } from './select-query';
import { SphereShape } from './sphere-shape';
import { Splat, type SplatMotion } from './splat';
import type { DebugView } from './splat-debug';
import { State } from './splat-state';
import { sameRows, selectedRows } from './split';
import { FreezeMap, LoopMap, LoopMode, OffsetMap, OffsetOutside, RetimeMap, TimeMap, TrimMap, timeSpan } from './time-map';
import { Transform } from './transform';
import { Voxels } from './voxels';

interface EditOp {
    name: string;
    do(): void | Promise<void>;
    undo(): void | Promise<void>;
    destroy?(): void;
    /**
     * Skip this op when the history is replayed, without removing it.
     *
     * The history walks past a bypassed op rather than applying it, so the
     * cursor still counts it and everything downstream re-resolves as though
     * the edit had not been made. Toggling it winds the history back first -
     * see EditHistory.setBypassed - because an op that is already applied has
     * to be reversed while it can still reverse itself.
     */
    bypassed?: boolean;
}

/**
 * What can be wired into a node's named input: an object's gaussians, the
 * gaussians a select node picked, a primitive, or a training dataset.
 */
// a capture's photos (or a posed dataset carrying its cameras), and the
// cameras a pose node found for them; an RGB-D recording's depth frames,
// its confidence maps and its cameras (intrinsics, and poses where it has
// them), which go into a points node and nowhere else
type SourceKind = 'object' | 'selection' | 'primitive' | 'images' | 'cameras' | 'depth' | 'confidence' | 'rgbd-cameras';

/**
 * A named input on a node, besides the object's own chain: what it is
 * called, what it takes, and what is wired into it now - the op or object
 * that feeds it, or null. The graph draws one port per entry and wires a
 * dropped connection to the first that takes what was dragged.
 */
interface PortSpec {
    name: string;
    label: string;
    accepts: SourceKind[];
    source: object | null;
    /** which of the source's named outputs the wire comes out of, for a node with several */
    sourcePort?: string;
}

/**
 * A named output, for a node that hands on several things at once (an
 * RGB-D import node: rgb, depth, cameras, confidence). The graph draws one
 * port per entry; a wire dragged out of it carries that one kind.
 */
interface OutputSpec {
    name: string;
    label: string;
    kind: SourceKind;
}

const enum BitOp {
    SET,
    CLEAR,
    TOGGLE
}

/**
 * Sets, clears or toggles a state bit over a set of splats.
 *
 * The set is resolved lazily. These ops describe themselves relative to the
 * state they run against - "delete what is selected", "select what this sphere
 * catches" - so resolving at construction froze an answer to a question that
 * had not been asked yet. Deferring it to `do()` is what lets an edit earlier
 * in the history change and everything after it still mean what it says.
 *
 * The resolved ranges are kept afterwards, because `undo` has to reverse
 * exactly what `do` applied, not what the same question would answer now.
 * `invalidate()` drops them so the next `do()` asks again.
 */
class StateOp {
    /** set by each subclass; declared here so the base satisfies EditOp */
    name: string;
    splat: Splat;
    mask: number;
    op: BitOp;
    updateFlags: number;

    // protected so a subclass whose resolver needs to read its own fields can
    // install it after super() has run
    protected resolver: (splat: Splat) => IndexRanges | Promise<IndexRanges>;
    private ranges: IndexRanges = null;

    constructor(
        splat: Splat,
        resolver: (splat: Splat) => IndexRanges | Promise<IndexRanges>,
        mask: number,
        op: BitOp,
        updateFlags = State.selected
    ) {
        this.splat = splat;
        this.resolver = resolver;
        this.mask = mask;
        this.op = op;
        this.updateFlags = updateFlags;
    }

    /**
     * How many splats this op last applied to, or -1 if it has not run.
     *
     * Read from what was resolved rather than recomputed, so it says what the
     * op actually did rather than what it would do now.
     */
    get affected(): number {
        if (!this.ranges) return -1;
        let n = 0;
        this.ranges.forEach(() => n++);
        return n;
    }

    /** Resolve now and keep the answer - for callers that must know the set up front. */
    resolveNow(): IndexRanges {
        if (!this.ranges) {
            const resolved = this.resolver(this.splat);
            if (resolved instanceof Promise) {
                throw new Error('resolveNow called on an op that resolves asynchronously');
            }
            this.ranges = resolved;
        }
        return this.ranges;
    }

    /** Forget the resolved set so the next do() recomputes it. */
    invalidate() {
        this.ranges = null;
    }

    /** What the op last applied to, or null if it has not run. */
    get resolved(): IndexRanges | null {
        return this.ranges;
    }

    /**
     * Take a set resolved in an earlier session as this op's own. A project
     * stores what each node applied to, and the node applies that again
     * rather than asking: the data it would ask is the data as later edits
     * left it. It asks again as soon as it is invalidated, like any other.
     */
    restore(ranges: IndexRanges) {
        this.ranges = ranges;
    }

    private apply(op: BitOp) {
        const { state } = this.splat;
        const { mask, ranges } = this;

        switch (op) {
            case BitOp.SET:
                state.setBits(ranges, mask);
                break;
            case BitOp.CLEAR:
                state.clearBits(ranges, mask);
                break;
            case BitOp.TOGGLE:
                state.toggleBits(ranges, mask);
                break;
        }
    }

    async do() {
        if (!this.ranges) {
            this.ranges = await this.resolver(this.splat);
        }
        this.apply(this.op);
        await this.splat.updateState(this.updateFlags);
    }

    async undo() {
        // nothing resolved means nothing was applied, so there is nothing to
        // reverse. Without this an invalidated op would hand a null set to the
        // bit operations rather than simply doing nothing.
        if (!this.ranges) return;

        const undoOp = this.op === BitOp.TOGGLE ? BitOp.TOGGLE :
            this.op === BitOp.SET ? BitOp.CLEAR : BitOp.SET;
        this.apply(undoOp);
        await this.splat.updateState(this.updateFlags);
    }

    destroy() {
        this.splat = null;
        this.ranges = null;
        this.resolver = null;
    }
}

// Each of these is a predicate over the state as it stands when the op runs.
// Wrapping it in a closure rather than evaluating it here is the whole point:
// the question is asked at do() time, so it answers about the state the op
// actually lands on.
const overState = (pred: (state: Uint8Array, i: number) => boolean) => {
    return (splat: Splat) => {
        const state = splat.splatData.getProp('state') as Uint8Array;
        return IndexRanges.fromPredicate(splat.splatData.numSplats, i => pred(state, i));
    };
};

class SelectAllOp extends StateOp {
    name = 'selectAll';

    constructor(splat: Splat) {
        super(splat, overState((state, i) => state[i] === 0), State.selected, BitOp.SET);
    }
}

class SelectNoneOp extends StateOp {
    name = 'selectNone';

    constructor(splat: Splat) {
        super(splat, overState((state, i) => state[i] === State.selected), State.selected, BitOp.CLEAR);
    }
}

class SelectInvertOp extends StateOp {
    name = 'selectInvert';

    constructor(splat: Splat) {
        super(splat, overState((state, i) => (state[i] & (State.locked | State.deleted)) === 0), State.selected, BitOp.TOGGLE);
    }
}

type SelectMode = 'add' | 'remove' | 'set' | 'intersect';

/**
 * Combine a hit set with the current selection state.
 *
 * `mode` semantics:
 *   add       — select valid splats that are hit and currently unselected
 *   remove    — deselect valid splats that are hit and currently selected
 *   set       — make selection match the hit set (toggle valid splats whose
 *               current selection state differs from it). NOT a replace — the
 *               underlying BitOp is TOGGLE on the rows where selection and hit
 *               disagree, which leaves locked/deleted bits untouched.
 *   intersect — keep only splats currently selected AND hit (clear the selected
 *               bit on selected splats that are not hit).
 */
const combineWithState = (splat: Splat, mode: SelectMode, isHit: (i: number) => boolean) => {
    const splatData = splat.splatData;
    const state = splatData.getProp('state') as Uint8Array;

    // single rule applied uniformly: only valid (clean or selected) splats are
    // considered. consolidates the locked/deleted guard in one place so each
    // producer doesn't have to remember it for the 'set' (toggle) path.
    const valid = (i: number) => state[i] === 0 || state[i] === State.selected;

    const preds: Record<SelectMode, (i: number) => boolean> = {
        add: (i: number) => valid(i) && isHit(i) && state[i] === 0,
        remove: (i: number) => valid(i) && isHit(i) && state[i] === State.selected,
        set: (i: number) => valid(i) && ((state[i] === State.selected) !== isHit(i)),
        intersect: (i: number) => valid(i) && state[i] === State.selected && !isHit(i)
    };

    return IndexRanges.fromPredicate(splatData.numSplats, preds[mode]);
};

/**
 * One gesture inside a selection: what was drawn, and how it combined.
 *
 * `time` is the time a 4D model showed when it was drawn. A query means what
 * it caught then - a lasso over a moving figure catches it where it was - so
 * a replay resolves it at that time, not at whatever frame is shown now.
 * Absent (a still model, or a step from before it was kept), the time shown.
 */
type SelectStep = { mode: SelectMode; query: SelectQuery; time?: number };

// give the steps of a 4D model's selection that have no time the one shown
const stampTime = (splat: Splat, steps: SelectStep[]) => {
    if (!splat.motion) return steps;
    return steps.map(s => (s.time === undefined ? { ...s, time: splat.motionTime } : s));
};

/**
 * A primitive wired into a select node's mesh input: the gaussians inside it,
 * combined by its mode.
 *
 * The node selects with the shape as it was when the primitive last settled,
 * kept here, not with the live primitive. A primitive is moved by edits later
 * in the history than the node, and replaying the node winds those back
 * first - so read live, the shape would be wherever the replay had wound it
 * to. The editor takes a new copy whenever the primitive settles somewhere
 * else, and replays the node with it. Null while the primitive is out of the
 * scene - its node undone or bypassed - when the input is skipped, as if
 * nothing were wired in.
 */
type SelectMesh = {
    source: ScenePrimitive;
    mode: SelectMode;
    used: ShapeQuery | null;
};

/**
 * A selection node.
 *
 * It holds a list of steps rather than a single query, because refining a
 * selection - drawing, then shift-drawing to extend, then ctrl-drawing to trim
 * - is one act of selecting, not three edits. Each gesture adds a step to the
 * node being worked on, so the graph gains a node when you decide it should,
 * not every time the selection moves.
 *
 * However many steps it has, the op means one thing: "the selection is this
 * afterwards". The steps are folded into a desired set, starting from whatever
 * was selected before the op, and applied as a difference against it. So the
 * bit operation is always a toggle, and add/remove/intersect live inside the
 * fold rather than in how the result is written.
 */
class SelectOp extends StateOp {
    name = 'selectOp';

    steps: SelectStep[];
    /** a box, sphere or cylinder wired into the node, taken ahead of the steps */
    mesh: SelectMesh | null = null;
    /** the time a 4D model showed when the node was made; the mesh input is resolved at it */
    time: number | undefined;
    /**
     * What is selected once the node has run, for a light that glows with
     * it: a new set each time it runs, so a light can tell it has changed.
     */
    result: IndexRanges | null = null;

    constructor(splat: Splat, steps: SelectStep[]) {
        // TOGGLE, always: the op states the result, not the gesture
        super(splat, null, State.selected, BitOp.TOGGLE);
        this.steps = stampTime(splat, steps);
        this.time = splat.motion ? splat.motionTime : undefined;

        // reads this.steps rather than the constructor argument, so editing the
        // list changes what the next resolve asks
        this.resolver = async (s: Splat) => {
            const numSplats = s.splatData.numSplats;
            const state = s.splatData.getProp('state') as Uint8Array;

            // start from the selection as it stands going in, so a first step
            // of 'add' extends what was there rather than replacing it
            const desired = new Uint8Array(numSplats);
            for (let i = 0; i < numSplats; ++i) {
                desired[i] = (state[i] & State.selected) ? 1 : 0;
            }

            // the wired shape goes first, so the node's own gestures refine
            // what it caught - drawn with shift, a lasso adds to the sphere
            const steps = this.mesh?.used ? [{ mode: this.mesh.mode, query: this.mesh.used, time: this.time }, ...this.steps] : this.steps;

            for (const step of steps) {
                // one pass per step, ascending, which is what a hit predicate
                // requires - each step gets a fresh one
                const isHit = await resolveHits(s, step.query, step.time);
                for (let i = 0; i < numSplats; ++i) {
                    const hit = isHit(i);
                    switch (step.mode) {
                        case 'set': desired[i] = hit ? 1 : 0; break;
                        case 'add': if (hit) desired[i] = 1; break;
                        case 'remove': if (hit) desired[i] = 0; break;
                        case 'intersect': if (!hit) desired[i] = 0; break;
                    }
                }
            }

            // what is selected afterwards: only a gaussian neither hidden
            // nor deleted can be
            this.result = IndexRanges.fromPredicate(numSplats, i => desired[i] === 1 && (state[i] & (State.locked | State.deleted)) === 0);

            return combineWithState(s, 'set', i => desired[i] === 1);
        };
    }

    /** the mesh input, as a named input on the node */
    get ports(): PortSpec[] {
        return [{ name: 'mesh', label: 'mesh', accepts: ['primitive'], source: this.mesh?.source ?? null }];
    }

    /** The last gesture, which is what the node is labelled by. */
    get query(): SelectQuery | null {
        return this.steps.length ? this.steps[this.steps.length - 1].query : null;
    }

    get mode(): SelectMode {
        return this.steps.length ? this.steps[this.steps.length - 1].mode : 'set';
    }

    /**
     * Fold a gesture in.
     *
     * A 'set' says what the selection is outright, so everything before it in
     * this node no longer contributes and is dropped - refining a fresh
     * selection leaves one step, not a pile of them.
     */
    addStep(step: SelectStep) {
        [step] = stampTime(this.splat, [step]);
        this.steps = step.mode === 'set' ? [step] : [...this.steps, step];
        this.invalidate();
    }

    setSteps(steps: SelectStep[]) {
        this.steps = stampTime(this.splat, steps);
        this.invalidate();
    }
}

class HideSelectionOp extends StateOp {
    name = 'hideSelection';

    constructor(splat: Splat) {
        super(splat, overState((state, i) => state[i] === State.selected), State.locked, BitOp.SET, State.locked);
    }
}

class UnhideAllOp extends StateOp {
    name = 'unhideAll';

    constructor(splat: Splat) {
        super(splat, overState((state, i) => (state[i] & (State.locked | State.deleted)) === State.locked), State.locked, BitOp.CLEAR, State.locked);
    }
}

class DeleteSelectionOp extends StateOp {
    name = 'deleteSelection';

    constructor(splat: Splat) {
        super(splat, overState((state, i) => state[i] === State.selected), State.deleted, BitOp.SET, State.deleted);
    }
}

class ResetOp extends StateOp {
    name = 'reset';

    constructor(splat: Splat) {
        super(splat, overState((state, i) => (state[i] & State.deleted) !== 0), State.deleted, BitOp.CLEAR, State.deleted);
    }
}

// op for modifying a splat transform
class EntityTransformOp {
    name = 'entityTransform';
    splat: Splat;
    oldt: Transform;
    newt: Transform;

    // whether do() has run yet
    private ran = false;

    constructor(options: { splat: Splat, oldt: Transform, newt: Transform }) {
        this.splat = options.splat;
        this.oldt = options.oldt;
        this.newt = options.newt;
    }

    do() {
        // what undo goes back to is whatever this lands on now; the
        // constructor's value stands only for a first application that the
        // gizmo already made. After an earlier node is removed or moved the
        // two differ, and undo has to return to the former.
        const { entity } = this.splat;
        const now = new Transform(entity.getLocalPosition(), entity.getLocalRotation(), entity.getLocalScale());
        // The first time, an object already standing at the target is that
        // application: where it came from is the constructor's value, and
        // reading it here would make undo go nowhere.
        if (this.ran || !now.equals(this.newt)) {
            this.oldt = now;
        }
        this.ran = true;
        this.splat.move(this.newt.position, this.newt.rotation, this.newt.scale);
    }

    undo() {
        this.splat.move(this.oldt.position, this.oldt.rotation, this.oldt.scale);
    }

    destroy() {
        this.splat = null;
        this.oldt = null;
        this.newt = null;
    }
}

/**
 * A transform on top of another: the node's matrix times the placement it
 * lands on, read back as position, rotation and scale. The scale is the
 * length of each of the object's own axes afterwards, so a node that
 * stretches the world's Y stretches whichever axis of the object points
 * that way - a z-up 4D model stands on a turn of its own. An uneven scale
 * across a turn that is not a quarter one would shear, which an object's
 * placement cannot hold; the nearest placement without it is what comes out.
 */
const composeTransform = (delta: Mat4, base: Transform): Transform => {
    const m = new Mat4().setTRS(base.position, base.rotation, base.scale);
    m.mul2(delta, m);

    const d = m.data;
    const axes = [0, 4, 8].map(o => new Vec3(d[o], d[o + 1], d[o + 2]));
    const scale = new Vec3(axes[0].length(), axes[1].length(), axes[2].length());
    // a mirror: the axes come out left-handed, and one of them takes the sign
    if (new Vec3().cross(axes[0], axes[1]).dot(axes[2]) < 0) {
        scale.x = -scale.x;
    }
    const r = new Mat4();
    [scale.x, scale.y, scale.z].forEach((s, k) => {
        const inv = s ? 1 / s : 0;
        r.data[k * 4] = axes[k].x * inv;
        r.data[k * 4 + 1] = axes[k].y * inv;
        r.data[k * 4 + 2] = axes[k].z * inv;
    });

    return new Transform(m.getTranslation(), new Quat().setFromMat4(r), scale);
};

/**
 * What a transform node can stand on: anything with a position and a
 * turn. An object, a light, a primitive, a camera object, or the cameras a
 * pose node found - which carry their placement themselves (`placement`),
 * the frame its cameras and points are taken into on their way to the
 * viewport and the trainer.
 */
type PlacedCameras = { placement: Transform, output: object };
type TransformSubject = Splat | SceneLight | ScenePrimitive | SceneCamera | PlacedCameras;

/** where a subject stands now, in whatever shape it keeps that in */
type SubjectPose = Transform | { position: Vec3, target: Vec3 } | PrimitivePose;

const poseOfSubject = (subject: TransformSubject): SubjectPose => {
    if (subject instanceof Splat) {
        const { entity } = subject;
        return new Transform(entity.getLocalPosition(), entity.getLocalRotation(), entity.getLocalScale());
    }
    if (subject instanceof SceneLight || subject instanceof SceneCamera) {
        return { position: subject.position.clone(), target: subject.target.clone() };
    }
    if (subject instanceof ScenePrimitive) return subject.getPose();
    return subject.placement.clone();
};

const setSubjectPose = (subject: TransformSubject, pose: SubjectPose) => {
    if (subject instanceof Splat) {
        const t = pose as Transform;
        subject.move(t.position, t.rotation, t.scale);
    } else if (subject instanceof SceneLight || subject instanceof SceneCamera) {
        const { position, target } = pose as { position: Vec3, target: Vec3 };
        subject.setPose({ position, target });
    } else if (subject instanceof ScenePrimitive) {
        subject.setPose(pose as PrimitivePose);
    } else {
        subject.placement.copy(pose as Transform);
    }
};

/**
 * A pose moved by a matrix: an object's placement composed with it, a
 * light's or a camera's position and aim point carried along, a
 * primitive's position, turn and size like an object's.
 */
const movedPose = (subject: TransformSubject, matrix: Mat4, pose: SubjectPose): SubjectPose => {
    if (subject instanceof SceneLight || subject instanceof SceneCamera) {
        const { position, target } = pose as { position: Vec3, target: Vec3 };
        return { position: matrix.transformPoint(position, new Vec3()), target: matrix.transformPoint(target, new Vec3()) };
    }
    if (subject instanceof ScenePrimitive) {
        const p = pose as PrimitivePose;
        const t = composeTransform(matrix, new Transform(p.position, p.rotation, p.size));
        // a mirror has no size of its own to go in
        return { position: t.position, rotation: t.rotation, size: new Vec3(Math.abs(t.scale.x), Math.abs(t.scale.y), Math.abs(t.scale.z)) };
    }
    return composeTransform(matrix, pose as Transform);
};

/**
 * A transform node: the object moved, turned and scaled by what the node
 * holds, on top of wherever it stood.
 *
 * EntityTransformOp says where the object ends up, which is what a gizmo
 * drag knows. This one says what is done to it, so it can be added before
 * there is anything to say, several of them add up in the order of the
 * chain, and it keeps what the object came with - a 4D model's turn onto
 * the engine's up axis is a rotation of the object like any other, and a
 * node that set the placement outright would take it away.
 *
 * It stands on anything with a position and a turn (TransformSubject): on
 * a light or a camera object it carries the position and the aim point
 * along, on a pose node's cameras the whole set and its points. `splat`
 * is the subject when that is an object, so what asks after an object's
 * nodes finds only those.
 *
 * The transform is about the scene's origin, in the scene's axes.
 */
class TransformNodeOp {
    name = 'transformNode';
    subject: TransformSubject;
    splat: Splat | null;
    /** what the node adds; named as EntityTransformOp names its target, so the node pane edits both the same way */
    newt: Transform;
    /** the rotation as it was typed, in degrees: read back from the quaternion, 200 would come back as -160 */
    euler: Vec3;
    bypassed?: boolean;

    // the pose this landed on, while it is applied
    private oldt: SubjectPose | null = null;

    constructor(subject: TransformSubject, position = new Vec3(), euler = new Vec3(), scale = new Vec3(1, 1, 1)) {
        this.subject = subject;
        this.splat = subject instanceof Splat ? subject : null;
        this.euler = euler.clone();
        this.newt = new Transform(position, new Quat().setFromEulerAngles(euler.x, euler.y, euler.z), scale);
    }

    get applied() {
        return this.oldt !== null;
    }

    get identity() {
        return this.newt.equalsApprox(new Transform());
    }

    setRotation(x: number, y: number, z: number) {
        this.euler.set(x, y, z);
        this.newt.rotation.setFromEulerAngles(x, y, z);
    }

    reset() {
        this.newt.set(Vec3.ZERO, Quat.IDENTITY, Vec3.ONE);
        this.euler.set(0, 0, 0);
    }

    /** the node's own matrix */
    get matrix() {
        return new Mat4().setTRS(this.newt.position, this.newt.rotation, this.newt.scale);
    }

    /** where a placement goes under this node */
    over(base: Transform) {
        return composeTransform(this.matrix, base);
    }

    /**
     * The placement that, with these nodes applied to it in order, gives
     * `final` - what a project stores, so the nodes can be put back on top
     * of it. Null when no placement does: see composeTransform.
     */
    static baseOf(final: Transform, nodes: TransformNodeOp[]): Transform | null {
        // a scale of nothing cannot be taken back out
        if (nodes.some(n => n.newt.scale.x * n.newt.scale.y * n.newt.scale.z === 0)) {
            return null;
        }
        const inverse = new Mat4();
        nodes.forEach(node => inverse.mul2(node.matrix, inverse));
        inverse.invert();

        const base = composeTransform(inverse, final);
        const back = nodes.reduce((t, node) => node.over(t), base);
        const size = Math.max(1, final.position.length());
        // a quaternion and its negative are the same rotation
        const turned = Math.abs(back.rotation.dot(final.rotation));
        const same = back.position.distance(final.position) < 1e-4 * size &&
            turned > 1 - 1e-6 &&
            back.scale.distance(final.scale) < 1e-4 * Math.max(1, final.scale.length());
        return same ? base : null;
    }

    do() {
        this.oldt = poseOfSubject(this.subject);
        setSubjectPose(this.subject, movedPose(this.subject, this.matrix, this.oldt));
    }

    /**
     * Show the node as it now stands without replaying it: for a field being
     * dragged. Only right while nothing after this node places the subject.
     */
    preview() {
        if (!this.oldt) return;
        setSubjectPose(this.subject, movedPose(this.subject, this.matrix, this.oldt));
    }

    undo() {
        if (!this.oldt) return;
        setSubjectPose(this.subject, this.oldt);
        this.oldt = null;
    }

    destroy() {
        this.subject = null;
        this.splat = null;
        this.oldt = null;
    }
}

/**
 * A delete node: removes the gaussians the select nodes above it leave
 * selected, or all the others.
 *
 * What the Delete key adds says the same thing once and has no settings.
 * This one is put in from the graph and can be turned round: set to
 * `unselected` it keeps the selection and removes the rest. Like the scoped
 * colour node it reads the selection when it applies, not when it was made,
 * so a select node above it can change and the delete follows.
 *
 * With nothing selected it removes nothing, whichever way it is set: the
 * rest of nothing is the whole object, and a node just added should not
 * empty it.
 */
type DeleteWhat = 'selected' | 'unselected';

class DeleteNodeOp extends StateOp {
    name = 'deleteNode';

    what: DeleteWhat;

    /** how many gaussians were selected when it last resolved, or -1 */
    selectedIn = -1;

    constructor(splat: Splat, what: DeleteWhat = 'selected') {
        super(splat, null, State.deleted, BitOp.SET, State.deleted);
        this.what = what;

        this.resolver = (s: Splat) => {
            const state = s.splatData.getProp('state') as Uint8Array;
            const n = s.splatData.numSplats;

            let selected = 0;
            for (let i = 0; i < n; ++i) {
                if (state[i] === State.selected) selected++;
            }
            this.selectedIn = selected;
            if (!selected) return IndexRanges.fromPredicate(0, () => false);

            // hidden gaussians are neither: they are out of reach of an edit
            const doomed = this.what === 'selected' ? State.selected : 0;
            return IndexRanges.fromPredicate(n, i => state[i] === doomed);
        };
    }

    /** what the graph writes under the node's title */
    get sourceLabel() {
        return this.what;
    }

    setWhat(what: DeleteWhat) {
        this.what = what;
        this.invalidate();
    }
}

/**
 * A time node: changes which frame of a 4D model a frame of the timeline
 * shows.
 *
 * The node holds a map (time-map.ts) and puts it on the object while it is
 * applied. The object keeps the maps of its time nodes in the order of its
 * chain and sends every timeline frame through them (Splat.showFrame), so
 * several compose in that order, and undoing or bypassing one takes its
 * map off again and leaves the mapping as it is without it. Nothing of the
 * model's data changes.
 *
 * Only a 4D model played on the GPU has a time to map. On a 3D model the
 * node is carried and does nothing.
 */
type TimeNodeSettings = {
    kind: 'trim' | 'retime' | 'loop' | 'freeze' | 'offset';
    in?: number;
    /** null: to the end */
    out?: number | null;
    speed?: number;
    reverse?: boolean;
    mode?: LoopMode;
    count?: number;
    frame?: number;
    frames?: number;
    outside?: OffsetOutside;
    bypassed?: boolean;
};

class TimeOp {
    name: string;
    splat: Splat;
    map: TimeMap;
    bypassed?: boolean;

    constructor(splat: Splat, map: TimeMap) {
        this.splat = splat;
        this.map = map;
    }

    /** what a project has to keep of the node: its kind and what was set on it */
    get settings(): TimeNodeSettings {
        return null;
    }

    /** whether the object has a time for the node to change */
    get moving() {
        return !!this.splat.motion;
    }

    get applied() {
        return this.splat.timeMaps.includes(this.map);
    }

    /** How long the sequence the node is given is, in frames; -1 while it is not applied. */
    get framesIn() {
        const at = this.splat.timeMaps.indexOf(this.map);
        return at < 0 || !this.moving ? -1 : timeSpan(this.splat.timeMaps.slice(0, at), this.splat.motionFrames);
    }

    /** And how long the one it leaves is. */
    get framesOut() {
        const at = this.splat.timeMaps.indexOf(this.map);
        return at < 0 || !this.moving ? -1 : timeSpan(this.splat.timeMaps.slice(0, at + 1), this.splat.motionFrames);
    }

    do() {
        this.splat.timeMaps.push(this.map);
        this.splat.retime();
    }

    undo() {
        const at = this.splat.timeMaps.indexOf(this.map);
        if (at < 0) return;
        this.splat.timeMaps.splice(at, 1);
        this.splat.retime();
    }

    destroy() {
        this.splat = null;
    }
}

/**
 * Trim: the object's sequence becomes frames in..out of what it was. The
 * frames are counted in the sequence the node is given, so after a retime
 * above it they are frames of the retimed sequence.
 */
class TrimOp extends TimeOp {
    name = 'trimNode';
    declare map: TrimMap;

    constructor(splat: Splat, inFrame = 0, outFrame = Infinity) {
        super(splat, new TrimMap(inFrame, outFrame));
    }

    /** the range as it holds now, or as it was typed while there is nothing to hold it against */
    get range() {
        const frames = this.framesIn;
        return frames > 0 ? this.map.range(frames) : [this.map.in, this.map.out];
    }

    /** what the graph writes under the node's title */
    get sourceLabel() {
        const [a, b] = this.range;
        return Number.isFinite(b) ? `${a} - ${b}` : `${a} -`;
    }

    get settings(): TimeNodeSettings {
        return { kind: 'trim', in: this.map.in, out: Number.isFinite(this.map.out) ? this.map.out : null };
    }
}

/**
 * Retime: the sequence faster or slower, and forwards or backwards. The
 * model is still drawn at one of its own times, so its gaussians are where
 * they were trained to be at that time and fade as they did: what a
 * velocity or a lifetime comes to per timeline frame follows from the
 * mapping, and nothing is stored twice that could disagree.
 */
class RetimeOp extends TimeOp {
    name = 'retimeNode';
    declare map: RetimeMap;

    constructor(splat: Splat, speed = 1, reverse = false) {
        super(splat, new RetimeMap(speed, reverse));
    }

    /** what the graph writes under the node's title */
    get sourceLabel() {
        return `${+this.map.factor.toFixed(3)}x${this.map.reverse ? ' reversed' : ''}`;
    }

    get settings(): TimeNodeSettings {
        return { kind: 'retime', speed: this.map.factor, reverse: this.map.reverse };
    }
}

/**
 * Loop: the sequence several times over, or there and back again that many
 * times (ping-pong, which shows neither end twice in a row so it joins up
 * with itself). Set to none it passes the sequence through.
 */
class LoopOp extends TimeOp {
    name = 'loopNode';
    declare map: LoopMap;

    constructor(splat: Splat, mode: LoopMode = 'loop', count = 2) {
        super(splat, new LoopMap(mode, count));
    }

    /** what the graph writes under the node's title */
    get sourceLabel() {
        if (this.map.mode === 'none') return 'none';
        return `${this.map.mode === 'pingpong' ? 'ping-pong' : 'loop'} x${this.map.repeats}`;
    }

    get settings(): TimeNodeSettings {
        return { kind: 'loop', mode: this.map.mode, count: this.map.repeats };
    }
}

/**
 * Freeze frame: the object shows one frame of its sequence for the whole
 * timeline - a 4D model drawn as a still. Its data stays a 4D model's, so
 * taking the node off has it moving again.
 */
class FreezeOp extends TimeOp {
    name = 'freezeNode';
    declare map: FreezeMap;

    constructor(splat: Splat, frame = 0) {
        super(splat, new FreezeMap(frame));
    }

    /** what the graph writes under the node's title */
    get sourceLabel() {
        return `frame ${Math.round(this.map.frame) || 0}`;
    }

    get settings(): TimeNodeSettings {
        return { kind: 'freeze', frame: Math.round(this.map.frame) || 0 };
    }
}

/**
 * Time offset: the object's sequence starts that many frames later on the
 * timeline, or earlier. Where the timeline is outside the sequence - before
 * a later start, or after the end - the object is hidden, or holds the
 * nearest frame it has.
 */
class OffsetOp extends TimeOp {
    name = 'offsetNode';
    declare map: OffsetMap;

    constructor(splat: Splat, frames = 0, outside: OffsetOutside = 'hide') {
        super(splat, new OffsetMap(frames, outside));
    }

    /** what the graph writes under the node's title */
    get sourceLabel() {
        const n = this.map.shift;
        return `${n < 0 ? '' : '+'}${n}, ${this.map.outside}`;
    }

    get settings(): TimeNodeSettings {
        return { kind: 'offset', frames: this.map.shift, outside: this.map.outside };
    }
}

/** A time node of the kind and with the settings stored, for an object. */
const timeNodeFrom = (splat: Splat, stored: TimeNodeSettings): TimeOp | null => {
    switch (stored?.kind) {
        case 'trim': return new TrimOp(splat, stored.in ?? 0, stored.out ?? Infinity);
        case 'retime': return new RetimeOp(splat, stored.speed ?? 1, !!stored.reverse);
        case 'loop': return new LoopOp(splat, stored.mode ?? 'loop', stored.count ?? 2);
        case 'freeze': return new FreezeOp(splat, stored.frame ?? 0);
        case 'offset': return new OffsetOp(splat, stored.frames ?? 0, stored.outside ?? 'hide');
        default: return null;
    }
};

const mat = new Mat4();

// op for modifying a subset of individual splats
class SplatsTransformOp {
    name = 'splatsTransform';

    splat: Splat;
    transform: Mat4;
    paletteMap: Map<number, number>;

    constructor(options: { splat: Splat, transform: Mat4, paletteMap: Map<number, number> }) {
        this.splat = options.splat;
        this.transform = options.transform;
        this.paletteMap = options.paletteMap;
    }

    async do() {
        const { splat, transform } = this;
        const state = splat.splatData.getProp('state') as Uint8Array;
        const indices = splat.transformTexture.lock() as Uint16Array;
        const { transformPalette } = splat;

        // The slots are worked out against the selection as it stands now,
        // the way ScopedColorOp does it. The map the gizmo built belongs to
        // the selection and palette of the moment it was made; replayed after
        // an earlier edit changed either, it would send gaussians to slots
        // that do not hold their earlier transform.
        const olds: number[] = [];
        const seen = new Set<number>();
        for (let i = 0; i < state.length; ++i) {
            if (state[i] === State.selected && !seen.has(indices[i])) {
                seen.add(indices[i]);
                olds.push(indices[i]);
            }
        }
        const first = transformPalette.alloc(olds.length);
        const paletteMap = new Map<number, number>();
        olds.forEach((old, k) => paletteMap.set(old, first + k));
        this.paletteMap = paletteMap;

        // update splat transform palette indices
        for (let i = 0; i < state.length; ++i) {
            if (state[i] === State.selected) {
                indices[i] = paletteMap.get(indices[i]);
            }
        }

        splat.transformTexture.unlock();

        // update transform palette
        paletteMap.forEach((newIdx, oldIdx) => {
            transformPalette.getTransform(oldIdx, mat);
            mat.mul2(transform, mat);
            transformPalette.setTransform(newIdx, mat);
        });

        await splat.updatePositions();
    }

    async undo() {
        const { splat, paletteMap } = this;
        const indices = splat.transformTexture.lock() as Uint16Array;

        // invert the palette map
        const inverseMap = new Map<number, number>();
        paletteMap.forEach((newIdx, oldIdx) => {
            inverseMap.set(newIdx, oldIdx);
        });

        // Restore by slot rather than by selection: what has to go back is
        // exactly what was moved, and the selection may have changed since.
        // The slots are the newest allocations, so nothing later uses them.
        for (let i = 0; i < indices.length; ++i) {
            const back = inverseMap.get(indices[i]);
            if (back !== undefined) indices[i] = back;
        }

        splat.transformTexture.unlock();

        splat.transformPalette.free(paletteMap.size);

        await splat.updatePositions();
    }

    destroy() {
        this.splat = null;
        this.transform = null;
        this.paletteMap = null;
    }
}

class PlacePivotOp {
    name = 'setPivot';
    pivot: Pivot;
    oldt: Transform;
    newt: Transform;

    constructor(options: { pivot: Pivot, oldt: Transform, newt: Transform }) {
        this.pivot = options.pivot;
        this.oldt = options.oldt;
        this.newt = options.newt;
    }

    do() {
        this.pivot.place(this.newt);
    }

    undo() {
        this.pivot.place(this.oldt);
    }
}

// op for setting a splat's user-defined local frame (the origin and rotation
// the transform gizmos and panel use in local coordinate space)
class SetLocalFrameOp {
    name = 'setLocalFrame';
    splat: Splat;
    oldOrigin: Vec3;
    oldFrame: Quat;
    newOrigin: Vec3;
    newFrame: Quat;

    constructor(options: { splat: Splat, oldOrigin: Vec3, oldFrame: Quat, newOrigin: Vec3, newFrame: Quat }) {
        this.splat = options.splat;
        this.oldOrigin = options.oldOrigin;
        this.oldFrame = options.oldFrame;
        this.newOrigin = options.newOrigin;
        this.newFrame = options.newFrame;
    }

    do() {
        this.splat.setLocalFrame(this.newOrigin, this.newFrame);
    }

    undo() {
        this.splat.setLocalFrame(this.oldOrigin, this.oldFrame);
    }

    destroy() {
        this.splat = null;
        this.oldOrigin = null;
        this.oldFrame = null;
        this.newOrigin = null;
        this.newFrame = null;
    }
}

type ShapeTransformState = {
    position: Vec3;
    rotation?: Quat;
    lens?: Vec3;        // box lengths
    radius?: number;    // sphere radius
};

// moves/rotates/resizes a box/sphere selection volume
class ShapeTransformOp {
    name = 'shapeTransform';
    shape: BoxShape | SphereShape;
    oldState: ShapeTransformState;
    newState: ShapeTransformState;

    constructor(options: { shape: BoxShape | SphereShape, oldState: ShapeTransformState, newState: ShapeTransformState }) {
        this.shape = options.shape;
        this.oldState = options.oldState;
        this.newState = options.newState;
    }

    apply(state: ShapeTransformState) {
        const { shape } = this;
        shape.pivot.setPosition(state.position);
        if (state.rotation) {
            shape.pivot.setRotation(state.rotation);
        }
        if (shape instanceof BoxShape && state.lens) {
            // the length setters refresh the bound with the new transform
            shape.lenX = state.lens.x;
            shape.lenY = state.lens.y;
            shape.lenZ = state.lens.z;
        } else if (shape instanceof SphereShape && state.radius !== undefined) {
            // the radius setter refreshes the bound with the new transform
            shape.radius = state.radius;
        } else {
            shape.moved();
        }

        // refresh the owning tool's ui. shape ops are purged from history when
        // the tool deactivates, so the shape is normally in the scene here; the
        // guard covers the brief window where an already-queued undo/redo runs
        // after a synchronous deactivate.
        shape.scene?.events.fire('shapeSelection.changed', shape);
    }

    do() {
        this.apply(this.newState);
    }

    undo() {
        this.apply(this.oldState);
    }
}

type ColorAdjustment = {
    tintClr?: Color
    temperature?: number,
    saturation?: number,
    exposure?: number,
    brightness?: number,
    blackPoint?: number,
    whitePoint?: number,
    transparency?: number
};

class SetSplatColorAdjustmentOp {
    name = 'setSplatColor';
    splat: Splat;

    newState: ColorAdjustment;
    oldState: ColorAdjustment;

    /**
     * What the panel showed when the change it hands over began. oldState
     * is read again each time the op applies, and the panel applies it at
     * every step of a drag, so by the end it is one step back and not the
     * start. Whoever has to tell what a gesture changed reads this.
     */
    from?: ColorAdjustment;

    constructor(options: { splat: Splat, oldState: ColorAdjustment, newState: ColorAdjustment }) {
        const { splat, oldState, newState } = options;
        this.splat = splat;
        this.oldState = oldState;
        this.newState = newState;
    }

    do() {
        const { splat } = this;
        // undo returns to what this lands on, read now rather than kept from
        // when the op was made - an earlier node removed or moved since then
        // changes what that was. The constructor's value covers a first
        // application the panel already made.
        this.oldState = {
            tintClr: splat.tintClr.clone(),
            temperature: splat.temperature,
            saturation: splat.saturation,
            exposure: splat.exposure,
            brightness: splat.brightness,
            blackPoint: splat.blackPoint,
            whitePoint: splat.whitePoint,
            transparency: splat.transparency
        };
        const { tintClr, temperature, saturation, exposure, brightness, blackPoint, whitePoint, transparency } = this.newState;
        if (tintClr) splat.tintClr = tintClr;
        if (temperature !== null) splat.temperature = temperature;
        if (saturation !== null) splat.saturation = saturation;
        if (exposure !== null) splat.exposure = exposure;
        if (brightness !== null) splat.brightness = brightness;
        if (blackPoint !== null) splat.blackPoint = blackPoint;
        if (whitePoint !== null) splat.whitePoint = whitePoint;
        if (transparency !== null) splat.transparency = transparency;
    }

    undo() {
        const { splat } = this;
        const { tintClr, temperature, saturation, exposure, brightness, blackPoint, whitePoint, transparency } = this.oldState;
        if (tintClr) splat.tintClr = tintClr;
        if (temperature !== null) splat.temperature = temperature;
        if (saturation !== null) splat.saturation = saturation;
        if (exposure !== null) splat.exposure = exposure;
        if (brightness !== null) splat.brightness = brightness;
        if (blackPoint !== null) splat.blackPoint = blackPoint;
        if (whitePoint !== null) splat.whitePoint = whitePoint;
        if (transparency !== null) splat.transparency = transparency;
    }
}

/**
 * A colour grade over the selected gaussians rather than the whole object.
 *
 * Works the way SplatsTransformOp does, and for the same reason. The gaussians
 * being graded may already sit on different palette slots - an earlier colour
 * node put some of them there - so rather than one new slot there is one per
 * distinct slot found, each holding that slot's grade composed with this
 * node's. The map from old slot to new is what undo runs backwards.
 *
 * The selection is read when the op applies, not when it was made, so a
 * selection node above this one can change and the grade follows.
 */
class ScopedColorOp {
    name = 'scopedColor';

    splat: Splat;
    grade: GradeParams;

    /** old palette slot -> the slot holding it composed with this grade */
    private paletteMap: Map<number, number> = null;

    constructor(splat: Splat, grade: GradeParams) {
        this.splat = splat;
        this.grade = grade;
    }

    setGrade(grade: GradeParams) {
        this.grade = grade;
    }

    /** How many gaussians the last application covered, or -1. */
    get affected(): number {
        if (!this.paletteMap) return -1;
        const state = this.splat.splatData.getProp('state') as Uint8Array;
        let n = 0;
        for (let i = 0; i < state.length; ++i) {
            if ((state[i] & State.selected) !== 0) n++;
        }
        return n;
    }

    do() {
        const { splat } = this;
        const state = splat.splatData.getProp('state') as Uint8Array;
        const numSplats = splat.splatData.numSplats;
        const indices = splat.gradeTexture.lock() as Uint16Array;
        const palette = splat.gradePalette;

        const mine = toGrade(gradeMatrix(this.grade));
        const map = new Map<number, number>();

        // which slots the selection currently sits on
        for (let i = 0; i < numSplats; ++i) {
            if ((state[i] & State.selected) === 0) continue;
            if (!map.has(indices[i])) map.set(indices[i], -1);
        }

        // one new slot per old one, holding the two grades composed
        [...map.keys()].forEach((old) => {
            const slot = palette.alloc();
            palette.setGrade(slot, composeGrades(palette.getGrade(old), mine));
            map.set(old, slot);
        });

        for (let i = 0; i < numSplats; ++i) {
            if ((state[i] & State.selected) === 0) continue;
            indices[i] = map.get(indices[i]);
        }

        splat.gradeTexture.unlock();
        this.paletteMap = map;
        splat.scene.forceRender = true;
    }

    undo() {
        if (!this.paletteMap) return;

        const { splat } = this;
        const indices = splat.gradeTexture.lock() as Uint16Array;

        // Reverse by slot rather than by selection: what has to be put back is
        // exactly what was moved, and the selection may have changed since.
        const inverse = new Map<number, number>();
        this.paletteMap.forEach((slot, old) => inverse.set(slot, old));

        for (let i = 0; i < indices.length; ++i) {
            const back = inverse.get(indices[i]);
            if (back !== undefined) indices[i] = back;
        }

        splat.gradeTexture.unlock();
        // the slots were the most recent allocations, so this is a plain pop
        splat.gradePalette.free(this.paletteMap.size);
        this.paletteMap = null;
        splat.scene.forceRender = true;
    }

    destroy() {
        this.splat = null;
        this.paletteMap = null;
    }
}

// Snapshot-based undo/redo for animation track edits.
// Captures the full track state before and after a mutation.
class AnimTrackEditOp {
    name: string;
    track: AnimTrack;
    before: unknown;
    after: unknown;

    constructor(name: string, track: AnimTrack, before: unknown, after: unknown) {
        this.name = name;
        this.track = track;
        this.before = before;
        this.after = after;
    }

    do() {
        this.track.restore(this.after);
    }

    undo() {
        this.track.restore(this.before);
    }
}

class MultiOp {
    name = 'multiOp';
    ops: EditOp[];

    constructor(ops: EditOp[]) {
        this.ops = ops;
    }

    async do() {
        for (const op of this.ops) {
            await op.do();
        }
    }

    async undo() {
        for (const op of this.ops) {
            await op.undo();
        }
    }
}

class AddSplatOp {
    name = 'addSplat';
    scene: Scene;
    splat: Splat;

    constructor(scene: Scene, splat: Splat) {
        this.scene = scene;
        this.splat = splat;
    }

    async do() {
        await this.scene.add(this.splat);
    }

    undo() {
        this.scene.remove(this.splat);
    }

    destroy() {
        this.splat.destroy();
    }
}

/**
 * Import nodes deleted from the graph, as one step of the history.
 *
 * An import node is not an op - it stands for an object (or an audio
 * file's track) that was loaded rather than made - so deleting one cannot
 * take an op out of the history. This op takes the thing out of the scene
 * instead, and undo puts it back. The nodes on the object's chain stay in
 * the history, applied to the object while it is out, and the graph does
 * not draw them: with nothing left to act on they went with it, and undo
 * brings them back as they were. A capture's import node (a DatasetOp) is
 * an op, but it is deleted the same way, so it comes back the same way:
 * hidden, with the resize, crop and pose nodes it fed left standing,
 * unwired, unless they were selected with it (`hidden`).
 *
 * What it removes is in `gone`; the graph, the project save and anything
 * else that walks the history leaves those out while it is applied.
 */
class RemoveImportOp {
    name = 'removeImport';

    scene: Scene;
    /** objects and audio files' tracks (scene elements), and capture import ops */
    targets: object[];
    /** nodes deleted with them that are not on an object's chain: a capture's chain */
    hidden: EditOp[];
    bypassed?: boolean;

    private destroyed = false;

    constructor(scene: Scene, targets: object[], hidden: EditOp[] = []) {
        this.scene = scene;
        this.targets = targets;
        this.hidden = hidden;
    }

    /** everything it takes out, for whoever leaves it out */
    get gone(): object[] {
        return [...this.targets, ...this.hidden];
    }

    private get elements() {
        return this.targets.filter(t => t instanceof Element) as Element[];
    }

    do() {
        this.elements.forEach(e => this.scene.remove(e));
    }

    async undo() {
        for (const e of this.elements) {
            await this.scene.add(e);
        }
    }

    // the history is letting go of it while what it removed is still out:
    // nothing will put that back
    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.elements.forEach(e => !e.scene && e.destroy());
    }
}

type CropAspect = 'free' | '1:1' | '4:3' | '3:2' | '16:9' | '9:16';

/**
 * A 2D crop: how much comes off each side, in percent of the image or in
 * pixels, and an aspect the rest is cut down to, centred in what the
 * margins leave.
 */
type ImageCropSettings = {
    left: number;
    top: number;
    right: number;
    bottom: number;
    /** what the four sides are in */
    unit: '%' | 'px';
    /** width : height of what is kept; free keeps what the margins leave */
    aspect: CropAspect;
    /** JPEG quality of the images it crops, 0..1 */
    quality: number;
};

const CROP_ASPECTS: CropAspect[] = ['free', '1:1', '4:3', '3:2', '16:9', '9:16'];

const defaultImageCropSettings = (): ImageCropSettings => ({ left: 0, top: 0, right: 0, bottom: 0, unit: '%', aspect: 'free', quality: 0.92 });

/**
 * Crop settings from anything: a project's (one from before the units and
 * the aspect has percent and no aspect), a face's partial change.
 */
const imageCropFrom = (given: any, base: ImageCropSettings = defaultImageCropSettings()): ImageCropSettings => {
    const g = given ?? {};
    const unit = g.unit === 'px' || g.unit === '%' ? g.unit : base.unit;
    const side = (v: unknown, old: number) => {
        const n = v === null || v === undefined || v === '' ? NaN : Number(v);
        if (!Number.isFinite(n)) return old;
        return unit === '%' ? Math.min(45, Math.max(0, n)) : Math.round(Math.min(16384, Math.max(0, n)));
    };
    const quality = Number(g.quality);
    return {
        left: side(g.left, base.left),
        top: side(g.top, base.top),
        right: side(g.right, base.right),
        bottom: side(g.bottom, base.bottom),
        unit,
        aspect: CROP_ASPECTS.includes(g.aspect) ? g.aspect : base.aspect,
        quality: g.quality !== undefined && Number.isFinite(quality) ? Math.min(1, Math.max(0.1, quality)) : base.quality
    };
};

/**
 * The part of a w × h image a crop keeps, as [x, y, width, height] in
 * whole pixels: the margins first, then the aspect, centred. At least 16
 * pixels each way are kept, so a crop never empties an image.
 */
const cropRect = (c: ImageCropSettings, w: number, h: number): [number, number, number, number] => {
    const MIN = Math.min(16, w, h);
    const px = (v: number, of: number) => (c.unit === '%' ? of * v / 100 : v);
    let x = Math.round(px(c.left, w));
    let y = Math.round(px(c.top, h));
    let cw = w - x - Math.round(px(c.right, w));
    let ch = h - y - Math.round(px(c.bottom, h));
    if (cw < MIN) {
        x = Math.max(0, Math.min(x, w - MIN));
        cw = MIN;
    }
    if (ch < MIN) {
        y = Math.max(0, Math.min(y, h - MIN));
        ch = MIN;
    }
    if (c.aspect !== 'free') {
        const [aw, ah] = c.aspect.split(':').map(Number);
        const a = aw / ah;
        if (cw / ch > a) {
            const nw = Math.max(1, Math.round(ch * a));
            x += Math.floor((cw - nw) / 2);
            cw = nw;
        } else {
            const nh = Math.max(1, Math.round(cw / a));
            y += Math.floor((ch - nh) / 2);
            ch = nh;
        }
    }
    return [x, y, cw, ch];
};

/** What an image node did: how many images, and the sizes before and after. */
type ImageSummary = {
    images: number;
    /** how many it changed; the rest went through untouched */
    resized: number;
    /** the most common size going in and coming out */
    from: [number, number];
    to: [number, number];
    /** the input was not photos (a video, a posed dataset): handed on as it is */
    passed?: 'video' | 'dataset';
};

/**
 * What a node working on the photos of a capture holds: a resize node, or
 * a crop node in 2d mode. Each takes the dataset an import node or another
 * image node hands on, and hands on its own; src/training/image-nodes.ts
 * does the work.
 */
interface ImageNode {
    inputs?: DatasetHandle[];
    output?: DatasetHandle;
    /** the import or image node feeding it */
    datasetOp?: DatasetInput;
    /** the input's source, or the photos changed; null while it works */
    source: unknown | null;
    /** what `source` was made from, so an unchanged input is not done again */
    madeFrom: { source: unknown, key: string } | null;
    summary?: ImageSummary;
    /** progress while it works, or what went wrong */
    status?: string;
    counts?: DatasetCounts;
    readonly sourceName: string;
}

/** the graph's second line for an image node: what it did */
const imageNodeLabel = (node: ImageNode) => {
    if (node.status) return node.status;
    if (!node.datasetOp) return 'no dataset';
    const s = node.summary;
    if (!s) return node.sourceName;
    if (s.passed) return `${node.sourceName} · as it is`;
    return s.resized ?
        `${s.images} images · ${s.from[0]}×${s.from[1]} → ${s.to[0]}×${s.to[1]}` :
        `${s.images} images · as they are`;
};

const trainableOf = (source: unknown) => {
    const kind = (source as { kind?: string } | null)?.kind;
    return kind === 'bytes' || kind === 'directory' || kind === 'url' ? source : undefined;
};

/**
 * Delete everything outside a volume - or inside it.
 *
 * Composable from a shape select, an invert and a delete, which is three nodes
 * for one idea. As a single node it is also re-runnable: the volume is a
 * parameter, so moving or resizing it re-evaluates rather than leaving the
 * first crop baked in.
 *
 * A crop only ever adds to what is deleted. Splats an earlier node removed stay
 * removed, so widening a crop does not resurrect them - that is the earlier
 * node's business, and bypassing it is how you take it back.
 *
 * The same node crops photos too: in '2d' mode it sits on a dataset wire
 * (after an import or a resize node, before a pose node) rather than on an
 * object, owns no object, and cuts the same margins off every photo - see
 * src/training/image-nodes.ts. Which mode a node is in follows from what it
 * was made on; a crop on an object is 'volume', as every crop was before.
 */
class CropOp extends StateOp implements ImageNode {
    name = 'crop';

    mode: 'volume' | '2d';
    shape: 'box' | 'sphere';
    transform: Mat4;
    keepInside: boolean;

    // 2d mode only; left undefined on a volume crop, so the graph and the
    // history see a volume crop exactly as before
    inputs?: DatasetHandle[];
    output?: DatasetHandle;
    datasetOp?: DatasetInput;
    imageCrop?: ImageCropSettings;
    source: unknown | null = null;
    madeFrom: { source: unknown, key: string } | null = null;
    summary?: ImageSummary;
    status?: string;
    counts?: DatasetCounts;

    constructor(splat: Splat, shape: 'box' | 'sphere', transform: Mat4, keepInside = true) {
        super(splat, null, State.deleted, BitOp.SET, State.deleted);
        this.mode = 'volume';
        this.shape = shape;
        this.transform = transform;
        this.keepInside = keepInside;

        this.resolver = async (s: Splat) => {
            // a crop acts on the whole of a 4D model, not on the frame shown:
            // each gaussian is kept or cut by where it is at its own centre
            const isHit = await resolveHits(s, { kind: this.shape, transform: this.transform }, null);
            const state = s.splatData.getProp('state') as Uint8Array;
            return IndexRanges.fromPredicate(s.splatData.numSplats, (i) => {
                const inside = isHit(i);
                const keep = this.keepInside ? inside : !inside;
                return !keep && (state[i] & State.deleted) === 0;
            });
        };
    }

    /** A crop of the photos on a dataset wire: no object, nothing deleted. */
    static image(settings: ImageCropSettings = defaultImageCropSettings()) {
        const op = new CropOp(null, 'box', new Mat4(), true);
        op.mode = '2d';
        op.imageCrop = settings;
        op.inputs = [];
        op.output = { name: 'cropped', dataset: true };
        return op;
    }

    get sourceName(): string {
        return this.datasetOp?.sourceName ?? 'no dataset';
    }

    get awaitingPoses(): boolean | undefined {
        return this.datasetOp?.awaitingPoses;
    }

    /** a 2d crop's second line in the graph; a volume crop has none */
    get sourceLabel(): string | undefined {
        return this.mode === '2d' ? imageNodeLabel(this) : undefined;
    }

    get trainSource(): unknown {
        return this.mode === '2d' ? trainableOf(this.source) : undefined;
    }

    get ports(): PortSpec[] | undefined {
        return this.mode === '2d' ? [{ name: 'images', label: 'images', accepts: ['images'], source: this.datasetOp ?? null }] : undefined;
    }

    /** what its output carries, named on the node */
    get outputLabel(): string | undefined {
        return this.mode === '2d' ? 'images' : undefined;
    }

    async do() {
        if (this.mode === 'volume') await super.do();
    }

    async undo() {
        if (this.mode === 'volume') await super.undo();
    }

    /** Change the volume and forget what the old one caught. */
    setVolume(shape: 'box' | 'sphere', transform: Mat4, keepInside: boolean) {
        this.shape = shape;
        this.transform = transform;
        this.keepInside = keepInside;
        this.invalidate();
    }

    destroy() {
        super.destroy();
        this.transform = null;
        this.source = null;
        this.madeFrom = null;
        this.datasetOp = undefined;
    }
}

/**
 * Cap how many spherical-harmonic bands an object carries.
 *
 * The single biggest lever on file size, and previewable: dropping bands is
 * visible in the viewport straight away rather than only at export. Stored as
 * a limit rather than by truncating the data, so it stays reversible and the
 * bands come back if the node is bypassed.
 */
/**
 * A relight node: this object is relit, with these settings. It sits in the
 * object's own chain and changes nothing in its data. Applied, it hands the
 * object its settings, which the relighter reads every frame; undone or
 * bypassed, it takes them back, and lights then only add to the object's
 * captured light, unshadowed. One per object.
 */
class RelightOp {
    name = 'relight';
    splat: Splat;
    settings: RelightSettings;
    bypassed?: boolean;

    constructor(splat: Splat, settings: RelightSettings) {
        this.splat = splat;
        this.settings = settings;
    }

    /** what the graph writes under the node's title */
    get sourceLabel() {
        const { resolution, delight } = this.settings;
        return delight > 0 ? `grid ${resolution}, de-light ${delight}` : `grid ${resolution}`;
    }

    do() {
        this.splat.relight = this.settings;
    }

    undo() {
        if (this.splat.relight === this.settings) {
            this.splat.relight = null;
        }
    }
}

class SetShBandsOp {
    name = 'setShBands';
    splat: Splat;
    oldBands: number;
    newBands: number;

    constructor(splat: Splat, bands: number) {
        this.splat = splat;
        this.oldBands = splat.shBandLimit;
        this.newBands = bands;
    }

    do() {
        // what undo returns to is read when this applies, not when it was made
        this.oldBands = this.splat.shBandLimit;
        this.splat.shBandLimit = this.newBands;
    }

    undo() {
        this.splat.shBandLimit = this.oldBands;
    }

    destroy() {
        this.splat = null;
    }
}

/**
 * A debug view node: the object is drawn false-coloured by one channel of
 * its data - velocity, lifetime, opacity and so on - instead of by its
 * colour.
 *
 * Applied, it hands the object its view; undone or bypassed, it takes it
 * back. Nothing in the data changes, but the node has a place in the
 * object's colour chain: from it on the false colour is the object's
 * colour. Colour nodes after it grade the false colour, and an output node
 * after it writes it; the ones before it grade and write the object's own,
 * which the node sets aside while it is applied (Splat.addDebugView).
 * Training and relighting work from the object's own colour either way. An
 * object can carry several, and the last one applied is the one drawn.
 */
class DebugViewOp {
    name = 'debugView';
    splat: Splat;
    view: DebugView;
    bypassed?: boolean;

    constructor(splat: Splat, view: DebugView) {
        this.splat = splat;
        this.view = view;
    }

    /** what the graph writes under the node's title */
    get sourceLabel() {
        return this.view.channel.replace(/[A-Z]/g, c => ` ${c.toLowerCase()}`);
    }

    do() {
        this.splat.addDebugView(this.view);
    }

    undo() {
        this.splat.removeDebugView(this.view);
    }
}

/**
 * Group gaussians into blocks of space: a grid of BLOCKS_ALONG cells on the
 * longest side of the box they fill, trimmed half a percent off each end of
 * each axis so a few floaters do not decide the blocks for everyone else.
 * Only blocks something falls in are returned. SplatQ (arXiv 2610.13503)
 * gives each block a quota for the same reason this does.
 */
const BLOCKS_ALONG = 16;

const spatialBlocks = (data: any, live: number[]): number[][] | null => {
    const px = data.getProp('x') as Float32Array;
    const py = data.getProp('y') as Float32Array;
    const pz = data.getProp('z') as Float32Array;
    if (!px || !py || !pz || live.length === 0) return null;

    const trimmed = (v: Float32Array) => {
        const step = Math.max(1, Math.floor(live.length / 65536));
        const vals: number[] = [];
        for (let m = 0; m < live.length; m += step) vals.push(v[live[m]]);
        vals.sort((a, b) => a - b);
        const cut = Math.floor(vals.length * 0.005);
        return [vals[cut], vals[vals.length - 1 - cut]];
    };
    const [x0, x1] = trimmed(px);
    const [y0, y1] = trimmed(py);
    const [z0, z1] = trimmed(pz);
    const size = Math.max(x1 - x0, y1 - y0, z1 - z0) / BLOCKS_ALONG || 1;
    const along = (lo: number, hi: number) => Math.max(1, Math.ceil((hi - lo) / size));
    const nx = along(x0, x1), ny = along(y0, y1), nz = along(z0, z1);
    const cell = (v: number, lo: number, count: number) => Math.max(0, Math.min(count - 1, Math.floor((v - lo) / size)));

    const blocks = new Map<number, number[]>();
    for (const i of live) {
        const key = (cell(pz[i], z0, nz) * ny + cell(py[i], y0, ny)) * nx + cell(px[i], x0, nx);
        const b = blocks.get(key);
        if (b) b.push(i); else blocks.set(key, [i]);
    }
    return [...blocks.values()];
};

/**
 * Drop the least important gaussians until only a fraction remain.
 *
 * Importance is opacity times footprint: a large transparent blob and a tiny
 * opaque speck both contribute little, and the product says so. Ranking rather
 * than thresholding, because a threshold that suits one capture suits no other
 * - "keep 40%" transfers between scenes in a way "alpha above 0.03" does not.
 *
 * On a TGH sequence the ranking uses the frame's `importance` column instead,
 * the same measure taken once per 4D primitive, because the conditioned
 * opacity and scales change from frame to frame and would drop a different
 * set each time.
 *
 * Like a crop, this only ever adds to what is deleted.
 */
class DecimateOp extends StateOp {
    name = 'decimate';

    /** how much to keep, 0..1 */
    fraction: number;

    /** keep the fraction in every region of space, rather than overall */
    spread: boolean;

    constructor(splat: Splat, fraction: number, spread = false) {
        super(splat, null, State.deleted, BitOp.SET, State.deleted);
        this.fraction = fraction;
        this.spread = spread;

        this.resolver = (s: Splat) => {
            const data = s.splatData;
            const n = data.numSplats;
            const state = data.getProp('state') as Uint8Array;
            const opacity = data.getProp('opacity') as Float32Array;
            const sx = data.getProp('scale_0') as Float32Array;
            const sy = data.getProp('scale_1') as Float32Array;
            const sz = data.getProp('scale_2') as Float32Array;

            // candidates are what is still here; anything already deleted is
            // not ours to rank or to resurrect
            const live: number[] = [];
            for (let i = 0; i < n; ++i) {
                if ((state[i] & State.deleted) === 0) live.push(i);
            }

            const keep = Math.max(0, Math.min(live.length, Math.round(live.length * this.fraction)));
            const drop = live.length - keep;
            if (drop <= 0) return IndexRanges.fromPredicate(0, () => false);

            // A sequence frame may carry a score that holds still over time.
            // Ranked on it, the dropped set is the same in every frame that
            // shares the same gaussians, so the sequence does not shimmer.
            const stable = data.getProp('importance') as Float32Array;

            // scales are stored as logs, so the exponentials are the radii and
            // their product stands in for volume
            const importance = stable ? (i: number) => stable[i] : (i: number) => {
                const alpha = opacity ? 1 / (1 + Math.exp(-opacity[i])) : 1;
                const vol = (sx && sy && sz) ?
                    Math.exp(sx[i]) * Math.exp(sy[i]) * Math.exp(sz[i]) : 1;
                return alpha * vol;
            };

            const doomed = new Uint8Array(n);
            const dropLowest = (ids: number[], count: number) => {
                // partial ordering would do, but the counts here are small
                // enough that a sort is simpler to be sure of
                const ranked = ids.slice().sort((a, b) => importance(a) - importance(b));
                for (let k = 0; k < count; ++k) doomed[ranked[k]] = 1;
            };

            const blocks = this.spread ? spatialBlocks(data, live) : null;
            if (!blocks) {
                dropLowest(live, drop);
                return IndexRanges.fromPredicate(n, i => doomed[i] === 1);
            }

            // Every block keeps its share of the budget, so a region of
            // small, faint gaussians is thinned as much as one of large
            // bright ones rather than emptied for them. Shares are rounded
            // by largest remainder, so the total kept is exactly `keep`.
            const shares = blocks.map(b => b.length * keep / live.length);
            const quota = shares.map(Math.floor);
            let left = keep - quota.reduce((a, q) => a + q, 0);
            shares
            .map((share, b) => ({ b, rest: share - quota[b] }))
            .sort((x, y) => y.rest - x.rest)
            .forEach(({ b }) => {
                if (left > 0) {
                    quota[b]++;
                    left--;
                }
            });
            blocks.forEach((ids, b) => dropLowest(ids, ids.length - quota[b]));

            return IndexRanges.fromPredicate(n, i => doomed[i] === 1);
        };
    }

    setFraction(fraction: number) {
        this.fraction = fraction;
        this.invalidate();
    }

    setSpread(spread: boolean) {
        this.spread = spread;
        this.invalidate();
    }
}

/**
 * Statistical outlier removal - the floaters a capture leaves behind.
 *
 * For each gaussian, the mean distance to its `neighbours` nearest others; a
 * gaussian is an outlier when that mean sits further than `deviations` standard
 * deviations above the average. Floaters are exactly the points with no close
 * company, so the measure finds them without anyone having to lasso.
 *
 * Neighbours are found through a uniform grid sized so that cells hold a
 * handful of points each. That makes the search local instead of comparing
 * everything with everything, which at these counts is the difference between
 * a moment and never.
 *
 * The search runs in a worker (see cleanup-worker.ts), so a million-point
 * capture keeps the editor responsive while it is judged.
 *
 * Like a crop, this only ever adds to what is deleted.
 */
class CleanupOp extends StateOp {
    name = 'cleanup';

    neighbours: number;
    deviations: number;

    constructor(splat: Splat, neighbours = 16, deviations = 1.5) {
        super(splat, null, State.deleted, BitOp.SET, State.deleted);
        this.neighbours = neighbours;
        this.deviations = deviations;

        this.resolver = async (s: Splat) => {
            const data = s.splatData;
            const n = data.numSplats;
            const state = data.getProp('state') as Uint8Array;
            const px = data.getProp('x') as Float32Array;
            const py = data.getProp('y') as Float32Array;
            const pz = data.getProp('z') as Float32Array;
            if (!px || !py || !pz) return IndexRanges.fromPredicate(0, () => false);

            // what is still here; anything already deleted is not ours to
            // judge or to resurrect
            const live = new Uint8Array(n);
            for (let i = 0; i < n; ++i) {
                live[i] = (state[i] & State.deleted) === 0 ? 1 : 0;
            }

            const doomed = await findOutliersAsync(px, py, pz, live, this.neighbours, this.deviations);
            return IndexRanges.fromPredicate(n, i => doomed[i] === 1);
        };
    }

    setParams(neighbours: number, deviations: number) {
        this.neighbours = neighbours;
        this.deviations = deviations;
        this.invalidate();
    }
}

/** The formats an output node can write. Viewer exports need their own settings. */
type OutputFileType = 'ply' | 'compressedPly' | 'splat' | 'sog' | 'spz';

type OutputSettings = {
    fileType: OutputFileType;
    filename: string;
    maxSHBands: number;
    /** write only the selected gaussians as they stand at this point */
    selectedOnly: boolean;
};

/**
 * A point in the chain that writes a file.
 *
 * Not an edit - `do` and `undo` do nothing, because exporting changes nothing
 * about the scene. What an output node has is a *position*, and that is the
 * whole point of it being in the chain: one placed before a delete writes the
 * object with those splats still in it, and a second one further along writes
 * the version without them. Two deliverables, one graph.
 */
class OutputOp {
    name = 'output';
    splat: Splat;
    settings: OutputSettings;

    constructor(splat: Splat, settings: OutputSettings) {
        this.splat = splat;
        this.settings = settings;
    }

    do() {}

    undo() {}

    destroy() {
        this.splat = null;
    }
}

/**
 * What a split node's object is made of: the data, how it is turned on the
 * first bind, and for a 4D model its motion.
 */
type SplitBuilt = {
    asset: Asset;
    rotation: Quat;
    motion: SplatMotion | null;
};

type SplitMode = 'move' | 'copy';

/**
 * Split: what the select nodes above it leave selected becomes an object
 * of its own, in its own lane - the counterpart to merge. Set to move, the
 * source keeps the rest; set to copy, the source keeps everything and the
 * new object is a duplicate of the selection.
 *
 * Like the delete node it reads the selection when it applies, so a select
 * node above it can change and the split follows: the new object stays the
 * same object, for the nodes after it to stand on, and its data is made
 * again (Splat.replaceData). Undo and bypass take the object out and give
 * the source its gaussians back.
 *
 * The part split off a 4D model is a 4D model: it has the rows' motion and
 * the time nodes its source had at the split, and follows the timeline
 * through them. `build` makes the data - see editor.ts for the two ways.
 */
class SplitOp {
    name = 'splitNode';

    scene: Scene;
    /** the object split - the graph draws an edge from it */
    inputs: Splat[];
    /** the object the selection becomes */
    output: Splat;
    mode: SplitMode;
    bypassed?: boolean;

    /** how many gaussians were selected when it last applied, or -1 */
    selectedIn = -1;

    private build: (source: Splat, rows: Uint32Array) => Promise<SplitBuilt>;
    // what the output's data was made from: the rows, and the data they were rows of
    private rows: Uint32Array;
    private builtFrom: Asset;
    // and the motion they had: a node above that edits motion changes it, the data staying
    private builtMotion: SplatMotion | null;
    // made with the node and not applied since: its data is what `build` just gave
    private fresh = true;
    // the source's rows taken out of it, while it is applied and set to move
    private cut: StateOp | null = null;

    constructor(
        scene: Scene,
        source: Splat,
        output: Splat,
        rows: Uint32Array,
        build: (source: Splat, rows: Uint32Array) => Promise<SplitBuilt>,
        mode: SplitMode = 'move'
    ) {
        this.scene = scene;
        this.inputs = [source];
        this.output = output;
        this.rows = rows;
        this.builtFrom = source.asset;
        this.builtMotion = source.motion ?? null;
        this.build = build;
        this.mode = mode;
    }

    /** what the graph writes under the node's title */
    get sourceLabel(): string {
        return this.mode;
    }

    /** whether the new object is in the scene: with nothing selected there is none */
    get applied() {
        return !!this.output?.scene;
    }

    /** the source's rows that become the new object: what is selected (a subclass picks others) */
    protected pickRows(source: Splat): Uint32Array {
        return selectedRows(source);
    }

    async do() {
        const source = this.inputs[0];
        const { output } = this;
        if (!source?.scene) return;
        const { fresh } = this;
        this.fresh = false;

        const rows = this.pickRows(source);
        this.selectedIn = rows.length;
        // nothing selected: nothing to split off, and nothing leaves the source
        if (!rows.length) return;

        // A 4D model's rows are taken as they are, so the same rows of the
        // same data are the same object. A 3D object's are baked with what
        // the nodes above did to them, which may have changed with the rows
        // the same - so that is made again each time.
        const same = source.asset === this.builtFrom && (source.motion ?? null) === this.builtMotion && sameRows(rows, this.rows);
        const stale = !same || (!source.motion && !fresh);
        const built = stale ? await this.build(source, rows) : null;

        await this.scene.add(output);
        if (built) {
            // not drawn until the new data is whole: the motion textures
            // follow the data by a step
            output.timeHidden = true;
            if (built.motion) output.motion = built.motion;
            await output.replaceData(built.asset);
            if (built.motion) output.setMotion(built.motion);
            output.timeHidden = false;
            this.rows = rows;
            this.builtFrom = source.asset;
            this.builtMotion = source.motion ?? null;
        }

        if (source.motion) {
            // the rows are the model's own: placed, graded and timed as the
            // model is where it is split
            const { entity } = source;
            output.move(entity.getLocalPosition(), entity.getLocalRotation(), entity.getLocalScale());
            output.tintClr = source.tintClr;
            output.temperature = source.temperature;
            output.saturation = source.saturation;
            output.exposure = source.exposure;
            output.brightness = source.brightness;
            output.blackPoint = source.blackPoint;
            output.whitePoint = source.whitePoint;
            output.transparency = source.transparency;
            output.timeMaps = source.timeMaps.slice();
            output.motionFrames = source.motionFrames;
            output.timelineFrame = source.timelineFrame;
            output.retime();
        }

        if (this.mode === 'move') {
            this.cut = new StateOp(source, () => IndexRanges.fromSorted(rows), State.deleted, BitOp.SET, State.deleted);
            await this.cut.do();
        }
    }

    async undo() {
        if (this.cut) {
            await this.cut.undo();
            this.cut = null;
        }
        if (this.output?.scene) {
            this.output.timeMaps = [];
            this.scene.remove(this.output);
        }
    }

    destroy() {
        this.output?.destroy();
        this.inputs = null;
        this.output = null;
        this.rows = null;
        this.builtFrom = null;
        this.builtMotion = null;
    }
}

/**
 * Turn an object into a grid of voxels.
 *
 * Like merge, this produces a new element rather than changing one - and
 * unlike merge, what it produces is not the same kind of thing that went in.
 * That is the node the graph gained a DAG for: its output type differs from
 * its input's, so it cannot simply be another link in that object's chain.
 *
 * The source is hidden rather than removed, so bypassing the node brings it
 * back and the original data is never lost.
 */
class VoxeliseOp {
    name = 'voxelise';

    scene: Scene;
    inputs: Splat[];
    output: Voxels;

    private wasVisible = true;

    constructor(scene: Scene, source: Splat, output: Voxels) {
        this.scene = scene;
        this.inputs = [source];
        this.output = output;
    }

    async do() {
        this.wasVisible = this.inputs[0].visible;
        this.inputs[0].visible = false;
        await this.scene.add(this.output);
    }

    undo() {
        this.scene.remove(this.output);
        this.inputs[0].visible = this.wasVisible;
    }

    destroy() {
        this.output?.destroy();
        this.inputs = null;
        this.output = null;
    }
}

/**
 * An imported voxel model. Import nodes for splats are synthesised by the
 * graph from the scene, but voxels only enter the graph through history -
 * so an imported .vox arrives as an op, built like every other producer:
 * output first, then an op whose do/undo add and remove it.
 */
class AddVoxelsOp {
    name = 'addVoxels';

    scene: Scene;
    inputs: Splat[] = [];
    output: Voxels;
    sourceName: string;

    constructor(scene: Scene, output: Voxels, sourceName: string) {
        this.scene = scene;
        this.output = output;
        this.sourceName = sourceName;
    }

    get sourceLabel() {
        return this.sourceName;
    }

    async do() {
        await this.scene.add(this.output);
    }

    undo() {
        this.scene.remove(this.output);
    }

    destroy() {
        this.output?.destroy();
        this.output = null;
    }
}

/**
 * The lane marker a dataset import node produces. Not a scene element -
 * it exists so the graph machinery, which lanes by outputs and draws
 * edges from inputs, treats the dataset exactly like any other produced
 * thing: its own lane, and an edge into the train node that consumes it.
 */
type DatasetHandle = {
    name: string;
    dataset: true;
};

/** What an import node holds, file by kind. */
type DatasetCounts = {
    images: number;
    videos: number;
    /** COLMAP sparse files, transforms.json, a RealityCapture csv */
    poses: number;
    other: number;
};

/** '99 images', '1 video', '99 images · 3 pose files': the kinds it has. */
const describeCounts = (counts: DatasetCounts | undefined, t: (key: string, n: number) => string) => {
    if (!counts) return '';
    const parts: string[] = [];
    if (counts.images) parts.push(t('images', counts.images));
    if (counts.videos) parts.push(t('videos', counts.videos));
    if (counts.poses) parts.push(t('poses', counts.poses));
    if (counts.other) parts.push(t('other', counts.other));
    return parts.join(' · ');
};

// the graph's own words, which are English everywhere (OP_LABELS)
const countWords = (kind: string, n: number) => {
    const word = ({ images: 'image', videos: 'video', poses: 'pose file', other: 'other file' } as Record<string, string>)[kind];
    return `${n} ${word}${n === 1 ? '' : 's'}`;
};

/**
 * Which of an import node's photos go on: every `every`th of those from
 * `from` to `to` (1-based, both included; `to` 0 is the last), less the
 * blurriest `dropBlurry` percent of them. A video's frames are taken at
 * `fps` a second.
 */
type ImportSubset = {
    every: number;
    from: number;
    to: number;
    dropBlurry: number;
    fps: number;
};

const DEFAULT_VIDEO_FPS = 2;

const defaultImportSubset = (): ImportSubset => ({ every: 1, from: 1, to: 0, dropBlurry: 0, fps: DEFAULT_VIDEO_FPS });

/** an import subset from anything; a project from before has none */
const importSubsetFrom = (given: any, base: ImportSubset = defaultImportSubset()): ImportSubset => {
    const g = given ?? {};
    const int = (v: unknown, old: number, lo: number, hi: number) => {
        const n = v === null || v === undefined || v === '' ? NaN : Math.round(Number(v));
        return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : old;
    };
    const fps = g.fps === null || g.fps === undefined || g.fps === '' ? NaN : Number(g.fps);
    return {
        every: int(g.every, base.every, 1, 1000),
        from: int(g.from, base.from, 1, 1e6),
        to: int(g.to, base.to, 0, 1e6),
        dropBlurry: int(g.dropBlurry, base.dropBlurry, 0, 90),
        fps: Number.isFinite(fps) ? Math.min(30, Math.max(0.1, Math.round(fps * 10) / 10)) : base.fps
    };
};

/**
 * An import node whose cargo is a capture dataset rather than a scene
 * object. The one import node concept covers both: importing a splat file
 * yields a loaded object, importing a dataset yields this - a node holding
 * the source (bytes, a directory handle) that a train node consumes as its
 * input. The source is session state, not history: handles and dropped
 * files cannot be serialised, so a later session re-attaches via the
 * node's face.
 */
class DatasetOp {
    name = 'dataset';

    inputs: Splat[] = [];
    /** the lane marker the train node consumes as its input */
    output: DatasetHandle;
    /**
     * what it hands on: bytes / directory handle / url for the trainer,
     * or the photos (the subset of them kept) or a video for a pose node;
     * null while the subset is being worked out
     */
    source: unknown | null;
    /** what was imported, all of it; `source` is the subset of it */
    original: unknown | null;
    /** which of the photos it hands on, and at what rate a video's frames */
    subset: ImportSubset = defaultImportSubset();
    /** the places in `original` of the photos kept; undefined when all are */
    kept?: number[];
    sourceName: string;
    /** photos ingested, poses still being estimated outside the app */
    awaitingPoses?: boolean;
    /** transient progress line while the bridge works on this node */
    status?: string;
    /** the files it holds, by kind; unknown until they have been counted */
    counts?: DatasetCounts;
    bypassed?: boolean;

    constructor(source: unknown | null, sourceName: string) {
        this.source = source;
        this.original = source;
        this.sourceName = sourceName;
        this.output = { name: sourceName, dataset: true };
    }

    /** what the graph labels this node with: the name, and what it holds */
    get sourceLabel() {
        const counts = describeCounts(this.counts, countWords);
        return counts ? `${this.sourceName} · ${counts}` : this.sourceName;
    }

    /**
     * What a train node can read straight from it: a posed dataset (bytes,
     * a folder, a url). Raw photos and a video need a pose node first.
     */
    get trainSource(): unknown {
        const kind = (this.source as { kind?: string } | null)?.kind;
        return kind === 'bytes' || kind === 'directory' || kind === 'url' ? this.source : undefined;
    }

    get outputLabel() {
        return 'images';
    }

    /** Take what was imported, all of it; the subset is applied after (import-subset.ts). */
    setSource(source: unknown, name: string) {
        this.source = source;
        this.original = source;
        this.kept = undefined;
        this.sourceName = name;
        this.output.name = name;
        this.awaitingPoses = false;
    }

    /** the dataset left the app to be posed; the node waits for its return */
    markAwaiting(label: string) {
        this.awaitingPoses = true;
        this.sourceName = label;
        this.output.name = label;
    }

    do() {}

    undo() {}

    destroy() {
        this.source = null;
        this.original = null;
    }
}

/**
 * One posed camera, in the scene's frame: where it is, its axes (COLMAP's:
 * x right, y down, z forward), and its image size and focal lengths in
 * pixels - enough to draw its frustum.
 */
type PoseCamera = {
    name: string;
    center: number[];
    right: number[];
    down: number[];
    forward: number[];
    width: number;
    height: number;
    fx: number;
    fy: number;
};

type PoseMatcher = 'sequential' | 'exhaustive';

type PoseCameraModel = 'SIMPLE_RADIAL' | 'PINHOLE' | 'OPENCV';

/**
 * COLMAP's options a pose node passes on. The bridge takes all of them;
 * the in-browser build (colmap-wasm) has one shared SIMPLE_PINHOLE camera
 * whatever these say, and takes the feature cap and the overlap.
 */
type PoseOptions = {
    cameraModel: PoseCameraModel;
    /** one camera for all images: photos from one camera at one zoom */
    sharedCamera: boolean;
    /** SIFT features kept per image, the largest-scale ones */
    maxFeatures: number;
    /** sequential matching: how many following images each is matched with */
    overlap: number;
};

const POSE_CAMERA_MODELS: PoseCameraModel[] = ['SIMPLE_RADIAL', 'PINHOLE', 'OPENCV'];

// what the bridge ran before these were options: OPENCV, one camera,
// COLMAP's 8192 features, an overlap of 10 (the browser's window too)
const defaultPoseOptions = (): PoseOptions => ({ cameraModel: 'OPENCV', sharedCamera: true, maxFeatures: 8192, overlap: 10 });

const poseOptionsFrom = (given: any, base: PoseOptions = defaultPoseOptions()): PoseOptions => {
    const g = given ?? {};
    const int = (v: unknown, old: number, lo: number, hi: number) => {
        const n = v === null || v === undefined || v === '' ? NaN : Math.round(Number(v));
        return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : old;
    };
    return {
        cameraModel: POSE_CAMERA_MODELS.includes(g.cameraModel) ? g.cameraModel : base.cameraModel,
        sharedCamera: typeof g.sharedCamera === 'boolean' ? g.sharedCamera : base.sharedCamera,
        maxFeatures: int(g.maxFeatures, base.maxFeatures, 256, 65536),
        overlap: int(g.overlap, base.overlap, 1, 200)
    };
};

/** What a pose run came to: how many images it placed, and how well. */
type PoseReport = {
    registered: number;
    total: number;
    /** mean reprojection error of the sparse points, in pixels */
    meanError?: number;
    /** the images it could not place, by name */
    unregistered: string[];
};

/**
 * Which of the resize node's three linked fields was typed in last: the
 * scale in percent, the long edge in pixels, or the size in megapixels.
 * Only that one is kept, so the intent holds when the photos change: a
 * long edge of 1600 px stays 1600 px for larger photos, 50 % stays half.
 */
type ResizeBy = 'percent' | 'edge' | 'megapixels';

type ResizeFormat = 'jpeg' | 'png' | 'webp';

type ResizeSettings = {
    by: ResizeBy;
    /** percent, pixels or megapixels, as `by` says */
    value: number;
    /** never make an image larger than it came in */
    neverEnlarge: boolean;
    /** createImageBitmap's resizeQuality */
    resample: 'high' | 'medium' | 'low';
    /** the format of the images it resizes */
    format: ResizeFormat;
    /** quality of the lossy formats (JPEG, WebP), 0..1 */
    quality: number;
};

const defaultResizeSettings = (): ResizeSettings => ({ by: 'edge', value: 1600, neverEnlarge: true, resample: 'high', format: 'jpeg', quality: 0.92 });

const RESIZE_LIMITS: Record<ResizeBy, [number, number]> = { percent: [1, 400], edge: [16, 16384], megapixels: [0.01, 400] };

/**
 * Resize settings from anything: a project's, a face's partial change.
 * A project from before the three fields kept `maxEdge`: that is a long
 * edge, never enlarged, as JPEG - what the node did then.
 */
const resizeSettingsFrom = (given: any, base: ResizeSettings = defaultResizeSettings()): ResizeSettings => {
    const g = given ?? {};
    const num = (v: unknown) => (v === null || v === undefined || v === '' ? NaN : Number(v));
    let by: ResizeBy = (['percent', 'edge', 'megapixels'] as ResizeBy[]).includes(g.by) ? g.by : base.by;
    let value = num(g.value);
    if (g.by === undefined && g.value === undefined && Number.isFinite(num(g.maxEdge))) {
        by = 'edge';
        value = num(g.maxEdge);
    }
    if (!Number.isFinite(value)) value = by === base.by ? base.value : defaultResizeSettings().value;
    const [lo, hi] = RESIZE_LIMITS[by];
    value = Math.min(hi, Math.max(lo, value));
    if (by === 'edge') value = Math.round(value);
    const quality = num(g.quality);
    return {
        by,
        value,
        neverEnlarge: typeof g.neverEnlarge === 'boolean' ? g.neverEnlarge : base.neverEnlarge,
        resample: ['high', 'medium', 'low'].includes(g.resample) ? g.resample : base.resample,
        format: ['jpeg', 'png', 'webp'].includes(g.format) ? g.format : base.format,
        quality: Number.isFinite(quality) ? Math.min(1, Math.max(0.1, quality)) : base.quality
    };
};

/**
 * The scale a resize node puts on an image of w × h, before rounding:
 * the same rule for every image, so mixed sizes each get their own.
 */
const resizeScale = (s: ResizeSettings, w: number, h: number) => {
    let scale = s.by === 'percent' ? s.value / 100 :
        (s.by === 'edge' ? s.value / Math.max(w, h, 1) : Math.sqrt(s.value * 1e6 / Math.max(1, w * h)));
    if (s.neverEnlarge) scale = Math.min(1, scale);
    return scale;
};

/** the size an image of w × h comes out at */
const resizeTarget = (s: ResizeSettings, w: number, h: number): [number, number] => {
    const scale = resizeScale(s, w, h);
    return [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))];
};

/**
 * A resize node: shrinks the photos an import node holds before they are
 * posed, so the pose node and the trainer see the same smaller images.
 *
 * Images that come out at the size they went in go through untouched,
 * in their own format; only resized ones take the node's format. A video
 * and a dataset that already has poses go through untouched too: a posed
 * dataset's intrinsics are in pixels of the images it has. The shrunk
 * images are its own state (src/training/image-nodes.ts makes them),
 * remade only when the input or the settings change; a project keeps them.
 */
class ResizeOp implements ImageNode {
    name = 'resize';

    inputs: DatasetHandle[] = [];
    output: DatasetHandle;
    datasetOp?: DatasetInput;
    settings: ResizeSettings;
    /**
     * the size the face works its linked fields out from: the first
     * photo's, or the largest one's when they differ; session state
     */
    reference?: [number, number];
    source: unknown | null = null;
    madeFrom: { source: unknown, key: string } | null = null;
    summary?: ImageSummary;
    status?: string;
    counts?: DatasetCounts;
    bypassed?: boolean;

    constructor(settings: ResizeSettings = defaultResizeSettings()) {
        this.settings = settings;
        this.output = { name: 'resized', dataset: true };
    }

    get sourceName(): string {
        return this.datasetOp?.sourceName ?? 'no dataset';
    }

    get awaitingPoses(): boolean | undefined {
        return this.datasetOp?.awaitingPoses;
    }

    get sourceLabel() {
        return imageNodeLabel(this);
    }

    /** a posed dataset goes through: a train node can read it */
    get trainSource(): unknown {
        return trainableOf(this.source);
    }

    get ports(): PortSpec[] {
        return [{ name: 'images', label: 'images', accepts: ['images'], source: this.datasetOp ?? null }];
    }

    get outputLabel() {
        return 'images';
    }

    do() {}

    undo() {}

    destroy() {
        this.source = null;
        this.madeFrom = null;
        this.datasetOp = undefined;
    }
}

/** What hands a dataset on: an import node, or an image node after one. */
type DatasetInput = DatasetOp | ResizeOp | CropOp;

/** Is this a node working on a capture's photos: a resize, a 2d crop? */
const isImageNode = (op: unknown): op is ResizeOp | CropOp => op instanceof ResizeOp || (op instanceof CropOp && op.mode === '2d');

/** Is this something that hands a dataset on to an image node or a pose node? */
const isDatasetInput = (op: unknown): op is DatasetInput => op instanceof DatasetOp || isImageNode(op);

/**
 * A pose node: camera poses for the import node wired into it.
 *
 * Raw photos or a video coming in are posed here (COLMAP, in the browser
 * or through the bridge; src/training/pose-node.ts); a dataset that
 * already has poses is read, not posed again. Either way its output is a
 * posed dataset, a lane marker like the import node's, which a train node
 * takes through its dataset input. The cameras it found are drawn in the
 * viewport while the node is applied.
 *
 * Like the import node's, the dataset it hands on is session state: the
 * pose files it estimated are what a project keeps (doc-datasets.ts).
 */
class PoseOp {
    name = 'pose';

    inputs: DatasetHandle[] = [];
    /** the posed dataset, as the train node sees it */
    output: DatasetHandle;
    /** the import node feeding it, or an image node between */
    datasetOp?: DatasetInput;
    matcher: PoseMatcher;
    options: PoseOptions = defaultPoseOptions();
    /** the matcher and options the cameras it has were found with */
    madeWith?: string;
    /** what the last run came to */
    report?: PoseReport;
    /** the newest line of the run's log */
    log?: string;
    /** the posed dataset for the trainer; null until there is one */
    source: unknown | null = null;
    /** the files estimation produced (sparse/0/...); none when it read them */
    sparse: { path: string, data: Uint8Array }[] | null = null;
    /** the images it posed, as they went into the dataset */
    images: { name: string, data: Blob }[] | null = null;
    /** as they were found or read, before any transform node on them */
    cameras: PoseCamera[] = [];
    /**
     * Where the transform nodes on its cameras output put the set: the
     * cameras and their points, as drawn and as trained
     * (src/training/camera-placement.ts). Not the node's own state - the
     * nodes after it set it as they apply - so it is never stored.
     */
    placement = new Transform();
    /** images in the dataset, posed or not */
    total = 0;
    showCameras = true;
    /** the progress line while it works, or what went wrong */
    status?: string;
    /** the photos went out with the COLMAP kit; poses come back through the import node */
    awaitingPoses?: boolean;
    bypassed?: boolean;

    constructor(matcher: PoseMatcher = 'exhaustive') {
        this.matcher = matcher;
        this.output = { name: 'poses', dataset: true };
    }

    get sourceName() {
        return this.datasetOp?.sourceName ?? 'no dataset';
    }

    /** the graph's second line: how many of the images have a pose */
    get sourceLabel() {
        if (this.status) return this.status;
        if (this.awaitingPoses) return 'awaiting poses';
        if (!this.datasetOp) return 'no dataset';
        if (!this.source) return this.sourceName;
        return this.total ? `${this.cameras.length} / ${this.total} posed` : `${this.cameras.length} cameras`;
    }

    /** what a train node reads through it */
    get trainSource(): unknown {
        return this.source ?? undefined;
    }

    get ports(): PortSpec[] {
        return [{ name: 'images', label: 'images', accepts: ['images'], source: this.datasetOp ?? null }];
    }

    get outputLabel() {
        return 'cameras';
    }

    setPosed(source: unknown, cameras: PoseCamera[], total: number) {
        this.source = source;
        this.cameras = cameras;
        this.total = total;
        this.awaitingPoses = false;
        this.output.name = `${this.sourceName} posed`;
    }

    clear() {
        this.source = null;
        this.sparse = null;
        this.images = null;
        this.cameras = [];
        this.total = 0;
        this.report = undefined;
        this.madeWith = undefined;
        this.log = undefined;
    }

    /** what the cameras depend on, to tell when they are out of date */
    get settingsKey() {
        return JSON.stringify({ matcher: this.matcher, ...this.options });
    }

    do() {}

    undo() {}

    destroy() {
        this.clear();
        this.datasetOp = undefined;
    }
}

/**
 * What a camera node holds: the exposure, the lens, and the depth of field.
 *
 * Distances are scene units, `exposure` is EV stops, and the lens numbers
 * are the usual radial-distortion coefficients. `aperture` is the lens
 * diameter rather than an f-stop: a splat scene has no sensor size, so a
 * focal-ratio would be a number with no meaning attached to it, while a
 * diameter in scene units is exactly what sets the circle of confusion.
 */
type CameraSettings = {
    /** EV stops, applied to gaussians before tonemapping */
    exposure: number;
    /** scene units; where the lens is focused */
    focusDistance: number;
    /** lens diameter in scene units; 0 means a pinhole - everything sharp */
    aperture: number;
    /** clamp on the blur radius, in pixels, so a stray splat cannot cover the screen */
    maxBlur: number;
    /** radial distortion: negative barrels, positive pincushions */
    k1: number;
    k2: number;
    /** lateral chromatic aberration, as a fraction of the radius */
    chromatic: number;
    /** corner darkening, 0..1 */
    vignette: number;
    /** how gradually the vignette comes on */
    vignetteSoftness: number;
};

const defaultCameraSettings = (): CameraSettings => ({
    exposure: 0,
    focusDistance: 5,
    aperture: 0,
    maxBlur: 64,
    k1: 0,
    k2: 0,
    chromatic: 0,
    vignette: 0,
    vignetteSoftness: 0.6
});

/**
 * A camera node: exposure, depth of field and lens shaping, recorded in
 * history like any other edit.
 *
 * It owns no scene object, so `do` and `undo` have nothing to move -
 * `src/camera-effects.ts` reads the last applied camera node out of
 * history whenever history changes, which is what makes undo, redo and
 * bypass work on it for free. Several camera nodes may exist; the last
 * applied one wins, the way a stack of edits normally resolves.
 */
class CameraOp {
    name = 'camera';

    /** settings-only: nothing flows in, nothing flows out */
    inputs: Splat[] = [];
    /** the camera object this node puts in the scene */
    output: SceneCamera;
    scene: Scene;
    settings: CameraSettings;
    bypassed?: boolean;

    constructor(scene: Scene, output: SceneCamera, settings: CameraSettings) {
        this.scene = scene;
        this.output = output;
        this.settings = settings;
    }

    /** what the graph writes under the node's title */
    get sourceLabel() {
        return this.output?.name ?? 'camera';
    }

    async do() {
        await this.scene.add(this.output);
    }

    undo() {
        this.scene.remove(this.output);
    }

    destroy() {
        this.output?.destroy();
    }
}

/** Moving a camera, as an undoable edit. */
class CameraPoseOp {
    name = 'cameraPose';

    camera: SceneCamera;
    oldPose: { position: Vec3, target: Vec3 };
    newPose: { position: Vec3, target: Vec3 };

    constructor(camera: SceneCamera, oldPose: { position: Vec3, target: Vec3 }, newPose: { position: Vec3, target: Vec3 }) {
        this.camera = camera;
        this.oldPose = { position: oldPose.position.clone(), target: oldPose.target.clone() };
        this.newPose = { position: newPose.position.clone(), target: newPose.target.clone() };
    }

    private apply(pose: { position: Vec3, target: Vec3 }) {
        this.camera.position.copy(pose.position);
        this.camera.target.copy(pose.target);
        this.camera.scene?.events.fire('camera.sceneCameraMoved', this.camera);
    }

    do() {
        // what undo returns to is read when this applies, not when it was made
        this.oldPose = { position: this.camera.position.clone(), target: this.camera.target.clone() };
        this.apply(this.newPose);
    }

    undo() {
        this.apply(this.oldPose);
    }
}

// volume is shown as "gauss": light from gaussians. A mesh light is light
// from a primitive's surface; both are emitters around the light.
type LightKind = 'point' | 'spot' | 'sun' | 'rect' | 'disk' | 'sphere' | 'volume' | 'mesh' | 'ambient';

/**
 * One glowing cluster of a volume light: where it sits, how much of the
 * light it gives, its colour, and how far its gaussians spread. Positions
 * are world units from the light's own position, so moving the light moves
 * them all.
 */
type VolumeEmitter = {
    offset: [number, number, number];
    /** share of the light; a light's emitters add up to 1 */
    weight: number;
    /** linear rgb, brightest channel 1 */
    color: [number, number, number];
    radius: number;
};

/**
 * What a light does to the scene. Most add light. A light matched to the
 * capture stands for one the capture was shot under - the sun of a sunny
 * day - and de-light divides its light and shadows back out of the colours
 * instead, so new light does not land on top of them.
 */
type LightRole = 'add' | 'match';

/**
 * What a light node records. Everything is relative, because a capture
 * arrives at whatever scale its solver felt like: intensity is how bright
 * the light is where it is aimed, and softness is the light's size as a
 * fraction of its distance to that point (or, for a sun, of a fixed wide
 * angle). A light set up on one capture means the same on another.
 *
 * An ambient light has no position that matters: it is light from every
 * direction, a flat colour or an environment map, and its intensity is how
 * bright it makes an unoccluded surface. Occlusion shapes it.
 *
 * An area light - rectangle, disk or sphere - sits where a point light
 * would and faces its aim point; its size is a share of the distance to
 * that point too, and its softness follows from its size. A volume light
 * is glowing gaussians taken from a selection - a lamp in the capture -
 * clustered into a few emitters that keep their places around the light.
 *
 * A matched light's intensity is relative to the capture's sky, which is 1:
 * a sun twice as bright as the sky light in the shadows is 2.
 */
type LightSettings = {
    kind: LightKind;
    /** point, spot and sun: whether the light adds light or is matched to the capture */
    role: LightRole;
    /** linear rgb */
    color: [number, number, number];
    /** 1 lights the aim point as brightly as the capture already was */
    intensity: number;
    /** 0 hard shadows, 1 very soft */
    softness: number;
    /** spot only: the full cone angle, in degrees */
    spotAngle: number;
    /** spot only: how much of the cone is soft edge, 0..1 */
    spotBlend: number;
    /** ambient only: an environment map, or null for the flat colour */
    environment: Environment | null;
    /** ambient only: the environment turned about the up axis, in degrees */
    rotation: number;
    /** rectangle: width; disk, sphere: diameter - as a share of the distance to the aim point */
    size: number;
    /** rectangle only: height, as a share of the distance to the aim point */
    height: number;
    /** volume and mesh: the glowing gaussians or the primitive's surface the light comes from */
    emitters: VolumeEmitter[];
    /** volume and mesh: what they came from, for the node to show */
    emitterSource: string;
};

const defaultLightSettings = (): LightSettings => ({
    kind: 'point',
    role: 'add',
    color: [1, 1, 1],
    intensity: 0.8,
    softness: 0.15,
    spotAngle: 45,
    spotBlend: 0.3,
    environment: null,
    rotation: 0,
    size: 0.5,
    height: 0.5,
    emitters: [],
    emitterSource: ''
});

/**
 * A light node: one light, in the scene while the node is applied.
 *
 * The same shape as the camera node - it owns its scene object and puts it
 * in or takes it out, so undo, redo and bypass decide which lights exist
 * without the relighter having to read history. The relighter lights with
 * whatever lights are in the scene.
 */
/**
 * What a light's source input takes in: a primitive, whose surface it then
 * shines from, or gaussians - an object's, or those a select node picks -
 * which it then glows with, following them as they change. `seen` is what
 * the emitters were last taken from, so the editor knows when to take them
 * again.
 */
type LightSource = {
    source: ScenePrimitive | Splat | SelectOp | SelectionNodeOp;
    seen: unknown[] | null;
};

class LightOp {
    name = 'light';

    /** settings-only: nothing flows in */
    inputs: Splat[] = [];
    /** the light this node puts in the scene */
    output: SceneLight;
    scene: Scene;
    settings: LightSettings;
    bypassed?: boolean;
    /** wired into its source input, if anything is */
    source: LightSource | null = null;

    /** where a mesh or gauss light comes from */
    get ports(): PortSpec[] {
        return [{ name: 'source', label: 'source', accepts: ['primitive', 'selection', 'object'], source: this.source?.source ?? null }];
    }

    constructor(scene: Scene, output: SceneLight, settings: LightSettings) {
        this.scene = scene;
        this.output = output;
        this.settings = settings;
    }

    /** what the graph writes under the node's title */
    get sourceLabel() {
        return this.output?.name ?? 'light';
    }

    async do() {
        await this.scene.add(this.output);
    }

    undo() {
        this.scene.remove(this.output);
    }

    destroy() {
        this.output?.destroy();
    }
}

/** Moving or aiming a light with the gizmo, as one undoable step. */
class LightPoseOp {
    name = 'lightPose';

    light: SceneLight;
    oldPose: { position: Vec3, target: Vec3 };
    newPose: { position: Vec3, target: Vec3 };

    constructor(light: SceneLight, oldPose: { position: Vec3, target: Vec3 }, newPose: { position: Vec3, target: Vec3 }) {
        this.light = light;
        this.oldPose = { position: oldPose.position.clone(), target: oldPose.target.clone() };
        this.newPose = { position: newPose.position.clone(), target: newPose.target.clone() };
    }

    do() {
        // what undo returns to is read when this applies, not when it was made
        this.oldPose = this.light.getPose();
        this.light.setPose(this.newPose);
    }

    undo() {
        this.light.setPose(this.oldPose);
    }
}

/**
 * A primitive node: a box, sphere or cylinder in the scene, for other nodes
 * to wire in. Like a light node it produces the object it stands for and
 * takes nothing in.
 */
class PrimitiveOp {
    name = 'primitive';

    inputs: Splat[] = [];
    /** the shape this node puts in the scene */
    output: ScenePrimitive;
    scene: Scene;
    bypassed?: boolean;

    constructor(scene: Scene, output: ScenePrimitive) {
        this.scene = scene;
        this.output = output;
    }

    /** what the graph writes under the node's title */
    get sourceLabel() {
        return this.output?.name ?? 'primitive';
    }

    async do() {
        await this.scene.add(this.output);
    }

    undo() {
        this.scene.remove(this.output);
    }

    destroy() {
        this.output?.destroy();
    }
}

/** Moving, turning or resizing a primitive, as one undoable step. */
class PrimitivePoseOp {
    name = 'primitivePose';

    primitive: ScenePrimitive;
    oldPose: PrimitivePose;
    newPose: PrimitivePose;

    constructor(primitive: ScenePrimitive, oldPose: PrimitivePose, newPose: PrimitivePose) {
        const copy = (pose: PrimitivePose) => ({ position: pose.position.clone(), rotation: pose.rotation.clone(), size: pose.size.clone() });
        this.primitive = primitive;
        this.oldPose = copy(oldPose);
        this.newPose = copy(newPose);
    }

    do() {
        // what undo returns to is read when this applies, not when it was made
        this.oldPose = this.primitive.getPose();
        this.primitive.setPose(this.newPose);
    }

    undo() {
        this.primitive.setPose(this.oldPose);
    }
}

/** The record a train node keeps: what was trained, how, and what came out. */
type TrainSettings = {
    datasetName: string;
    /** the kebab-case Brush config the run actually used */
    config: Record<string, unknown>;
    iterations: number;
    finalSplats: number;
    psnr?: number;
};

/**
 * A training run, recorded in the graph - and unlike every other producing
 * node, it starts life *pending*: the node exists before any gaussians do.
 *
 * The node IS training. It is created with a dataset and settings and no
 * output; the run controller (src/training/train-run.ts) drives the
 * trainer and hands the op its output at the first snapshot, then refines
 * that same object in place through replaceData as the run proceeds. The
 * viewport is the live view.
 *
 * The dataset itself is session state, not history: a directory handle or
 * a dropped file cannot be serialised, so retrain re-attaches it when the
 * session no longer holds it.
 */
class TrainOp {
    name = 'train';

    scene: Scene;
    /** the import node whose dataset this node trains from */
    inputs: (Splat | DatasetHandle)[] = [];
    /** null until the first snapshot of the first run */
    output: Splat | null;
    settings: TrainSettings;
    /**
     * Its two dataset inputs: the images it trains on (from an import or
     * image node; a posed dataset there carries its own cameras), and the
     * cameras a pose node found. The cameras may have been found on other
     * copies of the photos - smaller, cropped - and are fitted to these
     * when the run starts (src/training/train-inputs.ts).
     */
    imagesOp?: DatasetInput;
    camerasOp?: PoseOp;
    /** an object whose live gaussians start the run, in place of the dataset's points */
    seed?: Splat;
    bypassed?: boolean;

    constructor(scene: Scene, output: Splat | null, settings: TrainSettings) {
        this.scene = scene;
        this.output = output;
        this.settings = settings;
    }

    /** the input naming what it trains on: the cameras' node, else the images' */
    get datasetOp(): DatasetInput | PoseOp | undefined {
        return this.camerasOp ?? this.imagesOp;
    }

    /**
     * What it can train on now, or undefined: a posed dataset on the
     * images input, or the pose node's dataset. 'fit' when the images
     * wired are not those the cameras were found on, and the two are put
     * together as the run starts.
     */
    get dataset(): unknown {
        const images = this.imagesOp;
        const cameras = this.camerasOp;
        if (images?.trainSource) return images.trainSource;
        if (!cameras?.source) return undefined;
        if (!images || images === cameras.datasetOp) return cameras.source;
        const kind = (images.source as { kind?: string } | null)?.kind;
        return kind === 'images' && cameras.sparse ? 'fit' : undefined;
    }

    /**
     * The dataset it trains on is wired in, not chained - its images and
     * their cameras; so is an object to start from - a cleaned-up earlier
     * result, say.
     */
    get ports(): PortSpec[] {
        return [
            { name: 'images', label: 'images', accepts: ['images'], source: this.imagesOp ?? null },
            { name: 'cameras', label: 'cameras', accepts: ['cameras'], source: this.camerasOp ?? null },
            { name: 'seed', label: 'seed', accepts: ['object'], source: this.seed ?? null }
        ];
    }

    get sourceLabel() {
        return this.datasetOp?.sourceName ?? this.settings.datasetName;
    }

    async do() {
        if (this.output) await this.scene.add(this.output);
    }

    undo() {
        if (this.output) this.scene.remove(this.output);
    }

    destroy() {
        this.output?.destroy();
        this.output = null;
        this.imagesOp = undefined;
        this.camerasOp = undefined;
        this.seed = undefined;
    }
}

class SplatRenameOp {
    name = 'splatRename';
    splat: Splat;
    oldName: string;
    newName: string;

    constructor(splat: Splat, newName: string) {
        this.splat = splat;
        this.oldName = splat.name;
        this.newName = newName;
    }

    do() {
        this.splat.name = this.newName;
    }

    undo() {
        this.splat.name = this.oldName;
    }
}

/**
 * What an entry in the history actually stands for.
 *
 * Some edits are committed as a bundle - a transform carries the pivot
 * placement that went with it - and the bundle is an implementation detail of
 * how they were recorded. Anything presenting an op to a person should name
 * and edit it by whichever member does the work.
 */
const principalOp = (op: EditOp): EditOp => {
    if (!(op instanceof MultiOp)) return op;
    return op.ops.find(o => o instanceof EntityTransformOp) ??
        op.ops.find(o => o instanceof StateOp) ??
        op.ops[0] ?? op;
};

/**
 * What an edit places, if it places anything: the object a transform
 * moves, the light, primitive or camera object a gizmo drag or a transform
 * node moves, a pose node's cameras. Whatever stands later in the history
 * and places the same thing decides where it ends up.
 */
const placedBy = (op: EditOp): object | null => {
    const p = principalOp(op);
    if (p instanceof TransformNodeOp) return p.subject;
    if (p instanceof EntityTransformOp) return p.splat;
    if (p instanceof LightPoseOp) return p.light;
    if (p instanceof PrimitivePoseOp) return p.primitive;
    if (p instanceof CameraPoseOp) return p.camera;
    return null;
};

export {
    EditOp,
    type OutputSpec,
    type PortSpec,
    type SourceKind,
    SelectMode,
    SelectStep,
    type SelectMesh,
    StateOp,
    SelectAllOp,
    SelectNoneOp,
    SelectInvertOp,
    SelectOp,
    HideSelectionOp,
    UnhideAllOp,
    DeleteSelectionOp,
    ResetOp,
    EntityTransformOp,
    TransformNodeOp,
    type TransformSubject,
    placedBy,
    DeleteNodeOp,
    type DeleteWhat,
    TimeOp,
    type TimeNodeSettings,
    timeNodeFrom,
    TrimOp,
    RetimeOp,
    LoopOp,
    FreezeOp,
    OffsetOp,
    SplatsTransformOp,
    PlacePivotOp,
    SetLocalFrameOp,
    ShapeTransformOp,
    ShapeTransformState,
    ColorAdjustment,
    SetSplatColorAdjustmentOp,
    ScopedColorOp,
    AnimTrackEditOp,
    MultiOp,
    MergeOp,
    SplitOp,
    type SplitBuilt,
    type SplitMode,
    VoxeliseOp,
    AddVoxelsOp,
    DatasetOp,
    type ImportSubset,
    DEFAULT_VIDEO_FPS,
    defaultImportSubset,
    importSubsetFrom,
    PoseOp,
    type PoseCamera,
    type PoseMatcher,
    type PoseCameraModel,
    type PoseOptions,
    type PoseReport,
    POSE_CAMERA_MODELS,
    defaultPoseOptions,
    poseOptionsFrom,
    ResizeOp,
    type ResizeSettings,
    type ResizeBy,
    type ResizeFormat,
    defaultResizeSettings,
    resizeSettingsFrom,
    resizeScale,
    resizeTarget,
    type ImageCropSettings,
    type CropAspect,
    CROP_ASPECTS,
    defaultImageCropSettings,
    imageCropFrom,
    cropRect,
    type ImageSummary,
    type ImageNode,
    type DatasetInput,
    isImageNode,
    isDatasetInput,
    type DatasetHandle,
    type DatasetCounts,
    describeCounts,
    CameraOp,
    CameraPoseOp,
    type CameraSettings,
    defaultCameraSettings,
    LightOp,
    type LightSource,
    RelightOp,
    LightPoseOp,
    PrimitiveOp,
    PrimitivePoseOp,
    type LightKind,
    type LightRole,
    type LightSettings,
    type VolumeEmitter,
    defaultLightSettings,
    TrainOp,
    type TrainSettings,
    principalOp,
    CropOp,
    DecimateOp,
    CleanupOp,
    SetShBandsOp,
    DebugViewOp,
    OutputOp,
    OutputSettings,
    OutputFileType,
    AddSplatOp,
    RemoveImportOp,
    SplatRenameOp
};
