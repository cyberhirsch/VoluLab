import { Container } from '@playcanvas/pcui';

import { i18n } from './localization';
import { fieldDefault } from './value-fields';
import { AudioOp } from '../audio/audio-nodes';
import { AUDIO_KINDS, AudioKind, SceneAudio } from '../audio/scene-audio';
import { Events } from '../events';
import { ScenePrimitive } from '../scene-primitive';
import { Splat } from '../splat';

/**
 * The audio node's face, mounted in the node pane like a primitive's.
 *
 * Where the track sits on the timeline (its offset, in seconds or in
 * frames - the same number twice), how loud it plays, mute and solo, and
 * what kind of sound it is. A point source has a position and a distance
 * falloff, and like a sound field can follow an object or a primitive: the
 * follow input in the graph, or the list here. Settings are edited in
 * place and heard at once, as a light's are.
 */
class AudioFace extends Container {
    private events: Events;
    private op: AudioOp | null = null;

    private info: HTMLElement;
    private offsetSeconds: HTMLInputElement;
    private offsetFrames: HTMLInputElement;
    private gain: HTMLInputElement;
    private mute: HTMLInputElement;
    private solo: HTMLInputElement;
    private kind: HTMLSelectElement;
    private follow: HTMLSelectElement;
    private position: HTMLInputElement[] = [];
    private refDistance: HTMLInputElement;
    private rolloff: HTMLInputElement;
    private pointRows: HTMLElement[] = [];
    private followRow: HTMLElement;
    // what the follow list offers, by its option values
    private followables: (Splat | ScenePrimitive)[] = [];

    constructor(events: Events, args = {}) {
        args = {
            ...args,
            id: 'audio-face'
        };

        super(args);

        this.events = events;

        // the node pane holds elements, not instances - the binding has to
        // travel with the dom
        (this.dom as any).bindNode = (op: AudioOp | null) => {
            this.op = op;
            this.readOp();
        };

        const section = document.createElement('div');
        section.className = 'tf-section';
        const head = document.createElement('div');
        head.className = 'tf-heading';
        head.textContent = i18n.t('audio.group');
        section.appendChild(head);
        this.dom.appendChild(section);

        this.info = document.createElement('div');
        this.info.className = 'tf-source';
        section.appendChild(this.info);

        const row = (label: string, ...controls: HTMLElement[]) => {
            const el = document.createElement('label');
            el.className = 'tf-field';
            const text = document.createElement('span');
            text.textContent = i18n.t(label);
            el.appendChild(text);
            controls.forEach(c => el.appendChild(c));
            section.appendChild(el);
            return el;
        };

        // the graph binds single keys, so typing must not trigger shortcuts
        const quiet = <T extends HTMLElement>(el: T) => {
            el.addEventListener('keydown', e => e.stopPropagation());
            return el;
        };

        const number = (step: string, min?: string) => {
            const input = quiet(document.createElement('input'));
            input.type = 'number';
            input.step = step;
            if (min !== undefined) input.min = min;
            return input;
        };

        const checkbox = () => {
            const input = quiet(document.createElement('input'));
            input.type = 'checkbox';
            return input;
        };

        // a setting typed in: into the track, and heard
        const set = (apply: (track: SceneAudio) => void, levelsOnly = false) => {
            const track = this.track;
            if (!track) return;
            apply(track);
            if (levelsOnly) {
                this.events.fire('audio.levels');
                this.events.fire('audio.redraw');
            } else {
                track.changed();
            }
        };

        this.offsetSeconds = number('0.01');
        this.offsetSeconds.addEventListener('change', () => {
            const value = parseFloat(this.offsetSeconds.value);
            if (!Number.isFinite(value)) return;
            set((t) => {
                t.settings.offset = value;
            });
            this.readOp();
        });
        fieldDefault(this.offsetSeconds, 0);
        row('audio.offset', this.offsetSeconds);

        this.offsetFrames = number('1');
        this.offsetFrames.addEventListener('change', () => {
            const value = parseFloat(this.offsetFrames.value);
            if (!Number.isFinite(value)) return;
            set((t) => {
                t.settings.offset = value / this.frameRate;
            });
            this.readOp();
        });
        fieldDefault(this.offsetFrames, 0);
        row('audio.offset-frames', this.offsetFrames);

        this.gain = number('0.05', '0');
        this.gain.addEventListener('input', () => {
            const value = parseFloat(this.gain.value);
            if (!Number.isFinite(value) || value < 0) return;
            set((t) => {
                t.settings.gain = value;
            }, true);
        });
        fieldDefault(this.gain, 1);
        row('audio.gain', this.gain);

        this.mute = checkbox();
        this.mute.addEventListener('change', () => set((t) => {
            t.settings.mute = this.mute.checked;
        }, true));
        row('audio.mute', this.mute);

        this.solo = checkbox();
        this.solo.addEventListener('change', () => set((t) => {
            t.settings.solo = this.solo.checked;
        }, true));
        row('audio.solo', this.solo);

        this.kind = quiet(document.createElement('select'));
        AUDIO_KINDS.forEach((kind) => {
            const option = document.createElement('option');
            option.value = kind;
            option.textContent = i18n.t(`audio.kind.${kind}`);
            this.kind.appendChild(option);
        });
        this.kind.addEventListener('change', () => {
            set((t) => {
                t.settings.kind = this.kind.value as AudioKind;
            });
            this.readOp();
        });
        row('audio.kind', this.kind);

        this.follow = quiet(document.createElement('select'));
        this.follow.addEventListener('change', () => {
            const track = this.track;
            if (!track) return;
            const index = parseInt(this.follow.value, 10);
            this.events.fire('audio.setFollow', track, index >= 0 ? this.followables[index] ?? null : null);
        });
        this.followRow = row('audio.follow', this.follow);

        ['x', 'y', 'z'].forEach((axis, i) => {
            const input = number('0.01');
            input.addEventListener('input', () => {
                const value = parseFloat(input.value);
                if (!Number.isFinite(value)) return;
                // a typed position stands in for a keyed path
                set((t) => {
                    t.settings.position[i] = value;
                    t.settings.path = null;
                }, true);
            });
            fieldDefault(input, 0);
            this.position.push(input);
            this.pointRows.push(row(`audio.position-${axis}`, input));
        });

        this.refDistance = number('0.1', '0.001');
        this.refDistance.addEventListener('input', () => {
            const value = parseFloat(this.refDistance.value);
            if (!Number.isFinite(value) || value <= 0) return;
            set((t) => {
                t.settings.refDistance = value;
            }, true);
        });
        fieldDefault(this.refDistance, 1);
        this.pointRows.push(row('audio.ref-distance', this.refDistance));

        this.rolloff = number('0.1', '0');
        this.rolloff.addEventListener('input', () => {
            const value = parseFloat(this.rolloff.value);
            if (!Number.isFinite(value) || value < 0) return;
            set((t) => {
                t.settings.rolloff = value;
            }, true);
        });
        fieldDefault(this.rolloff, 1);
        this.pointRows.push(row('audio.rolloff', this.rolloff));

        events.on('audio.changed', (track: SceneAudio) => {
            if (track === this.track) this.readOp();
        });
        events.on('timeline.frameRate', () => this.readOp());
    }

    private get track() {
        return this.op?.output ?? null;
    }

    private get frameRate() {
        return (this.events.invoke('timeline.frameRate') as number) || 30;
    }

    /** the track -> the controls */
    private readOp() {
        const track = this.track;
        if (!track) return;
        const s = track.settings;
        const segments = track.segments.length;
        this.info.textContent = i18n.t('audio.info', {
            duration: track.duration.toFixed(2),
            channels: track.channels,
            rate: track.sampleRate,
            segments
        });
        this.offsetSeconds.value = String(+s.offset.toFixed(4));
        this.offsetFrames.value = String(+(s.offset * this.frameRate).toFixed(2));
        this.gain.value = String(+s.gain.toFixed(3));
        this.mute.checked = s.mute;
        this.solo.checked = s.solo;
        this.kind.value = s.kind;
        s.position.forEach((v, i) => {
            this.position[i].value = String(+v.toFixed(4));
        });
        this.refDistance.value = String(+s.refDistance.toFixed(3));
        this.rolloff.value = String(+s.rolloff.toFixed(3));

        const point = s.kind === 'point';
        // a style, not hidden: the rows are laid out with a display of their own
        this.pointRows.forEach((r) => {
            r.style.display = point ? '' : 'none';
        });
        this.followRow.style.display = track.spatial ? '' : 'none';

        // what it can follow: the objects and the primitives in the scene
        const splats = (this.events.invoke('scene.allSplats') ?? []) as Splat[];
        const primitives = (this.events.invoke('primitive.list') ?? []) as ScenePrimitive[];
        this.followables = [...splats, ...primitives];
        this.follow.replaceChildren();
        const none = document.createElement('option');
        none.value = '-1';
        none.textContent = i18n.t('audio.follow-none');
        this.follow.appendChild(none);
        this.followables.forEach((f, i) => {
            const option = document.createElement('option');
            option.value = String(i);
            option.textContent = f.name;
            this.follow.appendChild(option);
        });
        this.follow.value = String(this.followables.indexOf(track.follow as unknown as Splat));
    }
}

export { AudioFace };
