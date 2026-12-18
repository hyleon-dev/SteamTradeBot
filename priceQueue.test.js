const { PriceQueue } = require('./priceQueue');

const silentLogger = { warn: () => {}, error: () => {}, info: () => {} };

function rateLimit() {
    const err = new Error('429');
    err.rateLimited = true;
    return err;
}

const job = (id, extra = {}) => ({ id, ...extra });

// Queue with a fake sleep. ran: ids of the jobs that ran. sleeps: list of the wait times.
function createQueue({ runJob, ...opts } = {}) {
    const ran = [];
    const sleeps = [];
    const queue = new PriceQueue({
        runJob: runJob || (async (j) => { ran.push(j.id); }),
        logger: silentLogger,
        intervalMs: 3500,
        rateLimitPauseMs: 120000,
        maxPauseMs: 30 * 60000,
        sleep: async (ms) => { sleeps.push(ms); },
        ...opts,
    });
    return { queue, ran, sleeps };
}

// Waits until the queue is idle
async function idle(queue) {
    while (queue.running) await new Promise(resolve => setImmediate(resolve));
}

test('runs all jobs one after the other with a pause between them', async () => {
    const { queue, ran, sleeps } = createQueue();
    expect(queue.enqueue([job('a'), job('b'), job('c')])).toBe(3);
    await idle(queue);
    expect(ran).toEqual(['a', 'b', 'c']);
    expect(sleeps).toEqual([3500, 3500]);
    expect(queue.status()).toMatchObject({ running: false, pending: 0, total: 3, done: 3, failed: 0 });
});

test('queued jobs are not added again', async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const ran = [];
    const { queue } = createQueue({ runJob: async (j) => { await gate; ran.push(j.id); } });
    expect(queue.enqueue([job('a'), job('b')])).toBe(2);
    expect(queue.has('a')).toBe(true);
    expect(queue.enqueue([job('a'), job('b'), job('c')])).toBe(1);
    release();
    await idle(queue);
    expect(ran).toEqual(['a', 'b', 'c']);
    expect(queue.has('a')).toBe(false);
    expect(queue.status().total).toBe(3);
});

test('follow-up jobs of a job are queued and counted', async () => {
    const ran = [];
    const { queue } = createQueue({
        runJob: async (j) => { ran.push(j.id); return j.id === 'search' ? [job('p1'), job('p2')] : []; },
    });
    queue.enqueue([job('search')]);
    await idle(queue);
    expect(ran).toEqual(['search', 'p1', 'p2']);
    expect(queue.status()).toMatchObject({ total: 3, done: 3 });
});

test('a failed job is counted and the queue goes on', async () => {
    const { queue } = createQueue({
        runJob: async (j) => { if (j.id === 'bad') throw new Error('boom'); },
    });
    queue.enqueue([job('bad'), job('good')]);
    await idle(queue);
    expect(queue.status()).toMatchObject({ done: 1, failed: 1, lastError: 'boom' });
});

test('rate limit: pause, then the same job again', async () => {
    let calls = 0;
    const { queue, sleeps } = createQueue({
        runJob: async () => { calls++; if (calls === 1) throw rateLimit(); },
    });
    queue.enqueue([job('a')]);
    await idle(queue);
    expect(calls).toBe(2);
    expect(sleeps).toEqual([120000]);
    expect(queue.status()).toMatchObject({ done: 1, failed: 0, pausedUntil: null });
});

test('rate limits in a row: each pause twice as long, up to the max', async () => {
    let calls = 0;
    const { queue, sleeps } = createQueue({
        runJob: async () => { calls++; if (calls <= 5) throw rateLimit(); },
    });
    queue.enqueue([job('a')]);
    await idle(queue);
    expect(sleeps).toEqual([120000, 240000, 480000, 960000, 1800000]);
    expect(queue.status().done).toBe(1);
});

test('too many rate limits in a row: the queue stops', async () => {
    const { queue } = createQueue({ runJob: async () => { throw rateLimit(); }, maxRateLimitsInRow: 2 });
    queue.enqueue([job('a'), job('b'), job('c')]);
    await idle(queue);
    expect(queue.status()).toMatchObject({ running: false, pending: 0, failed: 3 });
    // A new run starts a new batch
    expect(queue.enqueue([job('a')])).toBe(1);
    await idle(queue);
    expect(queue.status().total).toBe(1);
});

test('onProgress gets the status after each job and at the end', async () => {
    const events = [];
    const { queue } = createQueue({ onProgress: (s) => events.push({ ...s }) });
    queue.enqueue([job('a'), job('b')]);
    await idle(queue);
    expect(events.map(e => e.done)).toEqual([1, 2, 2]);
    expect(events[events.length - 1].running).toBe(false);
});

test('onDone runs after a run with done jobs', async () => {
    const done = [];
    const { queue } = createQueue({ onDone: async (status) => { done.push(status.done); } });
    queue.enqueue([job('a'), job('b')]);
    await idle(queue);
    await new Promise(resolve => setImmediate(resolve));
    expect(done).toEqual([2]);
});

test('onDone does not run when all jobs failed. Its error does not stop the queue.', async () => {
    const done = [];
    const { queue } = createQueue({ runJob: async () => { throw new Error('x'); }, onDone: async () => { done.push(1); } });
    queue.enqueue([job('a')]);
    await idle(queue);
    await new Promise(resolve => setImmediate(resolve));
    expect(done).toEqual([]);

    const warns = [];
    const { queue: q2 } = createQueue({
        logger: { ...silentLogger, warn: (t) => warns.push(t) },
        onDone: async () => { throw new Error('boom'); },
    });
    q2.enqueue([job('a')]);
    await idle(q2);
    await new Promise(resolve => setImmediate(resolve));
    expect(warns).toEqual(['Price queue: after-run check failed: boom']);
});
