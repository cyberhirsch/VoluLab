import { Container } from '@playcanvas/pcui';
import { Mat4, Quat, Vec3 } from 'playcanvas';

import { AudioFace } from './audio-face';
import { buildCombineFace } from './combine-panel';
import { buildInspectNode, registerViewerBadge } from './inspect-panel';
import { addKeyControls } from './keyframe-ui';
import { i18n } from './localization';
import { buildMotionNode, PanelKit } from './motion-node-panel';
import { buildRgbdImportFace, buildRgbdPointsFace } from './rgbd-face';
import { buildSelectionNodeFace } from './select-nodes-face';
import { fieldDefault } from './value-fields';
import { SceneAudio } from '../audio/scene-audio';
import { AddVoxelsOp, CameraOp, LightOp, PrimitiveOp, RelightOp, CleanupOp, CropOp, DatasetOp, PoseOp, ResizeOp, DebugViewOp, DecimateOp, DeleteNodeOp, EditOp, EntityTransformOp, TransformNodeOp, TimeOp, TrimOp, OffsetOp, FreezeOp, LoopOp, RetimeOp, OutputFileType, OutputOp, ScopedColorOp, SelectMode, SelectOp, SetShBandsOp, SplatRenameOp, SplitOp, SplatsTransformOp, StateOp, TrainOp, VoxeliseOp, placedBy, principalOp } from '../edit-ops';
import { Events } from '../events';
import { isInspectOp } from '../inspect-ops';
import { paramOf } from '../keyframes';
import { type FieldNode, type FieldSpec, isFieldNode } from '../look/fields';
import { RgbdImportOp, RgbdPointsOp } from '../rgbd/rgbd-ops';
import { SceneCamera } from '../scene-camera';
import { SceneLight } from '../scene-light';
import { SelectQuery, describeQuery, isParametric } from '../select-query';
import { Splat } from '../splat';
import type { LoopMode, OffsetOutside } from '../time-map';

/**
 * The parameters of whichever node the graph has selected.
 *
 * The pane owns no controls of its own beyond the select node's. Anything with
 * a panel already - colour being the first - has that panel mounted here, so
 * there is one place to look at a node's settings rather than a pane per kind.
 * That is what replaced the standalone colour pane.
 */

const SELECT_TOOLS: { id: string, label: string, event: string }[] = [
    { id: 'rectSelection', label: 'rectangle', event: 'tool.rectSelection' },
    { id: 'lassoSelection', label: 'lasso', event: 'tool.lassoSelection' },
    { id: 'polygonSelection', label: 'polygon', event: 'tool.polygonSelection' },
    { id: 'brushSelection', label: 'brush', event: 'tool.brushSelection' },
    { id: 'sphereSelection', label: 'sphere', event: 'tool.sphereSelection' },
    { id: 'boxSelection', label: 'box', event: 'tool.boxSelection' },
    { id: 'floodSelection', label: 'flood', event: 'tool.floodSelection' },
    { id: 'eyedropperSelection', label: 'colour', event: 'tool.eyedropperSelection' }
];

const SELECT_MODES: { mode: string, label: string }[] = [
    { mode: 'set', label: 'set' },
    { mode: 'add', label: 'add' },
    { mode: 'remove', label: 'remove' },
    { mode: 'intersect', label: 'keep' }
];

class NodePanel extends Container {
    private events: Events;

    /** long-lived panels this pane hosts, by the node kind they belong to */
    private mounts = new Map<string, HTMLElement>();
    private body: HTMLElement;
    private empty: HTMLElement;

    // the op itself, not its index: removing or moving a node ahead of it
    // shifts the index, and the pane would edit the neighbour
    private selected: EditOp | null = null;

    /** the node a face that edits in place is showing, while it shows it */
    private shown: { op: EditOp, panel: HTMLElement } | null = null;

    /** set when the graph has an import node open - its settings are the object */
    private importSplat: Splat | null = null;
    /** set when the graph has an audio file's import node open */
    private importAudio: SceneAudio | null = null;
    /** a face per track an import node lists, kept while the track lives */
    private audioFaces = new WeakMap<SceneAudio, AudioFace>();

    constructor(events: Events, args = {}) {
        args = {
            ...args,
            id: 'node-panel',
            class: 'panel'
        };

        super(args);

        this.events = events;

        ['pointerdown', 'pointerup', 'pointermove', 'wheel', 'dblclick'].forEach((name) => {
            this.dom.addEventListener(name, (event: Event) => event.stopPropagation());
        });

        this.body = document.createElement('div');
        this.body.className = 'nd-body';
        this.dom.appendChild(this.body);

        this.empty = document.createElement('div');
        this.empty.className = 'nd-empty';
        this.empty.textContent = 'no node selected';
        this.dom.appendChild(this.empty);

        events.on('graph.selected', (selected: { index: number | null, op?: EditOp | null, splat: Splat | null, audio?: SceneAudio | null, isImport: boolean }) => {
            const index = selected?.index ?? null;
            const ops = (this.events.invoke('edit.history') as { ops: EditOp[] })?.ops;
            this.selected = selected?.op ?? (index !== null ? ops?.[index] ?? null : null);
            this.importSplat = selected?.isImport ? selected.splat : null;
            this.importAudio = selected?.isImport ? selected.audio ?? null : null;
            this.rebuild();
        });
        events.on('splat.name', () => this.rebuild());
        events.on('rgbd.changed', () => this.rebuild());
        events.on('dataset.statusChanged', (op: unknown) => {
            if (op instanceof RgbdImportOp) this.rebuild();
        });
        events.on('splat.visibility', () => this.rebuild());
        events.on('edit.changed', () => this.rebuild());
        events.on('tool.activated', () => this.rebuild());
        events.on('viewer.changed', () => this.rebuild());
        registerViewerBadge(events);

        queueMicrotask(() => this.rebuild());
    }

    /**
     * Hand the pane a panel to show for a node kind. The element is long-lived
     * and simply moved in and out, the same contract the workspace uses, so a
     * panel keeps its wiring and its state across selections.
     */
    mount(kind: string, element: HTMLElement) {
        this.mounts.set(kind, element);
        element.remove();
    }

    /** The op the graph currently has selected, if it is still there. */
    private currentOp(): { op: EditOp, index: number } | null {
        if (this.selected === null) return null;
        const history = this.events.invoke('edit.history') as { ops: EditOp[] };
        const index = history?.ops?.indexOf(this.selected) ?? -1;
        return index !== -1 ? { op: this.selected, index } : null;
    }

    private rebuild() {
        // The light, camera, relight and debug faces edit their node's settings in
        // place and announce each edit, one keystroke at a time, and it comes
        // back here. Rebuilding would take the face out from under the field
        // being typed in, and binding it again would write the setting back
        // over what is being typed - "0." read back as "0". The same node in
        // the same face needs nothing done.
        const current = this.currentOp();
        const same = !this.importSplat && !this.importAudio && current && this.shown &&
            principalOp(current.op) === this.shown.op && this.shown.panel.parentElement === this.body;
        if (same) {
            return;
        }

        // Anything else that rebuilds while a field is being typed in keeps
        // the field's focus and what was typed.
        const active = document.activeElement;
        const typing = active instanceof HTMLInputElement && (this.body.contains(active) || [...this.mounts.values()].some(el => el.contains(active))) ? active : null;
        const typed = typing?.value;
        try {
            this.build();
        } finally {
            if (typing?.isConnected) {
                if (typing.value !== typed) typing.value = typed;
                typing.focus({ preventScroll: true });
            }
        }

        const op = current ? principalOp(current.op) : null;
        const panel = [...this.mounts.values()].find(el => el.parentElement === this.body);
        const inPlace = op instanceof LightOp || op instanceof CameraOp || op instanceof RelightOp || op instanceof PrimitiveOp || op instanceof DebugViewOp;
        this.shown = panel && inPlace ? { op, panel } : null;
    }

    private build() {
        // take mounted panels out before clearing, or they are destroyed with
        // the chrome around them
        this.mounts.forEach(el => el.remove());
        this.body.replaceChildren();

        if (this.importSplat) {
            this.empty.hidden = true;
            this.buildImport(this.importSplat);
            return;
        }

        if (this.importAudio) {
            this.empty.hidden = true;
            this.buildAudioImport(this.importAudio);
            return;
        }

        const current = this.currentOp();
        if (!current) {
            this.empty.hidden = false;
            this.empty.textContent = 'no node selected';
            return;
        }

        const { op: outer, index } = current;
        // A transform arrives wrapped with the pivot placement that went with
        // it, so the node's settings are the ones inside the bundle.
        const op = principalOp(outer);

        // the cleanup and look nodes list their own settings
        if (isFieldNode(op)) {
            this.empty.hidden = true;
            this.buildFields(op, index);
            return;
        }

        // Both colour nodes show the same panel; what differs is whether it
        // edits the object's grade or the node's own.
        if (op.name === 'setSplatColor' || op instanceof ScopedColorOp) {
            const panel = this.mounts.get('colour');
            if (panel) {
                this.empty.hidden = true;
                (panel as any).bindNode?.(op instanceof ScopedColorOp ? op : null, index);
                this.body.appendChild(panel);
                if (op instanceof ScopedColorOp) {
                    this.stat('scope', `${op.affected < 0 ? 'not applied' : op.affected.toLocaleString()} selected`);
                }
                this.buildColourKeys(op);
                return;
            }
        }

        // track, stabilise, align, ground plane, time warp, motion scale and
        // motion blur: ahead of the transform and time faces, since align
        // and ground plane are transform nodes and time warp a time node
        if (buildMotionNode(op, index, this.kit())) {
            this.empty.hidden = true;
            return;
        }

        if (op instanceof SelectOp) {
            this.empty.hidden = true;
            this.buildSelect(op, index);
            return;
        }

        if (buildSelectionNodeFace(this.body, this.events, op, index)) {
            this.empty.hidden = true;
            return;
        }

        if (op instanceof EntityTransformOp || op instanceof TransformNodeOp) {
            this.empty.hidden = true;
            this.buildTransform(op, index);
            return;
        }

        if (op instanceof DeleteNodeOp) {
            this.empty.hidden = true;
            this.buildDelete(op, index);
            return;
        }

        if (op instanceof TimeOp) {
            this.empty.hidden = true;
            this.buildTime(op, index);
            return;
        }

        if (op instanceof SplitOp) {
            this.empty.hidden = true;
            this.buildSplit(op, index);
            return;
        }

        // merge, switch, layer and instance (combine-panel.ts)
        if (buildCombineFace(op, index, this.body, this.events)) {
            this.empty.hidden = true;
            return;
        }

        // a crop of photos has the image nodes' face; a crop of an object
        // is built here
        if (op instanceof CropOp && op.mode === '2d') {
            const panel = this.mounts.get('cropImage');
            if (panel) {
                this.empty.hidden = true;
                (panel as any).bindNode?.(op, index);
                this.body.appendChild(panel);
                return;
            }
        }

        if (op instanceof CropOp) {
            this.empty.hidden = true;
            this.buildCrop(op, index);
            return;
        }

        if (op instanceof CleanupOp) {
            this.empty.hidden = true;
            this.buildCleanup(op, index);
            return;
        }

        if (op instanceof DecimateOp) {
            this.empty.hidden = true;
            this.buildDecimate(op, index);
            return;
        }

        if (op instanceof SetShBandsOp) {
            this.empty.hidden = true;
            this.buildShBands(op, index);
            return;
        }

        if (op instanceof SplatsTransformOp) {
            this.empty.hidden = true;
            this.buildSplatsTransform(op);
            return;
        }

        // Last of the state ops, because crop, cleanup and decimate are all
        // StateOps too and each has real parameters - this is the fallback for
        // the ones that have none: delete, hide, and their inverses. What they
        // do have is a result, and how much they touched is worth knowing.
        if (op instanceof StateOp) {
            this.empty.hidden = true;
            this.buildStateOp(op);
            return;
        }

        if (op instanceof VoxeliseOp) {
            this.empty.hidden = true;
            const grid = op.output.grid;
            this.stat('grid', grid.dims.join(' × '));
            this.stat('cell size', grid.cellSize.toFixed(4));
            this.stat('filled', op.output.filled.toLocaleString());
            const note = document.createElement('div');
            note.className = 'nd-note';
            note.textContent = 'a grid of cells, not gaussians on a lattice. the source is hidden rather than removed - bypass to bring it back';
            this.body.appendChild(note);
            return;
        }

        if (op instanceof AddVoxelsOp) {
            this.empty.hidden = true;
            const grid = op.output.grid;
            this.stat('file', op.sourceName);
            this.stat('grid', grid.dims.join(' × '));
            this.stat('cell size', grid.cellSize.toFixed(4));
            this.stat('filled', op.output.filled.toLocaleString());
            return;
        }

        if (op instanceof CameraOp) {
            const panel = this.mounts.get('camera');
            if (panel) {
                this.empty.hidden = true;
                (panel as any).bindNode?.(op, index);
                this.body.appendChild(panel);
                return;
            }
        }

        if (op instanceof RelightOp) {
            const panel = this.mounts.get('relight');
            if (panel) {
                this.empty.hidden = true;
                (panel as any).bindNode?.(op, index);
                this.body.appendChild(panel);
                return;
            }
        }

        if (op instanceof DebugViewOp) {
            const panel = this.mounts.get('debug');
            if (panel) {
                this.empty.hidden = true;
                (panel as any).bindNode?.(op, index);
                this.body.appendChild(panel);
                return;
            }
        }

        if (op instanceof PrimitiveOp) {
            const panel = this.mounts.get('primitive');
            if (panel) {
                this.empty.hidden = true;
                (panel as any).bindNode?.(op, index);
                this.body.appendChild(panel);
                return;
            }
        }

        if (op instanceof LightOp) {
            const panel = this.mounts.get('light');
            if (panel) {
                this.empty.hidden = true;
                (panel as any).bindNode?.(op, index);
                this.body.appendChild(panel);
                return;
            }
        }

        // the RGB-D nodes: the import node before the capture import node it extends
        if (op instanceof RgbdImportOp) {
            this.empty.hidden = true;
            this.body.appendChild(buildRgbdImportFace(this.events, op));
            return;
        }
        if (op instanceof RgbdPointsOp) {
            this.empty.hidden = true;
            this.body.appendChild(buildRgbdPointsFace(this.events, op));
            return;
        }

        if (op instanceof DatasetOp) {
            const panel = this.mounts.get('dataset');
            if (panel) {
                this.empty.hidden = true;
                (panel as any).bindNode?.(op, index);
                this.body.appendChild(panel);
                return;
            }
        }

        if (op instanceof PoseOp) {
            const panel = this.mounts.get('pose');
            if (panel) {
                this.empty.hidden = true;
                (panel as any).bindNode?.(op, index);
                this.body.appendChild(panel);
                return;
            }
        }

        if (op instanceof ResizeOp) {
            const panel = this.mounts.get('resize');
            if (panel) {
                this.empty.hidden = true;
                (panel as any).bindNode?.(op, index);
                this.body.appendChild(panel);
                return;
            }
        }

        if (op instanceof TrainOp) {
            const panel = this.mounts.get('train');
            if (panel) {
                this.empty.hidden = true;
                (panel as any).bindNode?.(op, index);
                this.body.appendChild(panel);
                return;
            }
        }

        if (isInspectOp(op)) {
            this.empty.hidden = true;
            buildInspectNode(this.body, op, index, this.events, () => this.rebuild());
            return;
        }

        if (op instanceof OutputOp) {
            this.empty.hidden = true;
            this.buildOutput(op, index);
            return;
        }

        if (op instanceof SplatRenameOp) {
            this.empty.hidden = true;
            this.stat('from', op.oldName);
            this.stat('to', op.newName);
            return;
        }

        this.empty.hidden = false;
        this.empty.textContent = `${op.name} has no settings`;
    }

    /**
     * What an output node writes, and the button that writes it.
     *
     * Nothing here is an edit, so the settings are changed in place and the
     * pane simply redrawn - there is no history to replay for a node that
     * changes nothing.
     */
    private buildOutput(op: OutputOp, index: number) {
        const FORMATS: { type: OutputFileType, label: string, ext: string }[] = [
            { type: 'ply', label: 'ply', ext: '.ply' },
            { type: 'compressedPly', label: 'ply (compressed)', ext: '.compressed.ply' },
            { type: 'splat', label: 'splat', ext: '.splat' },
            { type: 'sog', label: 'sog', ext: '.sog' },
            { type: 'spz', label: 'spz', ext: '.spz' }
        ];

        const formatRow = this.row('format');
        const formats = document.createElement('div');
        formats.className = 'nd-choices';
        FORMATS.forEach(({ type, label, ext }) => {
            const b = document.createElement('button');
            b.className = 'nd-choice';
            b.type = 'button';
            b.textContent = label;
            if (op.settings.fileType === type) b.classList.add('nd-choice-active');
            b.addEventListener('click', () => {
                op.settings.fileType = type;
                // carry the name across, since the extension is the format's
                const base = op.settings.filename.replace(/(\.compressed)?\.(ply|splat|sog|spz)$/i, '');
                op.settings.filename = base + ext;
                this.rebuild();
            });
            formats.appendChild(b);
        });
        formatRow.appendChild(formats);
        this.body.appendChild(formatRow);

        const nameRow = this.row('file');
        const name = document.createElement('input');
        name.type = 'text';
        name.className = 'nd-text';
        name.value = op.settings.filename;
        name.addEventListener('keydown', e => e.stopPropagation());
        name.addEventListener('change', () => {
            op.settings.filename = name.value.trim() || op.settings.filename;
        });
        nameRow.appendChild(name);
        this.body.appendChild(nameRow);

        const bandsRow = this.row('sh bands');
        const bands = document.createElement('input');
        bands.type = 'range';
        bands.className = 'nd-slider';
        bands.min = '0';
        bands.max = '3';
        bands.step = '1';
        bands.value = `${op.settings.maxSHBands}`;
        const bandsOut = document.createElement('div');
        bandsOut.className = 'nd-value';
        bandsOut.textContent = `${op.settings.maxSHBands}`;
        bands.addEventListener('input', () => {
            bandsOut.textContent = bands.value;
        });
        bands.addEventListener('change', () => {
            op.settings.maxSHBands = parseInt(bands.value, 10);
        });
        bandsRow.appendChild(bands);
        bandsRow.appendChild(bandsOut);
        this.body.appendChild(bandsRow);

        const scopeRow = this.row('scope');
        const scope = document.createElement('button');
        scope.type = 'button';
        scope.className = 'nd-choice';
        scope.textContent = op.settings.selectedOnly ? 'selected only' : 'everything';
        if (op.settings.selectedOnly) scope.classList.add('nd-choice-active');
        scope.addEventListener('click', () => {
            op.settings.selectedOnly = !op.settings.selectedOnly;
            this.rebuild();
        });
        scopeRow.appendChild(scope);
        this.body.appendChild(scopeRow);

        const write = document.createElement('button');
        write.type = 'button';
        write.className = 'nd-action';
        write.textContent = 'write file';
        write.addEventListener('click', () => this.events.invoke('output.write', index));
        this.body.appendChild(write);

        const note = document.createElement('div');
        note.className = 'nd-note';
        note.textContent = 'writes the object as it stands at this point in the chain, not as it stands now';
        this.body.appendChild(note);
    }

    /**
     * A transform of the selected gaussians rather than of the object.
     *
     * Read-only. The op carries the matrix it applied along with a map of the
     * transform-palette slots it moved things between, and those two have to
     * agree - so changing the matrix here would mean rebuilding the map, which
     * is the gizmo's job rather than a text field's.
     */
    private buildSplatsTransform(op: SplatsTransformOp) {
        const m = op.transform;
        const t = new Vec3();
        const s = new Vec3();
        const r = new Quat();
        m.getTranslation(t);
        m.getScale(s);
        r.setFromMat4(m);
        const e = r.getEulerAngles();

        const trio = (label: string, v: { x: number, y: number, z: number }) => {
            this.stat(label, `${+v.x.toFixed(3)}, ${+v.y.toFixed(3)}, ${+v.z.toFixed(3)}`);
        };

        trio('moved by', t);
        trio('rotated by', e);
        trio('scaled by', s);

        const note = document.createElement('div');
        note.className = 'nd-note';
        note.textContent = 'applies to the gaussians that were selected here. drag the gizmo in the viewport to change it';
        this.body.appendChild(note);
    }

    /**
     * A slider whose change replays the node it belongs to.
     *
     * Only on release, never while dragging: each step re-resolves the op and
     * everything after it, which is far too much work to do per pixel.
     */
    private replaySlider(
        label: string,
        value: number,
        min: number,
        max: number,
        step: number,
        index: number,
        apply: (v: number) => void,
        format: (v: number) => string = v => `${v}`,
        key?: { op: EditOp, param: string },
        live?: (v: number, later: EditOp[]) => boolean
    ) {
        const row = this.row(label);
        const input = document.createElement('input');
        input.type = 'range';
        input.className = 'nd-slider';
        input.min = `${min}`;
        input.max = `${max}`;
        input.step = `${step}`;
        input.value = `${value}`;

        const readout = document.createElement('div');
        readout.className = 'nd-value';
        readout.textContent = format(value);

        // shown in place while dragging, once a frame, where the node can
        let pending = false;
        input.addEventListener('input', () => {
            readout.textContent = format(parseFloat(input.value));
            if (!live || pending) return;
            pending = true;
            requestAnimationFrame(() => {
                pending = false;
                const { ops, cursor } = this.events.invoke('edit.history') as { ops: EditOp[], cursor: number };
                if (ops[index] && index < cursor && !ops[index].bypassed) {
                    live(parseFloat(input.value), ops.slice(index + 1, cursor).filter(o => !o.bypassed));
                }
            });
        });
        // the change goes with the replay, not before it - see EditHistory.refresh
        input.addEventListener('change', () => {
            const v = parseFloat(input.value);
            this.events.invoke('edit.refresh', index, () => apply(v));
        });

        row.appendChild(input);
        row.appendChild(readout);
        if (key) this.keyControls(key.op, [key.param], row, label);
        this.body.appendChild(row);
    }

    /** A two-state button whose change replays the node. */
    private replayToggle(label: string, on: boolean, text: string, index: number, apply: () => void) {
        const row = this.row(label);
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'nd-choice';
        b.textContent = text;
        if (on) b.classList.add('nd-choice-active');
        b.addEventListener('click', () => {
            this.events.invoke('edit.refresh', index, apply);
        });
        row.appendChild(b);
        this.body.appendChild(row);
    }

    private buildCrop(op: CropOp, index: number) {
        // the mode follows from where the node sits: on an object's lane it
        // crops gaussians; '2d' is a crop node on a dataset wire
        const modeRow = this.row('mode');
        const mode = document.createElement('select');
        mode.className = 'nd-select';
        [['volume', 'volume'], ['2d', '2d (photos)']].forEach(([value, label]) => {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            option.disabled = value !== 'volume';
            mode.appendChild(option);
        });
        mode.value = 'volume';
        mode.title = '2d crops the photos on a dataset wire: add a crop node from an import or resize node\'s output';
        modeRow.appendChild(mode);
        this.body.appendChild(modeRow);

        const t = new Vec3();
        const s = new Vec3();
        op.transform.getTranslation(t);
        op.transform.getScale(s);

        const rebuild = () => {
            const m = new Mat4();
            m.setTRS(t, Quat.IDENTITY, s);
            op.setVolume(op.shape, m, op.keepInside);
        };

        // neutral: what a middle click puts back - a volume at the origin,
        // a unit across
        const triple = (label: string, v: Vec3, neutral: number, param: string) => {
            const row = this.row(label);
            const fields = (['x', 'y', 'z'] as const).map((axis) => {
                const input = document.createElement('input');
                input.type = 'number';
                input.className = 'nd-num';
                input.step = '0.05';
                input.value = `${+v[axis].toFixed(4)}`;
                fieldDefault(input, neutral);
                input.addEventListener('keydown', e => e.stopPropagation());
                input.addEventListener('change', () => {
                    this.events.invoke('edit.refresh', index, () => {
                        (['x', 'y', 'z'] as const).forEach((a, i) => {
                            v[a] = parseFloat(fields[i].value) || 0;
                        });
                        rebuild();
                    });
                });
                row.appendChild(input);
                return input;
            });
            this.keyControls(op, ['x', 'y', 'z'].map(a => `${param}.${a}`), row, label);
            this.body.appendChild(row);
        };

        this.replayToggle('shape', op.shape === 'sphere', op.shape, index, () => {
            op.setVolume(op.shape === 'box' ? 'sphere' : 'box', op.transform, op.keepInside);
        });
        this.replayToggle('keep', op.keepInside, op.keepInside ? 'inside' : 'outside', index, () => {
            op.setVolume(op.shape, op.transform, !op.keepInside);
        });

        triple('centre', t, 0, 'centre');
        triple('size', s, 1, 'size');

        this.stat('removed', op.affected < 0 ? 'not applied' : op.affected.toLocaleString());
    }

    private buildCleanup(op: CleanupOp, index: number) {
        this.replaySlider('neighbours', op.neighbours, 4, 64, 1, index, (v) => {
            op.setParams(Math.round(v), op.deviations);
        });
        this.replaySlider('spread', op.deviations, 0.25, 4, 0.05, index, (v) => {
            op.setParams(op.neighbours, v);
        }, v => v.toFixed(2));

        this.stat('removed', op.affected < 0 ? 'not applied' : op.affected.toLocaleString());

        const note = document.createElement('div');
        note.className = 'nd-note';
        note.textContent = 'removes gaussians sitting further from their neighbours than most. lower spread removes more';
        this.body.appendChild(note);
    }

    private buildDecimate(op: DecimateOp, index: number) {
        this.replaySlider('keep', op.fraction, 0.01, 1, 0.01, index, (v) => {
            op.setFraction(v);
        }, v => `${Math.round(v * 100)}%`);
        this.replayToggle('rank', op.spread, op.spread ? 'per region' : 'overall', index, () => {
            op.setSpread(!op.spread);
        });

        this.stat('removed', op.affected < 0 ? 'not applied' : op.affected.toLocaleString());

        const note = document.createElement('div');
        note.className = 'nd-note';
        note.textContent = 'drops the least important first - faint and small before bright and large. per region keeps the same share everywhere, so no region is emptied for another';
        this.body.appendChild(note);
    }

    private buildShBands(op: SetShBandsOp, index: number) {
        this.replaySlider('bands', op.newBands, 0, 3, 1, index, (v) => {
            op.newBands = Math.round(v);
        });

        const note = document.createElement('div');
        note.className = 'nd-note';
        note.textContent = 'fewer bands means a smaller file and flatter view-dependent shading. 0 keeps colour only';
        this.body.appendChild(note);
    }

    /** What a state op did, and a note on what it means to bypass it. */
    private buildStateOp(op: StateOp) {
        const NOTES: Record<string, string> = {
            deleteSelection: 'removes what was selected here. bypass to keep it',
            reset: 'brings back what earlier nodes deleted',
            hideSelection: 'hides what was selected here',
            unhideAll: 'reveals everything hidden further up',
            selectAll: 'selects every splat that is not hidden or deleted',
            selectNone: 'clears the selection',
            selectInvert: 'swaps selected for unselected'
        };

        const n = op.affected;
        this.stat('splats', n < 0 ? 'not applied' : n.toLocaleString());

        const note = document.createElement('div');
        note.className = 'nd-note';
        note.textContent = NOTES[op.name] ?? 'no settings';
        this.body.appendChild(note);
    }

    /**
     * The object's placement. Editing writes into the op's target transform
     * and replays from there, so moving a node that other edits stand on
     * rebuilds them rather than stranding them.
     */
    private buildTransform(op: EntityTransformOp | TransformNodeOp, index: number) {
        // a transform node keeps the angles as they were typed
        const node = op instanceof TransformNodeOp ? op : null;
        const euler = node ? node.euler : op.newt.rotation.getEulerAngles();

        // Only while nothing after the node places the object too: what the
        // object shows is then this node's doing, and can be shown without
        // replaying. With a later transform in the way it waits for the replay.
        const { ops, cursor } = this.events.invoke('edit.history') as { ops: EditOp[], cursor: number };
        // A light, a primitive, a camera or a pose node's cameras the same.
        const placed = node ? node.subject : op.splat;
        const live = !!node && !ops.slice(index + 1, cursor).some(later => placedBy(later) === placed && !later.bypassed);

        // neutral: what a middle click puts back; step: what a wheel notch
        // or a few pixels of drag move it by
        const triple = (
            label: string,
            values: number[],
            neutral: number,
            step: number,
            apply: (v: number[]) => void,
            param?: string
        ) => {
            const row = this.row(label);
            const fields = values.map((value, i) => {
                const input = document.createElement('input');
                input.type = 'number';
                input.className = 'nd-num';
                input.step = String(step);
                input.value = `${+value.toFixed(4)}`;
                fieldDefault(input, neutral);
                input.addEventListener('keydown', e => e.stopPropagation());
                input.addEventListener('change', () => {
                    const next = fields.map(f => parseFloat(f.value) || 0);
                    this.events.invoke('edit.refresh', index, () => apply(next));
                });
                // a transform node follows the field while it is dragged or
                // typed in; the replay comes when the number settles
                if (live) {
                    input.addEventListener('input', () => {
                        if (fields.some(f => !Number.isFinite(parseFloat(f.value)))) return;
                        apply(fields.map(f => parseFloat(f.value)));
                        node.preview();
                        // what draws a pose node's cameras redraws
                        this.events.fire('transform.preview', node);
                    });
                }
                row.appendChild(input);
                return input;
            });
            // a transform node's axes can be keyed (keyframe-params.ts)
            if (node && param) this.keyControls(node, ['x', 'y', 'z'].map(a => `${param}.${a}`), row, label);
            this.body.appendChild(row);
        };

        triple('position', [op.newt.position.x, op.newt.position.y, op.newt.position.z], 0, 0.01, (v) => {
            op.newt.position.set(v[0], v[1], v[2]);
        }, 'position');

        triple('rotation', [euler.x, euler.y, euler.z], 0, 1, (v) => {
            if (node) {
                node.setRotation(v[0], v[1], v[2]);
            } else {
                op.newt.rotation.setFromEulerAngles(v[0], v[1], v[2]);
            }
        }, 'rotation');

        triple('scale', [op.newt.scale.x, op.newt.scale.y, op.newt.scale.z], 1, 0.01, (v) => {
            // a zero scale collapses the object and cannot be undone by typing,
            // because every later value multiplies through it
            op.newt.scale.set(v[0] || 1e-4, v[1] || 1e-4, v[2] || 1e-4);
        }, 'scale');

        if (!node) return;

        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'nd-action';
        reset.textContent = i18n.t('node.transform.reset');
        reset.disabled = node.identity;
        reset.addEventListener('click', () => {
            this.events.invoke('edit.refresh', index, () => node.reset());
        });
        this.body.appendChild(reset);

        const note = document.createElement('div');
        note.className = 'nd-note';
        // a pose node's cameras, a light's or a camera's aim, or an object
        const subject = node.subject;
        note.textContent = i18n.t(subject instanceof PoseOp ? 'node.transform.cameras-note' :
            (subject instanceof SceneLight || subject instanceof SceneCamera ? 'node.transform.aim-note' : 'node.transform.note'));
        this.body.appendChild(note);
    }

    /**
     * A delete node: which side of the selection it removes, and how many
     * that came to. The selection is whatever the select nodes above it
     * leave, so there is nothing here to say which gaussians - only which
     * side.
     */
    private buildDelete(op: DeleteNodeOp, index: number) {
        const row = this.row(i18n.t('node.delete.what'));
        const choices = document.createElement('div');
        choices.className = 'nd-choices';
        (['selected', 'unselected'] as const).forEach((what) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'nd-choice';
            b.textContent = i18n.t(`node.delete.${what}`);
            if (op.what === what) b.classList.add('nd-choice-active');
            b.addEventListener('click', () => {
                if (op.what !== what) this.events.invoke('edit.refresh', index, () => op.setWhat(what));
            });
            choices.appendChild(b);
        });
        row.appendChild(choices);
        this.body.appendChild(row);

        const n = op.affected;
        this.stat(i18n.t('node.delete.removed'), n < 0 ? i18n.t('node.delete.not-applied') : n.toLocaleString());

        const note = document.createElement('div');
        note.className = 'nd-note';
        note.textContent = i18n.t(n >= 0 && op.selectedIn === 0 ? 'node.delete.none' : 'node.delete.note');
        this.body.appendChild(note);
    }

    /** A number typed into a node; the change replays the node. */
    private replayNumber(label: string, value: number, step: number, neutral: number, index: number, apply: (v: number) => void, key?: { op: EditOp, param: string }) {
        const row = this.row(label);
        const input = document.createElement('input');
        input.type = 'number';
        input.className = 'nd-num';
        input.step = String(step);
        input.value = `${+value.toFixed(4)}`;
        fieldDefault(input, neutral);
        input.addEventListener('keydown', e => e.stopPropagation());
        input.addEventListener('change', () => {
            const v = parseFloat(input.value);
            if (Number.isFinite(v)) this.events.invoke('edit.refresh', index, () => apply(v));
        });
        row.appendChild(input);
        if (key) this.keyControls(key.op, [key.param], row, label);
        this.body.appendChild(row);
    }

    /**
     * The key buttons of a row's keyable fields (keyframes.ts), one per
     * parameter; the parameters a row has several fields for share one
     * button per field. A parameter the op does not describe adds nothing.
     */
    private keyControls(op: EditOp, params: string[], row: HTMLElement, label: string) {
        if (params.length === 1) {
            addKeyControls(this.events, op, params[0], row, this.body, label);
            return;
        }
        const keys = document.createElement('div');
        keys.className = 'kf-keys';
        // under the row, a button under each field; put there before the
        // curves look for it (they go in after it, in the same way)
        queueMicrotask(() => {
            if (keys.childElementCount) row.after(keys);
        });
        params.forEach((param) => {
            addKeyControls(this.events, op, param, keys, this.body, `${label} ${param.split('.').pop()}`);
        });
    }

    /**
     * The keys of a scoped colour node: the colour panel above edits the
     * grade, and each of its numbers can be keyed here.
     */
    private buildColourKeys(op: EditOp) {
        const title = document.createElement('div');
        title.className = 'nd-note';
        title.textContent = i18n.t('keyframes.colour');
        this.body.appendChild(title);
        const PARAMS: [string, string][] = [
            ['temperature', 'panel.colors.temperature'],
            ['saturation', 'panel.colors.saturation'],
            ['exposure', 'panel.colors.exposure'],
            ['brightness', 'panel.colors.brightness'],
            ['blackPoint', 'panel.colors.black-point'],
            ['whitePoint', 'panel.colors.white-point'],
            ['transparency', 'panel.colors.transparency']
        ];
        PARAMS.forEach(([param, text]) => {
            const label = i18n.t(text);
            const row = this.row(label);
            const value = document.createElement('div');
            value.className = 'nd-value kf-grow';
            const v = paramOf(op, param)?.get(op) ?? 0;
            value.textContent = (+v.toFixed(3)).toString();
            row.appendChild(value);
            addKeyControls(this.events, op, param, row, this.body, label);
            this.body.appendChild(row);
        });
    }

    /** One of a few named settings; picking another replays the node. */
    private replayChoice<T extends string>(label: string, options: [T, string][], value: T, index: number, apply: (v: T) => void) {
        const row = this.row(label);
        const choices = document.createElement('div');
        choices.className = 'nd-choices';
        options.forEach(([option, text]) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'nd-choice';
            b.textContent = text;
            if (option === value) b.classList.add('nd-choice-active');
            b.addEventListener('click', () => {
                if (option !== value) this.events.invoke('edit.refresh', index, () => apply(option));
            });
            choices.appendChild(b);
        });
        row.appendChild(choices);
        this.body.appendChild(row);
    }

    /**
     * A time node: its settings, how long the sequence it is given is and
     * how long the one it leaves, and what it does. On a 3D model it says
     * that it does nothing.
     */
    private buildTime(op: TimeOp, index: number) {
        const frames = op.framesIn;

        if (op instanceof TrimOp) {
            const [a, b] = op.range;
            this.replayNumber(i18n.t('node.trim.in'), a, 1, 0, index, (v) => {
                op.map.in = Math.max(0, Math.round(v));
            });
            this.replayNumber(i18n.t('node.trim.out'), Number.isFinite(b) ? b : 0, 1, Math.max(0, frames - 1), index, (v) => {
                op.map.out = Math.max(0, Math.round(v));
            });
        }

        if (op instanceof RetimeOp) {
            this.replayNumber(i18n.t('node.retime.speed'), op.map.factor, 0.05, 1, index, (v) => {
                if (v > 0) op.map.speed = v;
            });
            this.replayChoice(i18n.t('node.retime.direction'), [
                ['forward', i18n.t('node.retime.forward')],
                ['reverse', i18n.t('node.retime.reverse')]
            ], op.map.reverse ? 'reverse' : 'forward', index, (v) => {
                op.map.reverse = v === 'reverse';
            });
        }

        if (op instanceof LoopOp) {
            this.replayChoice<LoopMode>(i18n.t('node.loop.mode'), [
                ['none', i18n.t('node.loop.none')],
                ['loop', i18n.t('node.loop.loop')],
                ['pingpong', i18n.t('node.loop.pingpong')]
            ], op.map.mode, index, (v) => {
                op.map.mode = v;
            });
            this.replayNumber(i18n.t('node.loop.count'), op.map.repeats, 1, 1, index, (v) => {
                op.map.count = Math.max(1, Math.round(v));
            });
        }

        if (op instanceof FreezeOp) {
            this.replayNumber(i18n.t('node.freeze.frame'), Math.round(op.map.frame) || 0, 1, 0, index, (v) => {
                op.map.frame = Math.max(0, Math.round(v));
            });
        }

        if (op instanceof OffsetOp) {
            this.replayNumber(i18n.t('node.offset.frames'), op.map.shift, 1, 0, index, (v) => {
                op.map.frames = Math.round(v);
            });
            this.replayChoice<OffsetOutside>(i18n.t('node.offset.outside'), [
                ['hide', i18n.t('node.offset.hide')],
                ['hold', i18n.t('node.offset.hold')]
            ], op.map.outside, index, (v) => {
                op.map.outside = v;
            });
        }

        const note = (key: string) => {
            const el = document.createElement('div');
            el.className = 'nd-note';
            el.textContent = i18n.t(key);
            this.body.appendChild(el);
        };

        if (!op.moving) {
            note('node.time.still');
            return;
        }
        this.stat(i18n.t('node.time.frames'), frames < 0 ? i18n.t('node.time.not-applied') : `${frames} \u2192 ${op.framesOut}`);
        note(`node.${op.name.replace(/Node$/, '')}.note`);
        note('node.time.note');
    }

    /**
     * A split node: whether the selection moves out of the source or is
     * copied, and how many gaussians that came to.
     */
    private buildSplit(op: SplitOp, index: number) {
        this.replayChoice(i18n.t('node.split.what'), [
            ['move', i18n.t('node.split.move')],
            ['copy', i18n.t('node.split.copy')]
        ], op.mode, index, (v) => {
            op.mode = v;
        });

        const n = op.selectedIn;
        this.stat(i18n.t('node.split.count'), n < 0 ? i18n.t('node.split.not-applied') : n.toLocaleString());

        const note = (key: string) => {
            const el = document.createElement('div');
            el.className = 'nd-note';
            el.textContent = i18n.t(key);
            this.body.appendChild(el);
        };
        note(n === 0 ? 'node.split.none' : 'node.split.note');
        if (op.inputs?.[0]?.motion) note('node.split.note-4d');
    }

    /**
     * A node that lists its own settings (look/fields.ts): each one
     * drawn with the same rows the other nodes use, and each change replays
     * the node. Labels, option texts and notes are i18n keys.
     */
    private buildFields(op: FieldNode, index: number) {
        const scene = (window as any).scene;
        const t = (key: string) => (key.startsWith('node.') ? i18n.t(key) : key);
        op.fields(scene).forEach((field: FieldSpec) => {
            switch (field.kind) {
                case 'slider':
                    this.replaySlider(t(field.label), field.value, field.min, field.max, field.step, index, field.apply, field.format ? v => t(field.format(v)) : undefined,
                        field.param ? { op: op as unknown as EditOp, param: field.param } : undefined, field.live);
                    break;
                case 'number':
                    this.replayNumber(t(field.label), field.value, field.step, field.neutral, index, field.apply, field.param ? { op: op as unknown as EditOp, param: field.param } : undefined);
                    break;
                case 'choice':
                    this.replayChoice(t(field.label), field.options.map(([v, text]) => [v, t(text)] as [string, string]), field.value, index, field.apply);
                    break;
                case 'colour': {
                    const row = this.row(t(field.label));
                    const input = document.createElement('input');
                    input.type = 'color';
                    input.className = 'nd-colour';
                    const hex = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0');
                    input.value = `#${field.value.map(hex).join('')}`;
                    input.addEventListener('change', () => {
                        const v = input.value;
                        const rgb = [1, 3, 5].map(i => parseInt(v.slice(i, i + 2), 16) / 255) as [number, number, number];
                        this.events.invoke('edit.refresh', index, () => field.apply(rgb));
                    });
                    row.appendChild(input);
                    this.body.appendChild(row);
                    break;
                }
                case 'object': {
                    const row = this.row(t(field.label));
                    const select = document.createElement('select');
                    select.className = 'nd-select';
                    const splats = ((this.events.invoke('scene.allSplats') ?? []) as Splat[]).filter(s => s !== field.exclude);
                    const none = document.createElement('option');
                    none.value = '-1';
                    none.textContent = i18n.t('node.look.none');
                    select.appendChild(none);
                    splats.forEach((s, i) => {
                        const option = document.createElement('option');
                        option.value = String(i);
                        option.textContent = s.name;
                        select.appendChild(option);
                    });
                    select.value = String(splats.indexOf(field.value));
                    select.addEventListener('keydown', e => e.stopPropagation());
                    select.addEventListener('change', () => {
                        const picked = splats[parseInt(select.value, 10)] ?? null;
                        this.events.invoke('edit.refresh', index, () => field.apply(picked));
                    });
                    row.appendChild(select);
                    this.body.appendChild(row);
                    break;
                }
                case 'stat':
                    this.stat(t(field.label), field.raw ? field.value : t(field.value));
                    break;
                case 'note': {
                    const el = document.createElement('div');
                    el.className = 'nd-note';
                    el.textContent = t(field.text);
                    this.body.appendChild(el);
                    break;
                }
            }
        });
    }

    /** What a face built elsewhere (motion-node-panel.ts) builds its rows with. */
    private kit(): PanelKit {
        return {
            events: this.events,
            body: this.body,
            row: label => this.row(label),
            stat: (label, value) => this.stat(label, value),
            note: (text) => {
                const el = document.createElement('div');
                el.className = 'nd-note';
                el.textContent = text;
                this.body.appendChild(el);
            },
            number: (label, value, step, neutral, index, apply, key) => this.replayNumber(label, value, step, neutral, index, apply, key),
            choice: (label, options, value, index, apply) => this.replayChoice(label, options, value, index, apply)
        };
    }

    private row(label: string): HTMLElement {
        const row = document.createElement('div');
        row.className = 'nd-row';
        const text = document.createElement('div');
        text.className = 'nd-row-label';
        text.textContent = label;
        row.appendChild(text);
        return row;
    }

    /** A read-only figure, right-aligned against its label. */
    private stat(label: string, value: string) {
        const row = this.row(label);
        const el = document.createElement('div');
        el.className = 'nd-value';
        el.textContent = value;
        row.appendChild(el);
        this.body.appendChild(row);
    }

    /**
     * An import node's settings are the object it brought in: what it is
     * called, whether it is showing, and what it contains.
     */
    private buildImport(splat: Splat) {
        const nameRow = this.row('name');
        const name = document.createElement('input');
        name.type = 'text';
        name.className = 'nd-text';
        name.value = splat.name ?? '';
        const commitName = () => {
            const next = name.value.trim();
            if (next && next !== splat.name) {
                this.events.fire('edit.add', new SplatRenameOp(splat, next));
            }
        };
        name.addEventListener('change', commitName);
        name.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') name.blur();
        });
        nameRow.appendChild(name);
        this.body.appendChild(nameRow);

        const visRow = this.row('visible');
        const vis = document.createElement('button');
        vis.type = 'button';
        vis.className = 'nd-choice';
        vis.textContent = splat.visible ? 'shown' : 'hidden';
        if (splat.visible) vis.classList.add('nd-choice-active');
        vis.addEventListener('click', () => {
            splat.visible = !splat.visible;
        });
        visRow.appendChild(vis);
        this.body.appendChild(visRow);

        const total = splat.splatData?.numSplats ?? 0;
        this.stat('gaussians', total.toLocaleString());
        this.stat('selected', (splat.numSelected ?? 0).toLocaleString());
        this.stat('hidden', (splat.numLocked ?? 0).toLocaleString());
        this.stat('deleted', (splat.numDeleted ?? 0).toLocaleString());

        // the audio output: the tracks the import brought in with the object
        const tracks = (this.events.invoke('audio.of', splat) ?? []) as SceneAudio[];
        tracks.forEach(track => this.body.appendChild(this.audioFace(track)));
    }

    /** an audio file's import node: its name and its one track */
    private buildAudioImport(track: SceneAudio) {
        this.stat('name', track.name);
        this.body.appendChild(this.audioFace(track));
    }

    private audioFace(track: SceneAudio) {
        let face = this.audioFaces.get(track);
        if (!face) {
            face = new AudioFace(this.events);
            this.audioFaces.set(track, face);
        }
        face.bindTrack(track);
        return face.dom;
    }

    /**
     * A select node's settings: which tool authors it, and the gestures it is
     * made of. Every gesture lands in the node being worked on, so the list
     * grows rather than the graph.
     *
     * The tool buttons fire the same events the viewport toolbar does - there
     * is one set of selection controls, reachable from either place.
     */
    private buildSelect(op: SelectOp, index: number) {
        const active = this.events.invoke('tool.active');

        const toolRow = this.row('tool');
        const tools = document.createElement('div');
        tools.className = 'nd-choices';
        SELECT_TOOLS.forEach(({ id, label, event }) => {
            const b = document.createElement('button');
            b.className = 'nd-choice';
            b.type = 'button';
            b.textContent = label;
            if (active === id) b.classList.add('nd-choice-active');
            b.addEventListener('click', () => this.events.fire(event));
            tools.appendChild(b);
        });
        toolRow.appendChild(tools);
        this.body.appendChild(toolRow);

        // the mesh input: a primitive wired in, taken ahead of the steps,
        // with how it combines and a way to cut it loose
        const meshRow = this.row('mesh');
        meshRow.classList.add('nd-step');
        if (op.mesh) {
            const mesh = op.mesh;
            const modes = document.createElement('div');
            modes.className = 'nd-choices';
            SELECT_MODES.forEach(({ mode, label }) => {
                const b = document.createElement('button');
                b.className = 'nd-choice';
                b.type = 'button';
                b.textContent = label;
                if (mesh.mode === mode) b.classList.add('nd-choice-active');
                b.addEventListener('click', () => this.events.fire('select.meshMode', op, mode as SelectMode));
                modes.appendChild(b);
            });
            meshRow.appendChild(modes);

            const by = document.createElement('div');
            by.className = 'nd-value nd-step-by';
            by.textContent = mesh.used ? mesh.source.name : `${mesh.source.name} (gone)`;
            by.title = mesh.used ? `inside ${mesh.source.name}` : `${mesh.source.name} is not in the scene, so the input is skipped`;
            meshRow.appendChild(by);

            const drop = document.createElement('button');
            drop.type = 'button';
            drop.className = 'nd-drop';
            drop.textContent = '×';
            drop.title = 'disconnect the mesh';
            drop.addEventListener('click', () => this.events.fire('graph.disconnect', op, 'mesh'));
            meshRow.appendChild(drop);
        } else {
            const none = document.createElement('div');
            none.className = 'nd-value';
            none.textContent = 'none - wire a box, sphere or cylinder into it';
            meshRow.appendChild(none);
        }
        this.body.appendChild(meshRow);

        if (!op.steps.length) {
            const note = document.createElement('div');
            note.className = 'nd-note';
            note.textContent = op.mesh ? 'no steps - draw in the viewport to refine it' : 'empty - pick a tool and draw in the viewport';
            this.body.appendChild(note);
            return;
        }

        // The steps, oldest first. Each is a gesture that went into this node,
        // with the mode it combined by and a way to drop it again.
        op.steps.forEach((step, i) => {
            const row = this.row(i === 0 ? 'steps' : '');
            row.classList.add('nd-step');

            const modes = document.createElement('div');
            modes.className = 'nd-choices';
            SELECT_MODES.forEach(({ mode, label }) => {
                // the first step has nothing before it to combine with, so it
                // is a plain replacement whatever it was drawn as
                if (i === 0 && mode !== 'set') return;
                const b = document.createElement('button');
                b.className = 'nd-choice';
                b.type = 'button';
                b.textContent = label;
                if (step.mode === mode) b.classList.add('nd-choice-active');
                b.addEventListener('click', () => {
                    const steps = op.steps.map((s, j) => (j === i ? { ...s, mode: mode as SelectMode } : s));
                    this.events.invoke('edit.reselect', index, steps);
                });
                modes.appendChild(b);
            });
            row.appendChild(modes);

            const by = document.createElement('div');
            by.className = 'nd-value nd-step-by';
            by.textContent = describeQuery(step.query);
            by.title = describeQuery(step.query);
            row.appendChild(by);

            const drop = document.createElement('button');
            drop.type = 'button';
            drop.className = 'nd-drop';
            drop.textContent = '×';
            drop.title = 'remove this step';
            drop.addEventListener('click', () => {
                this.events.invoke('edit.reselect', index, op.steps.filter((_, j) => j !== i));
            });
            row.appendChild(drop);

            this.body.appendChild(row);
        });

        // parameters belong to the last step, which is the one just drawn
        const last = op.steps[op.steps.length - 1];
        if (isParametric(last.query)) {
            this.buildQueryFields(op, index);
        } else {
            const note = document.createElement('div');
            note.className = 'nd-note';
            note.textContent = 'a stored hit set - draw again to replace it';
            this.body.appendChild(note);
        }
    }

    /** Numeric fields for the last step, where its query kind has any. */
    private buildQueryFields(op: SelectOp, index: number) {
        const at = op.steps.length - 1;
        const query = op.steps[at].query;

        // a field edits one step in place, leaving the rest of the list alone
        const withQuery = (next: SelectQuery) => {
            return op.steps.map((s, j) => (j === at ? { ...s, query: next } : s));
        };

        const slider = (label: string, value: number, min: number, max: number, step: number, apply: (v: number) => SelectQuery) => {
            const row = this.row(label);
            const input = document.createElement('input');
            input.type = 'range';
            input.className = 'nd-slider';
            input.min = `${min}`;
            input.max = `${max}`;
            input.step = `${step}`;
            input.value = `${value}`;

            const readout = document.createElement('div');
            readout.className = 'nd-value';
            readout.textContent = value.toFixed(3);

            // live while dragging would re-run the whole tail of the history on
            // every pixel, so the query is only replaced when the drag ends
            input.addEventListener('input', () => {
                readout.textContent = parseFloat(input.value).toFixed(3);
            });
            input.addEventListener('change', () => {
                this.events.invoke('edit.reselect', index, withQuery(apply(parseFloat(input.value))));
            });

            row.appendChild(input);
            row.appendChild(readout);
            this.body.appendChild(row);
        };

        if (query.kind === 'color') {
            slider('threshold', query.threshold, 0, 1, 0.001, v => ({ ...query, threshold: v }));

            const swatch = this.row('reference');
            const chip = document.createElement('div');
            chip.className = 'nd-swatch';
            chip.style.backgroundColor = `rgb(${Math.round(query.ref.r * 255)}, ${Math.round(query.ref.g * 255)}, ${Math.round(query.ref.b * 255)})`;
            swatch.appendChild(chip);
            this.body.appendChild(swatch);
        }

        if (query.kind === 'point') {
            slider('radius', query.size, 1, 64, 1, v => ({ ...query, size: v }));
        }

        if (query.kind === 'range') {
            slider('from', query.rangeStart, 0, query.numBins, 1, v => ({ ...query, rangeStart: Math.round(v) }));
            slider('to', query.rangeEnd, 0, query.numBins, 1, v => ({ ...query, rangeEnd: Math.round(v) }));
        }

        if (query.kind === 'sphere' || query.kind === 'box') {
            const note = document.createElement('div');
            note.className = 'nd-note';
            note.textContent = 'move the gizmo in the viewport to change the volume';
            this.body.appendChild(note);
        }
    }
}

export { NodePanel };
