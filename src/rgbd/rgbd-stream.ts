import { ALL_FORMATS, BlobSource, Input, VideoSampleSink, type VideoSample } from 'mediabunny';

import { buffersOf, type FrameBuffers, type FrameJob, type FrameResult, type Handover } from './rgbd-frame-worker';

/**
 * A packed RGB-D video played in real time (rgbd-source.ts): one decoder
 * walks the video forward with WebCodecs, never seeking per frame, and
 * hands each decoded frame - a VideoFrame, without a copy - to one of a
 * few workers (rgbd-frame-worker.ts), which turn it into the rows the GPU
 * draws. Several frames are in the works at once, so the time a frame
 * takes is spread over the workers, and frames the timeline has passed
 * are left undecoded or thrown away.
 */

/** the workers: a few, a quarter of the cores at most, never more than 4 */
class FramePool {
    private workers: Worker[] = [];
    private idle: Worker[] = [];
    private waiting: { job: FrameJob, transfer: Handover, resolve: (r: FrameResult) => void, reject: (e: Error) => void }[] = [];
    private running: Map<Worker, { resolve: (r: FrameResult) => void, reject: (e: Error) => void }> = new Map();

    static async create(): Promise<FramePool | null> {
        if (typeof VideoFrame === 'undefined' || typeof OffscreenCanvas === 'undefined') return null;
        const size = Math.max(1, Math.min(4, Math.floor((navigator.hardwareConcurrency || 4) / 4)));
        const url = new URL('rgbd-frame-worker.js', document.baseURI);
        const ready = Array.from({ length: size }, () => new Promise<Worker | null>((resolve) => {
            let worker: Worker;
            try {
                worker = new Worker(url, { type: 'module' });
            } catch {
                resolve(null);
                return;
            }
            const timer = setTimeout(() => {
                worker.terminate();
                resolve(null);
            }, 5000);
            worker.onerror = () => {
                clearTimeout(timer);
                worker.terminate();
                resolve(null);
            };
            worker.onmessage = () => {
                clearTimeout(timer);
                resolve(worker);
            };
            worker.postMessage({ ping: true });
        }));
        const workers = (await Promise.all(ready)).filter(Boolean);
        if (!workers.length) return null;
        const pool = new FramePool();
        pool.workers = workers;
        pool.idle = [...workers];
        for (const worker of workers) {
            worker.onmessage = (message: MessageEvent) => pool.answer(worker, message.data);
            worker.onerror = (event: ErrorEvent) => pool.answer(worker, { error: event.message || 'RGB-D frame worker failed' });
        }
        return pool;
    }

    get size() {
        return this.workers.length;
    }

    /** jobs handed over and not answered yet */
    get busy() {
        return this.running.size + this.waiting.length;
    }

    run(job: FrameJob, transfer: Handover): Promise<FrameResult> {
        return new Promise((resolve, reject) => {
            this.waiting.push({ job, transfer, resolve, reject });
            this.next();
        });
    }

    private next() {
        while (this.idle.length && this.waiting.length) {
            const worker = this.idle.pop();
            const { job, transfer, resolve, reject } = this.waiting.shift();
            this.running.set(worker, { resolve, reject });
            worker.postMessage(job, transfer);
        }
    }

    private answer(worker: Worker, data: any) {
        const job = this.running.get(worker);
        this.running.delete(worker);
        this.idle.push(worker);
        if (job) {
            if (data?.error) job.reject(new Error(data.error));
            else job.resolve(data as FrameResult);
        }
        this.next();
    }

    destroy() {
        this.workers.forEach(w => w.terminate());
        this.waiting.forEach(w => w.reject(new Error('stopped')));
        this.running.forEach(r => r.reject(new Error('stopped')));
        this.workers = [];
        this.idle = [];
        this.waiting = [];
        this.running.clear();
    }
}

type Wanted = {
    make: (frame: VideoFrame, rotation: number, fullWidth: number, fullHeight: number) => { job: FrameJob, transfer: Handover };
    resolve: (r: FrameResult) => void;
    reject: (e: Error) => void;
};

/** how far ahead of where the decoder is a frame may be before it seeks rather than walks */
const WALK = 45;

class PackedFrameStream {
    readonly fps: number;
    readonly frameCount: number;
    readonly width: number;
    readonly height: number;
    private input: Input;
    private sink: VideoSampleSink;
    private pool: FramePool;
    private first: number;
    private rotation: number;
    private iter: AsyncGenerator<VideoSample, void, unknown> | null = null;
    // the index of the next frame the decoder gives
    private at = -1;
    private wanted = new Map<number, Wanted>();
    private pumping = false;
    private destroyed = false;

    private constructor(input: Input, sink: VideoSampleSink, pool: FramePool, info: { fps: number, frameCount: number, first: number, rotation: number, width: number, height: number }) {
        this.input = input;
        this.sink = sink;
        this.pool = pool;
        this.fps = info.fps;
        this.frameCount = info.frameCount;
        this.first = info.first;
        this.rotation = info.rotation;
        this.width = info.width;
        this.height = info.height;
    }

    /** null where the browser cannot: no workers, no VideoFrame, a codec it cannot decode */
    static async open(file: Blob, fps: number, frameCount: number): Promise<PackedFrameStream | null> {
        const pool = await FramePool.create();
        if (!pool) return null;
        const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
        try {
            const track = await input.getPrimaryVideoTrack();
            if (!track || !(await track.canDecode())) throw new Error('cannot decode');
            const rotation = await track.getRotation();
            const first = await track.getFirstTimestamp();
            return new PackedFrameStream(input, new VideoSampleSink(track), pool, {
                fps, frameCount, first, rotation, width: track.displayWidth, height: track.displayHeight
            });
        } catch {
            pool.destroy();
            input.dispose?.();
            return null;
        }
    }

    get workers() {
        return this.pool.size;
    }

    /** frames asked for and not in yet */
    get pending() {
        return this.wanted.size + this.pool.busy;
    }

    /** the frame the decoder gives next: one before it means seeking back */
    get position() {
        return this.at;
    }

    /** a frame through a worker; `make` writes the job once the frame is decoded */
    frame(index: number, make: Wanted['make']): Promise<FrameResult> {
        return new Promise((resolve, reject) => {
            this.wanted.get(index)?.reject(new Error('asked again'));
            this.wanted.set(index, { make, resolve, reject });
            this.pump();
        });
    }

    /** let go of the frames asked for that `keep` does not want any more */
    drop(keep: (index: number) => boolean) {
        this.wanted.forEach((w, index) => {
            if (!keep(index)) {
                this.wanted.delete(index);
                w.reject(new Error('dropped'));
            }
        });
    }

    private async pump() {
        if (this.pumping) return;
        this.pumping = true;
        try {
            while (this.wanted.size && !this.destroyed) {
                const target = Math.min(...this.wanted.keys());
                if (!this.iter || target < this.at || target > this.at + WALK) {
                    await this.iter?.return();
                    // a little before the frame's start, so rounding never lands on the next
                    this.iter = this.sink.samples(Math.max(this.first, this.first + (target - 0.25) / this.fps));
                    this.at = target;
                }
                // the decoder keeps a few frames of its own: no more in the
                // workers' queue than they can take, or decoding stalls
                while (this.pool.busy >= this.pool.size * 2 && !this.destroyed) {
                    await new Promise((resolve) => {
                        setTimeout(resolve, 2);
                    });
                }
                const { value: sample, done } = await this.iter.next();
                if (done || !sample) {
                    this.iter = null;
                    // past the end: what is left cannot come
                    this.wanted.forEach((w, index) => {
                        if (index >= this.at) {
                            this.wanted.delete(index);
                            w.reject(new Error(`frame ${index} did not decode`));
                        }
                    });
                    continue;
                }
                const index = Math.max(this.at, Math.round((sample.timestamp - this.first) * this.fps));
                this.at = index + 1;
                const want = this.wanted.get(index);
                if (!want) {
                    sample.close();
                    continue;
                }
                this.wanted.delete(index);
                let frame: VideoFrame;
                try {
                    frame = sample.toVideoFrame();
                } finally {
                    sample.close();
                }
                const { job, transfer } = want.make(frame, this.rotation, this.width, this.height);
                this.pool.run(job, [frame, ...transfer]).then(want.resolve, want.reject);
            }
        } catch (error) {
            this.iter = null;
            this.wanted.forEach(w => w.reject(error));
            this.wanted.clear();
        } finally {
            this.pumping = false;
        }
    }

    destroy() {
        this.destroyed = true;
        this.drop(() => false);
        this.iter?.return().catch((): void => undefined);
        this.iter = null;
        this.pool.destroy();
        this.input.dispose?.();
    }
}

/** the job's arrays that go to the worker without a copy */
const reuseTransfer = (b: FrameBuffers | undefined): Handover => (b ? buffersOf(b) : []);

export { PackedFrameStream, reuseTransfer };
