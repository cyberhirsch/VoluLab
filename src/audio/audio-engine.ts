import { Mat4, Quat, Vec3 } from 'playcanvas';

import { SceneAudio } from './scene-audio';
import { ElementType } from '../element';
import { Events } from '../events';
import { Scene } from '../scene';

/**
 * Plays the scene's audio tracks in time with the timeline, through Web Audio.
 *
 * While the timeline plays, the audio clock is the master: the timeline
 * asks for 'audio.clock' every update and shows the frame the sound being
 * heard belongs to, so picture follows sound and never the other way round
 * (GSV_audio, docs/format-gsv.md 10.1). Without a track, or with the audio
 * context not running (a browser that has not been allowed to play yet),
 * the clock is null and the timeline keeps its own.
 *
 * Every pass through the timeline is scheduled ahead on the audio clock: a
 * pass from where playback started to the timeline's end, then, a second
 * before that end, one from frame 0 that starts the sample the last one
 * ends - so a loop joins without a gap. A seek, a scrub let go, a change to
 * a track or to the timeline's length or rate stops what is scheduled and
 * schedules again from where the picture is.
 *
 * Only plain forward playback at 1x sounds. The timeline has no other kind
 * today; scrubbing is silent, and so is stepping frame by frame.
 *
 * Point sources go through an HRTF panner placed in the scene, and
 * ambisonic tracks through a first-order virtual-speaker decoder, each
 * speaker an HRTF panner around the listener; the listener is the viewport
 * camera. Both follow the object a track is wired to (scene-audio.ts).
 */

// seconds between asking a source to start and it starting: enough for the
// audio thread to have the request before the time it names
const LEAD = 0.06;

// seconds before a pass ends that the next one is scheduled
const AHEAD = 1.0;

/** where the sound heard at audio-context time `ctx0` is on the timeline */
type Pass = {
    ctx0: number;
    scene0: number;
    ctxEnd: number;
    sources: AudioBufferSourceNode[];
    next: boolean;
};

/** a track's nodes: what its sources play into, and its gain */
type TrackNodes = {
    kind: string;
    input: AudioNode;
    gain: GainNode;
    panner: PannerNode | null;
    /** the decoder's virtual speakers, for an ambisonic track */
    speakers: PannerNode[];
    all: AudioNode[];
};

// first-order decoder: the eight corners of a cube around the listener
const SPEAKERS = [-1, 1].flatMap(x => [-1, 1].flatMap(y => [-1, 1].map(z => new Vec3(x, y, z).normalize())));

// max-rE weighting of the first order for a regular layout, SN3D: each
// speaker gets W + sqrt(3) (d . [X Y Z]), over sqrt(N) to keep the level
const RE = Math.sqrt(3);
const NORM = 1 / Math.sqrt(SPEAKERS.length);

const pos = new Vec3();
const dir = new Vec3();
const fwd = new Vec3();
const up = new Vec3();
const rot = new Quat();
const mat = new Mat4();

const setParam = (param: AudioParam | undefined, value: number, ctx: BaseAudioContext) => {
    if (!param) return;
    // a short glide: an instant jump of a panner's position clicks
    param.setTargetAtTime(value, ctx.currentTime, 0.015);
};

class AudioEngine {
    events: Events;
    scene: Scene;

    ctx: AudioContext | null = null;
    master: GainNode | null = null;

    volume = 1;
    muted = false;

    private nodes = new Map<SceneAudio, TrackNodes>();
    private passes: Pass[] = [];
    private playing = false;
    private scrubbing = false;
    // the timeline frame the clock last gave, to tell a seek from the clock's own steps
    private given = -1;
    // whether the timeline is on the audio clock: until it is, its frames are its own
    private clocked = false;

    constructor(events: Events, scene: Scene) {
        this.events = events;
        this.scene = scene;
    }

    get tracks() {
        return (this.scene.getElementsByType(ElementType.audio) as unknown[]).filter(t => t instanceof SceneAudio) as SceneAudio[];
    }

    get frameRate() {
        return this.events.invoke('timeline.frameRate') as number;
    }

    /** seconds the timeline runs before it wraps */
    get timelineEnd() {
        return (this.events.invoke('timeline.frames') as number) / this.frameRate;
    }

    /** created on first use, which is a click or a key: a browser lets it start then */
    context() {
        if (!this.ctx) {
            this.ctx = new AudioContext({ latencyHint: 'interactive' });
            this.master = this.ctx.createGain();
            this.master.connect(this.ctx.destination);
            this.applyMaster();
        }
        if (this.ctx.state === 'suspended') {
            this.ctx.resume().catch(() => {});
        }
        return this.ctx;
    }

    applyMaster() {
        if (!this.master) return;
        const level = this.muted || this.scrubbing ? 0 : this.volume;
        this.master.gain.setTargetAtTime(level, this.ctx.currentTime, 0.01);
    }

    /**
     * The audio-context time of the sample being heard now: the context's
     * own clock less what is still on its way to the speakers.
     */
    heard() {
        const ctx = this.ctx;
        if (!ctx) return 0;
        const stamp = ctx.getOutputTimestamp?.();
        if (stamp && stamp.contextTime > 0 && stamp.performanceTime > 0) {
            return stamp.contextTime + (performance.now() - stamp.performanceTime) / 1000;
        }
        return ctx.currentTime - (ctx.outputLatency || 0) - ctx.baseLatency;
    }

    /** where on the timeline, in seconds, the sound heard now is; null while nothing is scheduled */
    sceneTime(): number | null {
        if (!this.passes.length) return null;
        const now = this.heard();
        let pass = this.passes[0];
        for (const p of this.passes) {
            if (now >= p.ctx0) pass = p;
        }
        // before the first sample of the first pass: still where it starts
        return pass.scene0 + Math.max(0, Math.min(now, pass.ctxEnd) - pass.ctx0);
    }

    /**
     * The timeline's clock while it plays, in frames, or null to let the
     * timeline keep its own.
     */
    clock(): number | null {
        this.clocked = false;
        if (!this.playing || this.scrubbing || !this.ctx || this.ctx.state !== 'running') return null;
        const t = this.sceneTime();
        if (t === null) return null;
        this.clocked = true;
        const frames = this.events.invoke('timeline.frames') as number;
        const f = Math.min(frames - 1e-6, Math.max(0, t * this.frameRate));
        this.given = Math.floor(f);
        return f;
    }

    // --- the tracks' nodes

    private trackNodes(track: SceneAudio): TrackNodes {
        const ctx = this.ctx;
        const kind = track.settings.kind === 'ambisonic' && track.channels >= 4 ? 'ambisonic' : track.settings.kind;
        let nodes = this.nodes.get(track);
        if (nodes && nodes.kind === kind) return nodes;
        if (nodes) this.dropNodes(track);

        const gain = ctx.createGain();
        gain.connect(this.master);
        const all: AudioNode[] = [gain];
        let input: AudioNode = gain;
        let panner: PannerNode | null = null;
        const speakers: PannerNode[] = [];

        if (kind === 'point') {
            panner = new PannerNode(ctx, { panningModel: 'HRTF', distanceModel: 'inverse' });
            panner.connect(gain);
            all.push(panner);
            input = panner;
        } else if (kind === 'ambisonic') {
            // ACN order: W Y Z X. Higher orders keep their first four channels,
            // which are the first order exactly.
            const split = new ChannelSplitterNode(ctx, { numberOfOutputs: Math.min(16, Math.max(4, track.channels)) });
            all.push(split);
            input = split;
            SPEAKERS.forEach((d) => {
                const sum = new GainNode(ctx, { channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'discrete' });
                const coefficients = [1, RE * d.y, RE * d.z, RE * d.x];
                coefficients.forEach((c, acn) => {
                    const g = new GainNode(ctx, { gain: c * NORM, channelCount: 1, channelCountMode: 'explicit' });
                    split.connect(g, acn);
                    g.connect(sum);
                    all.push(g);
                });
                // at a distance of 1 from the listener, where 'inverse' does not attenuate
                const speaker = new PannerNode(ctx, { panningModel: 'HRTF', distanceModel: 'inverse', refDistance: 1, rolloffFactor: 0 });
                sum.connect(speaker);
                speaker.connect(gain);
                all.push(sum, speaker);
                speakers.push(speaker);
            });
        }

        nodes = { kind, input, gain, panner, speakers, all };
        this.nodes.set(track, nodes);
        this.applyGains();
        return nodes;
    }

    private dropNodes(track: SceneAudio) {
        this.nodes.get(track)?.all.forEach(n => n.disconnect());
        this.nodes.delete(track);
    }

    /** gain, mute and solo: a soloed track silences every track not soloed */
    applyGains() {
        if (!this.ctx) return;
        const solo = this.tracks.some(t => t.settings.solo);
        this.nodes.forEach((n, t) => {
            const s = t.settings;
            const level = s.mute || (solo && !s.solo) ? 0 : s.gain;
            n.gain.gain.setTargetAtTime(level, this.ctx.currentTime, 0.01);
        });
    }

    // --- scheduling

    private schedulePass(scene0: number, ctx0: number) {
        const ctx = this.ctx;
        const end = this.timelineEnd;
        const pass: Pass = { ctx0, scene0, ctxEnd: ctx0 + Math.max(0, end - scene0), sources: [], next: false };
        this.tracks.forEach((track) => {
            const nodes = this.trackNodes(track);
            const s = track.settings;
            track.segments.forEach((seg) => {
                if (!seg.buffer) return;
                const a = s.offset + seg.start;
                const b = a + seg.buffer.duration;
                const from = Math.max(a, scene0);
                const to = Math.min(b, end);
                if (to <= from) return;
                const src = new AudioBufferSourceNode(ctx, { buffer: seg.buffer });
                src.connect(nodes.input);
                src.start(ctx0 + (from - scene0), from - a, to - from);
                src.onended = () => src.disconnect();
                pass.sources.push(src);
            });
        });
        this.passes.push(pass);
    }

    private stopAll() {
        this.passes.forEach(p => p.sources.forEach((s) => {
            try {
                s.stop();
            } catch {
                // not started yet, or ended
            }
        }));
        this.passes = [];
    }

    /** schedule from the timeline's current frame */
    private startAt(frame: number) {
        this.stopAll();
        if (!this.tracks.length) return;
        const ctx = this.context();
        this.schedulePass(frame / this.frameRate, ctx.currentTime + LEAD);
        this.given = frame;
    }

    /** whatever changed under the scheduled sound: schedule again from where the picture is */
    restart() {
        if (this.playing && !this.scrubbing) {
            this.startAt(this.events.invoke('timeline.frame') as number);
        }
    }

    setPlaying(playing: boolean) {
        this.playing = playing;
        if (playing) {
            this.startAt(this.events.invoke('timeline.frame') as number);
        } else {
            this.stopAll();
        }
    }

    setScrubbing(scrubbing: boolean) {
        if (scrubbing === this.scrubbing) return;
        this.scrubbing = scrubbing;
        this.applyMaster();
        if (scrubbing) {
            this.stopAll();
        } else {
            this.restart();
        }
    }

    /** a frame the clock did not give: someone moved the playhead */
    frameChanged(frame: number) {
        if (this.playing && !this.scrubbing && this.clocked && frame !== this.given) {
            this.startAt(frame);
        }
    }

    // --- every update: the next pass, the listener and the sources

    update() {
        const ctx = this.ctx;
        if (!ctx) return;

        if (this.playing && this.passes.length) {
            const now = this.heard();
            const last = this.passes[this.passes.length - 1];
            if (!last.next && ctx.currentTime > last.ctxEnd - AHEAD) {
                last.next = true;
                this.schedulePass(0, last.ctxEnd);
            }
            // passes long heard are done with
            while (this.passes.length > 1 && this.passes[1].ctx0 <= now - 0.5) {
                this.passes.shift();
            }
        }

        if (this.nodes.size) this.place();
    }

    /** the listener where the viewport camera is, the sources where they are in the scene */
    private place() {
        const ctx = this.ctx;
        const camera = (this.scene.camera as any)?.mainCamera;
        const listener = ctx.listener;
        if (camera) {
            const m = camera.getWorldTransform() as Mat4;
            m.getTranslation(pos);
            // a camera looks down its -z
            m.getZ(fwd).mulScalar(-1).normalize();
            m.getY(up).normalize();
            if (listener.positionX) {
                setParam(listener.positionX, pos.x, ctx);
                setParam(listener.positionY, pos.y, ctx);
                setParam(listener.positionZ, pos.z, ctx);
                setParam(listener.forwardX, fwd.x, ctx);
                setParam(listener.forwardY, fwd.y, ctx);
                setParam(listener.forwardZ, fwd.z, ctx);
                setParam(listener.upX, up.x, ctx);
                setParam(listener.upY, up.y, ctx);
                setParam(listener.upZ, up.z, ctx);
            } else {
                listener.setPosition(pos.x, pos.y, pos.z);
                listener.setOrientation(fwd.x, fwd.y, fwd.z, up.x, up.y, up.z);
            }
        }
        const listenerPos = pos.clone();

        const time = this.sceneTime() ?? (this.events.invoke('timeline.frame') as number) / this.frameRate;
        this.nodes.forEach((n, track) => {
            const follow = track.followTransform();
            if (n.panner) {
                const s = track.settings;
                n.panner.refDistance = s.refDistance;
                n.panner.rolloffFactor = s.rolloff;
                // a keyed path is in scene seconds, as GSV_audio has it
                track.positionAt(time, dir);
                if (follow) follow.transformPoint(dir, dir);
                setParam(n.panner.positionX, dir.x, ctx);
                setParam(n.panner.positionY, dir.y, ctx);
                setParam(n.panner.positionZ, dir.z, ctx);
            }
            if (n.speakers.length) {
                // the field turns with what it follows; the camera's turn is the listener's
                if (follow) {
                    mat.copy(follow);
                    rot.setFromMat4(mat);
                } else {
                    rot.set(0, 0, 0, 1);
                }
                n.speakers.forEach((speaker, i) => {
                    rot.transformVector(SPEAKERS[i], dir);
                    setParam(speaker.positionX, listenerPos.x + dir.x, ctx);
                    setParam(speaker.positionY, listenerPos.y + dir.y, ctx);
                    setParam(speaker.positionZ, listenerPos.z + dir.z, ctx);
                });
            }
        });
    }

    trackRemoved(track: SceneAudio) {
        this.dropNodes(track);
        this.restart();
    }
}

const registerAudioEngine = (events: Events, scene: Scene) => {
    const engine = new AudioEngine(events, scene);

    events.function('audio.engine', () => engine);
    events.function('audio.clock', () => engine.clock());

    events.on('timeline.playing', (playing: boolean) => engine.setPlaying(playing));
    events.on('timeline.scrubbing', (scrubbing: boolean) => engine.setScrubbing(scrubbing));
    events.on('timeline.frame', (frame: number) => engine.frameChanged(frame));
    events.on('timeline.frames', () => engine.restart());
    events.on('timeline.frameRate', () => engine.restart());
    events.on('update', () => engine.update());

    events.on('scene.elementAdded', (element: unknown) => {
        if (element instanceof SceneAudio) engine.restart();
    });
    events.on('audio.removed', (track: SceneAudio) => engine.trackRemoved(track));

    // a change of offset or kind moves what is scheduled; gain, mute and
    // solo only turn it up or down
    events.on('audio.changed', () => {
        engine.applyGains();
        engine.restart();
    });
    events.on('audio.levels', () => engine.applyGains());

    // the master volume and mute, in the timeline
    events.function('audio.volume', () => engine.volume);
    events.function('audio.muted', () => engine.muted);
    events.on('audio.setVolume', (volume: number) => {
        engine.volume = Math.max(0, Math.min(2, volume));
        engine.applyMaster();
        events.fire('audio.volume', engine.volume);
    });
    events.on('audio.setMuted', (muted: boolean) => {
        engine.muted = muted;
        engine.applyMaster();
        events.fire('audio.muted', engine.muted);
    });

    return engine;
};

export { AudioEngine, registerAudioEngine };
