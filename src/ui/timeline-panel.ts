import { Button, Container, Element, NumericInput, SelectInput } from '@playcanvas/pcui';

import { PEAK_RATE, SceneAudio } from '../audio/scene-audio';
import { Events } from '../events';
import { ShortcutManager } from '../shortcut-manager';
import { i18n } from './localization';
import { Tooltips } from './tooltips';
import { fieldDefault } from './value-fields';

// a speaker, for the audio mute button; a stroke across it when muted (scss)
const SPEAKER_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">' +
    '<path d="M2 6h3l4-3v10l-4-3H2z" fill="currentColor"/>' +
    '<path class="waves" d="M11 5.5a3.5 3.5 0 0 1 0 5M12.5 3.5a6 6 0 0 1 0 9" fill="none" stroke="currentColor" stroke-width="1.3"/>' +
    '<path class="cross" d="M11 5.5l4 5M15 5.5l-4 5" fill="none" stroke="currentColor" stroke-width="1.3"/>' +
    '</svg>';

class Ticks extends Container {
    constructor(events: Events, tooltips: Tooltips, args = {}) {
        args = {
            ...args,
            id: 'ticks'
        };

        super(args);

        const workArea = new Container({
            id: 'ticks-area'
        });

        this.append(workArea);

        let frameFromOffset: (offset: number) => number;
        let streamState: { from: number, to: number, frames: number, buffering: boolean, progress: number | null } | null = null;
        let moveCursor: (frame: number) => void;

        // pcui wrappers around key markers, kept so their tooltips unregister
        // (via the destroy event) when the timeline is rebuilt
        let keyElements: Element[] = [];

        // rebuild the timeline
        const rebuild = () => {
            // clear existing labels
            keyElements.forEach(el => el.destroy());
            keyElements = [];
            workArea.dom.innerHTML = '';

            const numFrames = events.invoke('timeline.frames');
            const currentFrame = events.invoke('timeline.frame');

            const padding = 20;
            const width = this.dom.getBoundingClientRect().width - padding * 2;

            // round the smallest step that keeps labels ~50px apart up to the
            // 1/2/5 * 10^n series so labels land on round frame numbers
            const minStep = Math.max(1, numFrames / Math.max(1, Math.floor(width / 50)));
            const magnitude = 10 ** Math.floor(Math.log10(minStep));
            const labelStep = [1, 2, 5, 10].map(m => m * magnitude).find(s => s >= minStep) ?? 10 * magnitude;

            // subdivide labels with minor ticks (fifths, or halves for 1/2 steps)
            const tickStep = labelStep === 1 ? 0 : labelStep / (labelStep % 5 === 0 ? 5 : 2);

            const offsetFromFrame = (frame: number) => {
                return padding + Math.floor(frame / (numFrames - 1) * width);
            };

            frameFromOffset = (offset: number) => {
                return Math.max(0, Math.min(numFrames - 1, Math.floor((offset - padding) / width * (numFrames - 1))));
            };

            // timeline labels

            for (let frame = 0; frame < numFrames; frame += labelStep) {
                const label = document.createElement('div');
                label.classList.add('time-label');
                label.style.left = `${offsetFromFrame(frame)}px`;
                label.textContent = frame.toString();
                workArea.dom.appendChild(label);
            }

            // minor ticks

            if (tickStep > 0) {
                for (let frame = tickStep; frame < numFrames; frame += tickStep) {
                    if (frame % labelStep !== 0) {
                        const tick = document.createElement('div');
                        tick.classList.add('time-tick');
                        tick.style.left = `${offsetFromFrame(frame)}px`;
                        workArea.dom.appendChild(tick);
                    }
                }
            }

            // keys - get from active track
            const keys = events.invoke('track.keys') as number[] ?? [];

            // keys at frame >= numFrames don't play (the spline ignores them);
            // pin them just past the right end of the strip instead of hiding them
            const inRangeKeys = keys.filter(k => k < numFrames);
            const outOfRangeKeys = keys.filter(k => k >= numFrames).sort((a, b) => a - b);

            // center of a pinned marker: 10px right of the last frame, staggered
            // 2px per extra marker, capped so the 8px diamond stays inside the
            // 20px right padding
            const pinnedOffset = (index: number) => {
                return padding + width + 10 + Math.min(index, 3) * 2;
            };

            const createKey = (keyFrame: number, pinnedIndex = -1) => {
                const outOfRange = pinnedIndex !== -1;

                const label = document.createElement('div');
                label.classList.add('time-label', 'key');
                if (outOfRange) {
                    label.classList.add('out-of-range');
                }
                label.style.left = `${outOfRange ? pinnedOffset(pinnedIndex) : offsetFromFrame(keyFrame)}px`;
                label.dataset.frame = keyFrame.toString();

                const wrapper = new Element({ dom: label });
                tooltips.register(wrapper, () => (outOfRange ?
                    i18n.t('tooltip.timeline.key-out-of-range', { frame: keyFrame }) :
                    i18n.t('tooltip.timeline.key')), 'top');
                keyElements.push(wrapper);
                let dragging = false;
                let copying = false;
                let clone: HTMLElement = null;
                let toFrame = -1;

                label.addEventListener('pointerdown', (event) => {
                    if (!dragging && event.isPrimary) {
                        dragging = true;
                        copying = event.shiftKey;
                        label.setPointerCapture(event.pointerId);
                        event.stopPropagation();

                        if (copying) {
                            // create a visual clone to drag; original stays in place
                            clone = document.createElement('div');
                            clone.classList.add('time-label', 'key', 'dragging');
                            clone.style.left = label.style.left;
                            workArea.dom.appendChild(clone);
                            label.classList.add('copying');
                        } else {
                            label.classList.add('dragging');
                        }
                    }
                });

                label.addEventListener('pointermove', (event: PointerEvent) => {
                    if (dragging) {
                        toFrame = frameFromOffset(parseInt(label.style.left, 10) + event.offsetX);
                        if (copying) {
                            clone.style.left = `${offsetFromFrame(toFrame)}px`;
                        } else {
                            // once dragged, the key can only land in range
                            label.classList.remove('out-of-range');
                            label.style.left = `${offsetFromFrame(toFrame)}px`;
                        }
                    } else {
                        // hint that ctrl+click overwrites the key with the current pose
                        label.classList.toggle('stamping', event.ctrlKey);
                    }
                });

                label.addEventListener('pointerup', (event: PointerEvent) => {
                    if (dragging && event.isPrimary) {
                        const fromFrame = parseInt(label.dataset.frame, 10);

                        // Clean up DOM state before firing events, since event
                        // handlers may call rebuild() which clears workArea.
                        if (copying) {
                            workArea.dom.removeChild(clone);
                            clone = null;
                            label.classList.remove('copying');
                        } else {
                            label.classList.remove('dragging');
                        }

                        label.releasePointerCapture(event.pointerId);

                        if (event.ctrlKey && (toFrame < 0 || toFrame === fromFrame)) {
                            // ctrl+click without dragging: overwrite this key
                            // with the current camera pose
                            events.fire('track.addKey', fromFrame);
                        } else if (fromFrame !== toFrame && toFrame >= 0) {
                            if (copying) {
                                events.fire('track.copyKey', fromFrame, toFrame);
                            } else {
                                events.fire('track.moveKey', fromFrame, toFrame);
                            }
                        }

                        copying = false;
                        dragging = false;
                    }
                });

                workArea.dom.appendChild(label);
            };

            inRangeKeys.forEach((keyFrame: number) => {
                createKey(keyFrame);
            });

            // ascending order so the marker for the largest frame renders topmost
            outOfRangeKeys.forEach((keyFrame: number, index: number) => {
                createKey(keyFrame, index);
            });

            // a streamed model's resident span, and whether the playhead
            // has run past it (gsv-stream-source.ts)
            if (streamState) {
                const { from, to, frames, buffering, progress } = streamState;
                const range = document.createElement('div');
                range.classList.add('stream-range');
                const a = offsetFromFrame(Math.max(0, Math.min(numFrames - 1, from * frames)));
                const b = offsetFromFrame(Math.max(0, Math.min(numFrames - 1, to * frames)));
                range.style.left = `${a}px`;
                range.style.width = `${Math.max(1, b - a)}px`;
                workArea.dom.appendChild(range);
                if (buffering || progress !== null) {
                    const status = document.createElement('div');
                    status.classList.add('stream-status');
                    status.classList.toggle('buffering', buffering);
                    const percent = progress !== null ? ` ${Math.round(progress * 100)}%` : '';
                    status.textContent = `${i18n.t(buffering ? 'stream.buffering' : 'stream.reading')}${percent}`;
                    workArea.dom.appendChild(status);
                }
            }

            // cursor

            const cursor = document.createElement('div');
            cursor.classList.add('time-label', 'cursor');
            cursor.style.left = `${offsetFromFrame(currentFrame)}px`;
            cursor.textContent = currentFrame.toString();
            workArea.dom.appendChild(cursor);

            moveCursor = (frame: number) => {
                cursor.style.left = `${offsetFromFrame(frame)}px`;
                cursor.textContent = frame.toString();
            };
        };

        // handle scrubbing

        let scrubbing = false;

        workArea.dom.addEventListener('pointerdown', (event: PointerEvent) => {
            if (!scrubbing && event.isPrimary) {
                scrubbing = true;
                // scrubbing is silent; the audio goes on from where it is let go
                events.fire('timeline.scrubbing', true);
                workArea.dom.setPointerCapture(event.pointerId);
                events.fire('timeline.setFrame', frameFromOffset(event.offsetX));
            }
        });

        workArea.dom.addEventListener('pointermove', (event: PointerEvent) => {
            if (scrubbing) {
                events.fire('timeline.setFrame', frameFromOffset(event.offsetX));
            }
        });

        workArea.dom.addEventListener('pointerup', (event: PointerEvent) => {
            if (scrubbing && event.isPrimary) {
                workArea.dom.releasePointerCapture(event.pointerId);
                scrubbing = false;
                events.fire('timeline.scrubbing', false);
            }
        });

        // update the stamp cursor hint when ctrl changes while already
        // hovering a key (pointermove alone misses a stationary pointer)
        const updateStamping = (down: boolean) => {
            const hovered = workArea.dom.querySelector('.key:hover');
            workArea.dom.querySelectorAll('.key.stamping').forEach((el) => {
                if (!down || el !== hovered) el.classList.remove('stamping');
            });
            if (down && hovered) hovered.classList.add('stamping');
        };

        const onCtrlDown = (event: KeyboardEvent) => {
            if (event.key === 'Control' && !event.repeat) updateStamping(true);
        };

        const onCtrlUp = (event: KeyboardEvent) => {
            if (event.key === 'Control') updateStamping(false);
        };

        // ctrl released while the window is unfocused never fires keyup
        const onBlur = () => updateStamping(false);

        window.addEventListener('keydown', onCtrlDown);
        window.addEventListener('keyup', onCtrlUp);
        window.addEventListener('blur', onBlur);

        this.on('destroy', () => {
            keyElements.forEach(el => el.destroy());
            keyElements = [];
            window.removeEventListener('keydown', onCtrlDown);
            window.removeEventListener('keyup', onCtrlUp);
            window.removeEventListener('blur', onBlur);
        });

        // rebuild the timeline on dom resize
        new ResizeObserver(() => rebuild()).observe(workArea.dom);

        // a streamed model's resident span: drawn under the ticks
        events.on('stream.state', (state: { from: number, to: number, buffering: boolean, progress: number | null, splat: any } | null) => {
            const next = state ? { ...state, frames: state.splat?.motionFrames || events.invoke('timeline.frames') } : null;
            const same = JSON.stringify(next && { ...next, splat: null }) === JSON.stringify(streamState && { ...streamState, splat: null });
            streamState = next;
            if (!same) rebuild();
        });

        // rebuild when timeline frames change
        events.on('timeline.frames', () => {
            rebuild();
        });

        // the cursor exists once the panel has been laid out; a hidden
        // panel has not been, and still hears frame changes
        events.on('timeline.frame', (frame: number) => {
            moveCursor?.(frame);
        });

        // rebuild when track keys change
        events.on('track.keyAdded', () => {
            rebuild();
        });

        events.on('track.keyRemoved', () => {
            rebuild();
        });

        events.on('track.keyMoved', () => {
            rebuild();
        });

        events.on('track.keyUpdated', () => {
            rebuild();
        });

        events.on('track.keysLoaded', () => {
            rebuild();
        });

        events.on('track.keysCleared', () => {
            rebuild();
        });
    }
}

/**
 * The scene's audio under the ticks: each track's waveform where it plays on
 * the timeline, drawn from the peaks its segments were decoded with. A track
 * that is muted, or silenced by another's solo, is drawn dim. Shown only
 * while there is audio; a press on it scrubs like one on the ticks.
 */
class AudioStrip extends Container {
    constructor(events: Events, args = {}) {
        args = {
            ...args,
            id: 'audio-strip'
        };

        super(args);

        const canvas = document.createElement('canvas');
        this.dom.appendChild(canvas);
        const playhead = document.createElement('div');
        playhead.className = 'audio-playhead';
        this.dom.appendChild(playhead);

        const padding = 20;
        const tracks = () => (events.invoke('audio.list') ?? []) as SceneAudio[];
        const geometry = () => {
            const frames = events.invoke('timeline.frames') as number;
            const width = this.dom.getBoundingClientRect().width - padding * 2;
            return { frames, width };
        };

        const movePlayhead = () => {
            const { frames, width } = geometry();
            const frame = events.invoke('timeline.frame') as number;
            playhead.style.left = `${padding + Math.floor(frame / Math.max(1, frames - 1) * width)}px`;
        };

        const draw = () => {
            const list = tracks();
            this.hidden = list.length === 0;
            if (this.hidden) return;

            const rect = this.dom.getBoundingClientRect();
            const ratio = window.devicePixelRatio || 1;
            canvas.width = Math.max(1, Math.round(rect.width * ratio));
            canvas.height = Math.max(1, Math.round(rect.height * ratio));
            canvas.style.width = `${rect.width}px`;
            canvas.style.height = `${rect.height}px`;
            const g = canvas.getContext('2d');
            g.setTransform(ratio, 0, 0, ratio, 0, 0);
            g.clearRect(0, 0, rect.width, rect.height);

            const { frames, width } = geometry();
            const fps = events.invoke('timeline.frameRate') as number;
            const mid = rect.height / 2;
            const solo = list.some(t => t.settings.solo);
            // seconds of scene time at a pixel column
            const timeAt = (x: number) => (x - padding) / width * Math.max(1, frames - 1) / fps;

            list.forEach((track) => {
                const s = track.settings;
                const silent = s.mute || (solo && !s.solo);
                g.fillStyle = silent ? 'rgba(160, 160, 160, 0.35)' : 'rgba(127, 199, 255, 0.75)';
                for (let x = padding; x < padding + width; x++) {
                    const t0 = timeAt(x);
                    const t1 = timeAt(x + 1);
                    let peak = 0;
                    track.segments.forEach((seg, k) => {
                        const peaks = track.peaks[k];
                        if (!peaks?.length) return;
                        const a = Math.max(0, Math.floor((t0 - s.offset - seg.start) * PEAK_RATE));
                        const b = Math.min(peaks.length, Math.ceil((t1 - s.offset - seg.start) * PEAK_RATE));
                        for (let i = a; i < b; i++) {
                            if (peaks[i] > peak) peak = peaks[i];
                        }
                    });
                    if (peak > 0) {
                        const h = Math.max(1, Math.min(1, peak * s.gain) * (mid - 1));
                        g.fillRect(x, mid - h, 1, 2 * h);
                    }
                }
            });
            movePlayhead();
        };

        // a press on the strip scrubs, as one on the ticks does
        let scrubbing = false;
        const frameAt = (offsetX: number) => {
            const { frames, width } = geometry();
            return Math.max(0, Math.min(frames - 1, Math.floor((offsetX - padding) / width * (frames - 1))));
        };
        this.dom.addEventListener('pointerdown', (event: PointerEvent) => {
            if (!scrubbing && event.isPrimary) {
                scrubbing = true;
                events.fire('timeline.scrubbing', true);
                this.dom.setPointerCapture(event.pointerId);
                events.fire('timeline.setFrame', frameAt(event.offsetX));
            }
        });
        this.dom.addEventListener('pointermove', (event: PointerEvent) => {
            if (scrubbing) events.fire('timeline.setFrame', frameAt(event.offsetX));
        });
        this.dom.addEventListener('pointerup', (event: PointerEvent) => {
            if (scrubbing && event.isPrimary) {
                this.dom.releasePointerCapture(event.pointerId);
                scrubbing = false;
                events.fire('timeline.scrubbing', false);
            }
        });

        new ResizeObserver(() => draw()).observe(this.dom);
        events.on('timeline.frames', draw);
        events.on('timeline.frameRate', draw);
        events.on('timeline.frame', movePlayhead);
        events.on('audio.changed', draw);
        events.on('audio.redraw', draw);
        events.on('scene.elementAdded', (element: unknown) => {
            if (element instanceof SceneAudio) draw();
        });
        events.on('scene.elementRemoved', (element: unknown) => {
            // after it is gone from the list
            if (element instanceof SceneAudio) requestAnimationFrame(draw);
        });

        this.hidden = true;
    }
}

class TimelinePanel extends Container {
    constructor(events: Events, tooltips: Tooltips, args = {}) {
        args = {
            ...args,
            id: 'timeline-panel'
        };

        super(args);

        // play controls

        const prev = new Button({
            class: 'button',
            text: '\uE162'
        });

        const play = new Button({
            class: 'button',
            text: '\uE131'
        });

        const next = new Button({
            class: 'button',
            text: '\uE164'
        });

        // key controls

        const addKey = new Button({
            class: 'button',
            text: '\uE120'
        });

        const removeKey = new Button({
            class: 'button',
            text: '\uE121',
            enabled: false
        });

        const buttonControls = new Container({
            id: 'button-controls'
        });
        buttonControls.append(prev);
        buttonControls.append(play);
        buttonControls.append(next);
        buttonControls.append(addKey);
        buttonControls.append(removeKey);

        // settings

        const speed = new SelectInput({
            id: 'speed',
            defaultValue: 30,
            options: [
                { v: 1, t: '1 fps' },
                { v: 6, t: '6 fps' },
                { v: 12, t: '12 fps' },
                { v: 24, t: '24 fps' },
                { v: 30, t: '30 fps' },
                { v: 60, t: '60 fps' }
            ]
        });

        speed.on('change', (value: string) => {
            events.fire('timeline.setFrameRate', parseInt(value, 10));
        });

        events.on('timeline.frameRate', (frameRate: number) => {
            speed.value = frameRate.toString();
        });

        const frames = new NumericInput({
            id: 'totalFrames',
            value: 180,
            min: 1,
            max: 10000,
            precision: 0
        });
        fieldDefault(frames, frames.value);

        frames.on('change', (value: number) => {
            events.fire('timeline.setFrames', value);
        });

        events.on('timeline.frames', (framesIn: number) => {
            frames.value = framesIn;
        });

        // smoothness

        const smoothness = new NumericInput({
            id: 'smoothness',
            min: 0,
            max: 1,
            step: 0.05,
            value: 1
        });
        fieldDefault(smoothness, smoothness.value);

        smoothness.on('change', (value: number) => {
            events.fire('timeline.setSmoothness', value);
        });

        events.on('timeline.smoothness', (smoothnessIn: number) => {
            smoothness.value = smoothnessIn;
        });

        // loop

        const loop = new Button({
            id: 'loop',
            text: '\uE128'
        });

        loop.on('click', () => {
            events.fire('timeline.setLoop', !events.invoke('timeline.loop'));
        });

        events.on('timeline.loop', (loopIn: boolean) => {
            loop.class[loopIn ? 'add' : 'remove']('active');
        });

        if (events.invoke('timeline.loop')) {
            loop.class.add('active');
        }

        // the master volume and mute of the scene's audio (audio-engine.ts)

        const mute = new Button({
            id: 'audio-mute',
            class: 'audio-mute'
        });
        mute.dom.innerHTML = SPEAKER_SVG;

        mute.on('click', () => {
            events.fire('audio.setMuted', !events.invoke('audio.muted'));
        });

        events.on('audio.muted', (muted: boolean) => {
            mute.class[muted ? 'add' : 'remove']('muted');
        });

        const volume = document.createElement('input');
        volume.type = 'range';
        volume.id = 'audio-volume';
        volume.min = '0';
        volume.max = '1.5';
        volume.step = '0.01';
        // the engine is registered after the panel; it starts at full volume
        volume.value = '1';
        volume.addEventListener('input', () => {
            events.fire('audio.setVolume', parseFloat(volume.value));
        });
        // the graph and the viewport bind single keys
        volume.addEventListener('keydown', e => e.stopPropagation());
        fieldDefault(volume, 1);
        events.on('audio.volume', (value: number) => {
            if (parseFloat(volume.value) !== value) volume.value = String(value);
        });
        const volumeWrap = new Element({ dom: volume });

        const settingsControls = new Container({
            id: 'settings-controls'
        });
        settingsControls.append(mute);
        settingsControls.append(volumeWrap);
        settingsControls.append(speed);
        settingsControls.append(frames);
        settingsControls.append(smoothness);
        settingsControls.append(loop);

        // append control groups

        const controlsWrap = new Container({
            id: 'controls-wrap'
        });

        const spacerL = new Container({
            class: 'spacer'
        });

        const spacerR = new Container({
            class: 'spacer'
        });
        spacerR.append(settingsControls);

        controlsWrap.append(spacerL);
        controlsWrap.append(buttonControls);
        controlsWrap.append(spacerR);

        const ticks = new Ticks(events, tooltips);

        this.append(controlsWrap);
        this.append(ticks);
        this.append(new AudioStrip(events));

        // ui handlers

        prev.on('click', (evt: MouseEvent) => {
            if (evt.shiftKey) {
                events.fire('timeline.prevKey');
            } else {
                events.fire('timeline.prevFrame');
            }
        });

        next.on('click', (evt: MouseEvent) => {
            if (evt.shiftKey) {
                events.fire('timeline.nextKey');
            } else {
                events.fire('timeline.nextFrame');
            }
        });

        play.on('click', () => {
            if (events.invoke('timeline.playing')) {
                events.fire('timeline.setPlaying', false);
            } else {
                events.fire('timeline.setPlaying', true);
            }
        });

        // Sync play button icon when playing state changes (e.g. via keyboard shortcut)
        events.on('timeline.playing', (isPlaying: boolean) => {
            play.text = isPlaying ? '\uE135' : '\uE131';
        });

        addKey.on('click', () => {
            events.fire('track.addKey');
        });

        removeKey.on('click', () => {
            const frame = events.invoke('timeline.frame');
            events.fire('track.removeKey', frame);
        });

        // Helper to check if the current frame has a key
        const canDeleteKey = () => {
            const keys = events.invoke('track.keys') as number[] ?? [];
            const frame = events.invoke('timeline.frame');
            return keys.includes(frame);
        };

        // Update key button states
        const updateKeyButtonStates = () => {
            removeKey.enabled = canDeleteKey();
        };

        // Update button states when frame changes
        events.on('timeline.frame', () => {
            updateKeyButtonStates();
        });

        // Update button states when track keys change
        events.on('track.keyAdded', () => {
            updateKeyButtonStates();
        });

        events.on('track.keyRemoved', () => {
            updateKeyButtonStates();
        });

        events.on('track.keyMoved', () => {
            updateKeyButtonStates();
        });

        events.on('track.keyUpdated', () => {
            updateKeyButtonStates();
        });

        events.on('track.keysLoaded', () => {
            updateKeyButtonStates();
        });

        events.on('track.keysCleared', () => {
            updateKeyButtonStates();
        });

        // cancel animation playback if user interacts with camera
        events.on('camera.controller', (type: string) => {
            if (events.invoke('timeline.playing')) {
                // stop
            }
        });

        // tooltips
        const shortcutManager: ShortcutManager = events.invoke('shortcutManager');
        const tooltip = (localeKey: string, shortcutId?: string) => () => {
            const text = i18n.t(localeKey);
            if (shortcutId) {
                const shortcut = shortcutManager.formatShortcut(shortcutId);
                if (shortcut) {
                    return i18n.formatTooltipWithShortcut(text, shortcut);
                }
            }
            return text;
        };

        tooltips.register(prev, tooltip('tooltip.timeline.prev-frame', 'timeline.prevFrame'), 'top');
        tooltips.register(play, tooltip('tooltip.timeline.play', 'timeline.togglePlay'), 'top');
        tooltips.register(next, tooltip('tooltip.timeline.next-frame', 'timeline.nextFrame'), 'top');
        tooltips.register(addKey, tooltip('tooltip.timeline.add-key', 'track.addKey'), 'top');
        tooltips.register(removeKey, tooltip('tooltip.timeline.remove-key', 'track.removeKey'), 'top');
        tooltips.register(speed, () => i18n.t('tooltip.timeline.frame-rate'), 'top');
        tooltips.register(frames, () => i18n.t('tooltip.timeline.total-frames'), 'top');
        tooltips.register(smoothness, () => i18n.t('tooltip.timeline.smoothness'), 'top');
        tooltips.register(loop, () => i18n.t('tooltip.timeline.loop'), 'top');
        tooltips.register(mute, () => i18n.t('tooltip.timeline.audio-mute'), 'top');
        tooltips.register(volumeWrap, () => i18n.t('tooltip.timeline.audio-volume'), 'top');
    }
}

export { TimelinePanel };
