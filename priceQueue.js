// Runs market requests for prices one after the other.
// Steam limits market requests. So the queue waits between requests and pauses after
// a rate limit answer (HTTP 429). Each pause in a row is twice as long as the one before.

const defaultSleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

class PriceQueue {
    // runJob(job): does one request. Returns follow-up jobs (array) or nothing.
    //   A job is an object with a unique id. Errors with rateLimited = true pause the queue.
    // onProgress(status): optional, after each job and at the end.
    // onDone(status): optional, when the queue is empty after a run with at least one done job.
    constructor({ runJob, onProgress = () => {}, onDone = () => {}, logger = console,
        intervalMs = 3500, rateLimitPauseMs = 2 * 60 * 1000, maxPauseMs = 30 * 60 * 1000, maxRateLimitsInRow = 5,
        now = Date.now, sleep = defaultSleep }) {
        Object.assign(this, { runJob, onProgress, onDone, logger, intervalMs, rateLimitPauseMs, maxPauseMs,
            maxRateLimitsInRow, now, sleep });
        this.queue = [];
        this.queued = new Set();  // ids of queued jobs
        this.running = false;
        this.batch = { total: 0, done: 0, failed: 0 };
        this.pausedUntil = null;
        this.lastError = null;
    }

    // Adds jobs. Jobs with an id in the queue are not added again. Returns the count of new jobs.
    enqueue(jobs) {
        if (!this.running && this.queue.length === 0) {
            this.batch = { total: 0, done: 0, failed: 0 };
            this.lastError = null;
        }
        let added = 0;
        jobs.forEach(job => {
            if (this.queued.has(job.id)) return;
            this.queued.add(job.id);
            this.queue.push(job);
            added++;
        });
        this.batch.total += added;
        if (added > 0 && !this.running) {
            this.run().catch(err => this.logger.error(`Price queue stopped: ${err.stack || err}`));
        }
        return added;
    }

    // True if a job with this id waits or runs
    has(id) {
        return this.queued.has(id);
    }

    status() {
        return {
            running: this.running,
            pending: this.queue.length,
            ...this.batch,
            pausedUntil: this.pausedUntil,
            lastError: this.lastError,
        };
    }

    // Pause after the n-th rate limit in a row: base, 2 × base, 4 × base, ... up to maxPauseMs
    pauseMs(rateLimitsInRow) {
        return Math.min(this.maxPauseMs, this.rateLimitPauseMs * 2 ** (rateLimitsInRow - 1));
    }

    async run() {
        this.running = true;
        let rateLimitsInRow = 0;
        try {
            while (this.queue.length > 0) {
                const job = this.queue[0];
                let followUps = null;
                try {
                    followUps = await this.runJob(job);
                    this.batch.done++;
                    rateLimitsInRow = 0;
                } catch (err) {
                    this.lastError = err.message;
                    if (err.rateLimited) {
                        rateLimitsInRow++;
                        if (rateLimitsInRow > this.maxRateLimitsInRow) {
                            // Steam stays blocked. Stop. The next run (button or timer) tries again.
                            this.logger.warn(`Price queue: stopped after ${this.maxRateLimitsInRow} rate limits in a row`);
                            this.batch.failed += this.queue.length;
                            this.queue = [];
                            this.queued.clear();
                            break;
                        }
                        // Keep the job and try it again after the pause
                        const pause = this.pauseMs(rateLimitsInRow);
                        this.pausedUntil = this.now() + pause;
                        this.logger.warn(`Price queue: Steam rate limit on ${job.id}, pause ${Math.round(pause / 1000)}s`);
                        this.onProgress(this.status());
                        await this.sleep(pause);
                        this.pausedUntil = null;
                        continue;
                    }
                    this.batch.failed++;
                    this.logger.warn(`Price queue: ${job.id} failed: ${err.message}`);
                }
                this.queue.shift();
                this.queued.delete(job.id);
                if (Array.isArray(followUps) && followUps.length > 0) this.enqueue(followUps);
                this.onProgress(this.status());
                if (this.queue.length > 0) await this.sleep(this.intervalMs);
            }
        } finally {
            this.running = false;
            this.onProgress(this.status());
        }
        if (this.batch.done > 0) {
            try {
                await this.onDone(this.status());
            } catch (err) {
                this.logger.warn(`Price queue: after-run check failed: ${err.message}`);
            }
        }
    }
}

module.exports = { PriceQueue };
