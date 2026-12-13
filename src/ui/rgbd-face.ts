import { i18n } from './localization';
import { fieldDefault } from './value-fields';
import type { Events } from '../events';
import { PackedVideoReader } from '../rgbd/packed-video';
import type { RgbdImportOp, RgbdPointsOp } from '../rgbd/rgbd-ops';
import type { RgbdFrameSource } from '../rgbd/rgbd-source';
import { defaultRgbdSettings, PACKED_ENCODINGS, PACKED_LAYOUTS, type RgbdSettings } from '../rgbd/rgbd-types';

/**
 * The node pane's faces for the two RGB-D nodes: the import node (what
 * the recording is, how a packed video is read, and reading a video the
 * other way) and the points node (how its pixels become gaussians).
 */

const t = (key: string) => i18n.t(`rgbd.${key}`);

/** rows in the node pane's style, editing a settings object through `apply` */
const kit = (root: HTMLElement, settings: RgbdSettings, apply: (given: Partial<RgbdSettings>) => void) => {
    const defaults = defaultRgbdSettings();
    const row = (label: string) => {
        const el = document.createElement('div');
        el.className = 'nd-row';
        const text = document.createElement('div');
        text.className = 'nd-row-label';
        text.textContent = label;
        el.appendChild(text);
        root.appendChild(el);
        return el;
    };
    const stat = (label: string, value: string) => {
        const el = document.createElement('div');
        el.className = 'nd-value';
        el.textContent = value;
        row(label).appendChild(el);
    };
    const note = (text: string) => {
        const el = document.createElement('div');
        el.className = 'nd-note';
        el.textContent = text;
        root.appendChild(el);
    };
    const heading = (text: string) => {
        const el = document.createElement('div');
        el.className = 'nd-section';
        el.textContent = text;
        root.appendChild(el);
    };
    const number = (label: string, key: keyof RgbdSettings, step: number, title?: string) => {
        const el = row(label);
        if (title) el.title = title;
        const input = document.createElement('input');
        input.type = 'number';
        input.className = 'nd-num';
        input.step = String(step);
        input.value = `${+(settings[key] as number).toFixed(4)}`;
        fieldDefault(input, defaults[key] as number);
        input.addEventListener('keydown', e => e.stopPropagation());
        input.addEventListener('change', () => {
            const v = parseFloat(input.value);
            if (Number.isFinite(v) && v !== settings[key]) apply({ [key]: v });
        });
        el.appendChild(input);
    };
    const choice = <T extends string | boolean>(label: string, key: keyof RgbdSettings, options: { value: T, label: string }[]) => {
        const el = row(label);
        const group = document.createElement('div');
        group.className = 'nd-choices';
        options.forEach(({ value, label: text }) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'nd-choice';
            b.textContent = text;
            if (settings[key] === value) b.classList.add('nd-choice-active');
            b.addEventListener('click', () => {
                if (settings[key] !== value) apply({ [key]: value });
            });
            group.appendChild(b);
        });
        el.appendChild(group);
    };
    const button = (label: string, text: string, title: string, action: () => void) => {
        const el = row(label);
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'nd-choice';
        b.textContent = text;
        b.title = title;
        b.addEventListener('click', action);
        el.appendChild(b);
    };
    return { row, stat, note, heading, number, choice, button };
};

const logError = (p: any) => p?.catch?.((e: unknown) => console.error(e));

/** the RGB-D import node: the recording, its streams, its packing */
const buildRgbdImportFace = (events: Events, op: RgbdImportOp): HTMLElement => {
    const root = document.createElement('div');
    root.className = 'nd-rgbd';
    const ui = kit(root, op.packing, given => logError(events.invoke('rgbd.applyPacking', op, given)));
    const info = op.info;

    ui.heading(t('heading'));
    ui.stat(t('source'), info ? `${op.origin.name} (${info.format})` : op.origin.name);
    if (op.status) ui.note(op.status);
    if (info) {
        const k = info.intrinsics;
        ui.stat(t('resolution'), info.colorWidth === k.width && info.colorHeight === k.height ?
            `${k.width} x ${k.height}` :
            `${t('depth')} ${k.width} x ${k.height}, ${t('colour')} ${info.colorWidth} x ${info.colorHeight}`);
        ui.stat(t('frames'), info.frameCount.toLocaleString());
        ui.stat(t('fps'), `${+info.fps.toFixed(2)}`);
        ui.stat(t('depth-range'), info.depthRange ? `${info.depthRange[0].toFixed(2)} - ${info.depthRange[1].toFixed(2)} m` : '-');
        ui.stat(t('intrinsics'), `fx ${k.fx.toFixed(1)}  fy ${k.fy.toFixed(1)}  cx ${k.cx.toFixed(1)}  cy ${k.cy.toFixed(1)}`);
        ui.stat(t('poses'), info.hasPoses ? t('yes') : t('no'));
        ui.stat(t('outputs'), op.outputPorts.map(o => o.label).join(', '));
    }

    // turned and mirrored at decode, for every output: a phone held upright
    // records its frames on their side
    if (op.reader) {
        const turn = op.packing.rotate;
        ui.button(t('rotate'), `${turn}\u00b0`, t('rotate-tip'), () => logError(events.invoke('rgbd.applyPacking', op, { rotate: (turn + 90) % 360 })));
        ui.choice(t('flip'), 'flip', [{ value: false, label: t('no') }, { value: true, label: t('yes') }]);
    }

    // how a packed video is packed
    if (op.reader instanceof PackedVideoReader) {
        ui.choice(t('layout'), 'layout', PACKED_LAYOUTS.map(value => ({ value, label: t(`layout-${value}`) })));
        ui.choice(t('encoding'), 'encoding', PACKED_ENCODINGS.map(value => ({ value, label: t(`encoding-${value}`) })));
        ui.number(t('range-near'), 'rangeNear', 0.1);
        ui.number(t('range-far'), 'rangeFar', 0.1);
        if (!op.reader.hints.intrinsics) ui.number(t('fov'), 'fov', 1, t('fov-tip'));
    }

    // a video read the wrong way: camera footage for the capture path instead
    if (op.origin.kind === 'video') {
        ui.button(t('read-as'), t('to-capture'), t('to-capture-tip'), () => logError(events.invoke('rgbd.toCapture', op)));
    }
    return root;
};

/** the points node: how the pixels become gaussians */
const buildRgbdPointsFace = (events: Events, op: RgbdPointsOp): HTMLElement => {
    const root = document.createElement('div');
    root.className = 'nd-rgbd';
    const s = op.settings;
    const ui = kit(root, s, given => logError(events.invoke('rgbd.applyPoints', op, given)));
    const source = events.invoke('rgbd.sourceOf', op.output) as RgbdFrameSource | null;
    const info = source?.reader?.info ?? null;

    ui.heading(t('points-heading'));
    if (!op.depthOp) {
        ui.note(t('needs-depth'));
    } else if (!op.depthOp.reader) {
        // wired, but its import node could not read the recording
        ui.note(t('depth-unread'));
    }
    const stats = source?.stats;
    if (source?.progress !== null && source?.progress !== undefined) {
        ui.stat(t('fusing'), `${Math.round(source.progress * 100)}%`);
    } else if (stats?.read) {
        // shown even when the frame kept nothing: a blank object says why below
        ui.stat(t('last'), s.mode === 'fused' ?
            `${stats.gaussians.toLocaleString()} ${t('gaussians')}, ${Math.round(stats.decodeMs)} ms` :
            `${stats.gaussians.toLocaleString()} ${t('gaussians')}, ${t('decode')} ${Math.round(stats.decodeMs)} ms, ${t('build')} ${Math.round(stats.buildMs)} ms`);
    }
    if (source?.error) ui.note(`${t('frame-failed')}: ${source.error}`);
    // the depth the shown frame holds: near and far only cut inside it
    if (s.mode === 'frames' && stats?.maxDepth > 0) {
        ui.stat(t('depth-in-frame'), `${stats.minDepth.toFixed(2)} - ${stats.maxDepth.toFixed(2)} m`);
    }
    // a frame that kept nothing, and what took it
    if (s.mode === 'frames' && stats?.read && !stats.gaussians && stats.sampled) {
        if (stats.noDepth === stats.sampled) ui.note(t('no-depth-found'));
        else if (stats.clipped && stats.clipped >= stats.sampled - stats.noDepth - stats.edges - stats.lowConfidence) ui.note(t('all-clipped'));
        else ui.note(t('all-dropped'));
    }

    ui.choice(t('mode'), 'mode', [{ value: 'frames', label: t('mode-frames') }, { value: 'fused', label: t('mode-fused') }]);
    ui.number(t('stride'), 'stride', 1, t('stride-tip'));
    ui.number(t('near'), 'near', 0.05, t('clip-tip'));
    ui.number(t('far'), 'far', 0.1, t('clip-tip'));
    if (s.mode === 'frames') ui.number(t('shape'), 'shape', 0.1, t('shape-tip'));
    ui.number(t('size'), 'size', 0.1, t('size-tip'));
    ui.number(t('edge'), 'edge', 0.01, t('edge-tip'));
    if (info?.hasConfidence) ui.number(t('confidence'), 'confidence', 1, t('confidence-tip'));
    if (info?.hasPoses) ui.choice(t('use-poses'), 'usePoses', [{ value: true, label: t('yes') }, { value: false, label: t('no') }]);
    if (s.mode === 'fused') {
        ui.number(t('voxel'), 'voxel', 0.005);
        ui.number(t('every'), 'every', 1, t('every-tip'));
        if (info && !info.hasPoses) ui.note(t('fused-no-poses'));
    }
    ui.note(t(s.mode === 'fused' ? 'export-fused' : 'export-frames'));
    return root;
};

export { buildRgbdImportFace, buildRgbdPointsFace };
