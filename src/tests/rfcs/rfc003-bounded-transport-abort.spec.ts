/**
 * Offline spike for RFC-003. The bounded transport wrapper lives in this
 * file on purpose: production HTTP, WebSocket, and multichain call sites
 * stay unchanged until a later phase lifts the module into src/websdk/.
 *
 * No sockets, no SDK imports, no .only / .skip.
 */

export const MAX_TIMEOUT_MS = 2_147_483_647

const liveTimers = new Set<ReturnType<typeof setTimeout>>()
const liveUnlisteners = new Set<() => void>()

export class AbortError extends Error {
    constructor(message = "The operation was aborted") {
        super(message)
        this.name = "AbortError"
    }
}

export class DeadlineExceededError extends Error {
    readonly attempts: number

    constructor(message: string, attempts: number) {
        super(message)
        this.name = "DeadlineExceededError"
        this.attempts = attempts
    }
}

export class ResponseTooLargeError extends Error {
    readonly maxBytes: number
    readonly bufferedBytes: number
    readonly offendingBytes: number

    constructor(
        maxBytes: number,
        bufferedBytes: number,
        offendingBytes: number,
    ) {
        super(
            `response exceeded ${maxBytes} bytes before the body was buffered`,
        )
        this.name = "ResponseTooLargeError"
        this.maxBytes = maxBytes
        this.bufferedBytes = bufferedBytes
        this.offendingBytes = offendingBytes
    }
}

export class RetryableTransportError extends Error {
    constructor(message: string) {
        super(message)
        this.name = "RetryableTransportError"
    }
}

/** Last step before setTimeout. Never returns a delay Node would collapse. */
export function clampTimeoutMs(ms: number): number {
    if (typeof ms !== "number" || !Number.isFinite(ms)) {
        throw new TypeError(
            `timeout must be a finite number, got ${String(ms)}`,
        )
    }
    if (ms <= 0) {
        throw new RangeError(`timeout must be positive, got ${ms}`)
    }
    const truncated = Math.trunc(ms)
    if (truncated < 1) return 1
    if (truncated > MAX_TIMEOUT_MS) return MAX_TIMEOUT_MS
    return truncated
}

function errorFromSignal(signal: AbortSignal): Error {
    const reason: unknown = signal.reason
    if (reason instanceof DeadlineExceededError) return reason
    if (reason instanceof AbortError) return reason
    if (reason instanceof Error && reason.name === "AbortError") {
        return new AbortError(reason.message)
    }
    return new AbortError()
}

export function armTimer(ms: number, fn: () => void): () => void {
    const delay = clampTimeoutMs(ms)
    let cleared = false
    const handle = global.setTimeout(() => {
        liveTimers.delete(handle)
        if (!cleared) fn()
    }, delay)
    liveTimers.add(handle)
    return () => {
        if (cleared) return
        cleared = true
        global.clearTimeout(handle)
        liveTimers.delete(handle)
    }
}

function bindAbort(signal: AbortSignal, fn: () => void): () => void {
    if (signal.aborted) {
        fn()
        return () => {}
    }
    let bound = true
    const onAbort = () => {
        if (!bound) return
        bound = false
        liveUnlisteners.delete(unbind)
        signal.removeEventListener("abort", onAbort)
        fn()
    }
    const unbind = () => {
        if (!bound) return
        bound = false
        liveUnlisteners.delete(unbind)
        signal.removeEventListener("abort", onAbort)
    }
    signal.addEventListener("abort", onAbort)
    liveUnlisteners.add(unbind)
    return unbind
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(errorFromSignal(signal))
    const delay = clampTimeoutMs(ms)
    return new Promise((resolve, reject) => {
        let settled = false
        const finish = (action: () => void) => {
            if (settled) return
            settled = true
            action()
        }
        let cancelTimer: () => void = () => {}
        const unbind = bindAbort(signal, () => {
            finish(() => {
                cancelTimer()
                reject(errorFromSignal(signal))
            })
        })
        if (settled) return
        cancelTimer = armTimer(delay, () => {
            finish(() => {
                unbind()
                resolve()
            })
        })
    })
}

type Scheduled = { at: number; fn: () => void }

export type Clock = {
    now: () => number
    schedule: (ms: number, fn: () => void) => () => void
    wait: (ms: number, signal: AbortSignal) => Promise<void>
}

function systemClock(): Clock {
    return {
        now: () => Date.now(),
        schedule: (ms, fn) => armTimer(ms, fn),
        wait: (ms, signal) => abortableSleep(ms, signal),
    }
}

export function createVirtualClock(start = 0): Clock {
    let time = start
    const items: Scheduled[] = []
    const earliest = (): number | undefined => {
        let at: number | undefined
        for (const item of items) {
            if (at === undefined || item.at < at) at = item.at
        }
        return at
    }
    const fire = () => {
        const due = items
            .filter(item => item.at <= time)
            .sort((a, b) => a.at - b.at)
        for (const item of due) {
            const index = items.indexOf(item)
            if (index >= 0) items.splice(index, 1)
        }
        for (const item of due) item.fn()
    }
    return {
        now: () => time,
        schedule(ms, fn) {
            const item = { at: time + clampTimeoutMs(ms), fn }
            items.push(item)
            return () => {
                const index = items.indexOf(item)
                if (index >= 0) items.splice(index, 1)
            }
        },
        async wait(ms, signal) {
            let left = clampTimeoutMs(ms)
            while (left > 0) {
                if (signal.aborted) throw errorFromSignal(signal)
                const nextAt = earliest()
                const target = time + left
                if (nextAt !== undefined && nextAt <= target) {
                    left -= nextAt - time
                    time = nextAt
                    fire()
                    if (signal.aborted) throw errorFromSignal(signal)
                    continue
                }
                time = target
                fire()
                if (signal.aborted) throw errorFromSignal(signal)
                return
            }
        },
    }
}

export async function readBounded(
    source: AsyncIterable<Uint8Array>,
    maxBytes: number,
    signal: AbortSignal,
    contentLength?: number,
): Promise<Uint8Array> {
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
        throw new RangeError(
            `maxBytes must be a positive integer, got ${maxBytes}`,
        )
    }
    if (
        contentLength !== undefined &&
        (!Number.isInteger(contentLength) || contentLength < 0)
    ) {
        throw new RangeError(
            `contentLength must be a non-negative integer, got ${String(contentLength)}`,
        )
    }
    if (contentLength !== undefined && contentLength > maxBytes) {
        throw new ResponseTooLargeError(maxBytes, 0, contentLength)
    }
    const chunks: Uint8Array[] = []
    let buffered = 0
    for await (const chunk of source) {
        if (signal.aborted) throw errorFromSignal(signal)
        if (buffered + chunk.byteLength > maxBytes) {
            throw new ResponseTooLargeError(
                maxBytes,
                buffered,
                chunk.byteLength,
            )
        }
        chunks.push(chunk)
        buffered += chunk.byteLength
    }
    const out = new Uint8Array(buffered)
    let offset = 0
    for (const chunk of chunks) {
        out.set(chunk, offset)
        offset += chunk.byteLength
    }
    return out
}

export class BoundedLru<V> {
    private readonly entries = new Map<string, { value: V; bytes: number }>()
    private totalBytes = 0

    constructor(
        private readonly maxEntries: number,
        private readonly maxBytes: number,
        private readonly sizeOf: (value: V) => number,
    ) {
        if (!Number.isInteger(maxEntries) || maxEntries < 1) {
            throw new RangeError("maxEntries must be a positive integer")
        }
        if (!Number.isInteger(maxBytes) || maxBytes < 1) {
            throw new RangeError("maxBytes must be a positive integer")
        }
    }

    get size(): number {
        return this.entries.size
    }

    get bytes(): number {
        return this.totalBytes
    }

    get(key: string): V | undefined {
        const hit = this.entries.get(key)
        if (!hit) return undefined
        this.entries.delete(key)
        this.entries.set(key, hit)
        return hit.value
    }

    set(key: string, value: V): void {
        const bytes = this.sizeOf(value)
        if (!Number.isInteger(bytes) || bytes < 0) {
            throw new RangeError("entry size must be a non-negative integer")
        }
        if (bytes > this.maxBytes) {
            throw new RangeError(
                `entry of ${bytes} bytes exceeds the cache byte cap of ${this.maxBytes}`,
            )
        }
        if (this.entries.has(key)) this.delete(key)
        while (
            this.entries.size >= this.maxEntries ||
            this.totalBytes + bytes > this.maxBytes
        ) {
            const oldest = this.entries.keys().next().value
            if (oldest === undefined) break
            this.delete(oldest)
        }
        this.entries.set(key, { value, bytes })
        this.totalBytes += bytes
    }

    private delete(key: string): void {
        const hit = this.entries.get(key)
        if (!hit) return
        this.entries.delete(key)
        this.totalBytes -= hit.bytes
    }
}

export type AttemptContext = {
    signal: AbortSignal
    attempt: number
    remainingMs: number
}

export type AttemptOutcome = {
    stream: AsyncIterable<Uint8Array>
    contentLength?: number
}

export type BoundedRequestOptions = {
    signal?: AbortSignal
    timeoutMs: number
    deadlineMs?: number
    maxRetries: number
    maxBytes: number
    baseSleepMs?: number
    maxSleepMs?: number
    clock?: Clock
    attempt: (ctx: AttemptContext) => Promise<AttemptOutcome>
}

function linkSignals(signals: AbortSignal[]): {
    signal: AbortSignal
    dispose: () => void
} {
    const controller = new AbortController()
    const unbinds: Array<() => void> = []
    const abortFrom = (source: AbortSignal) => {
        if (!controller.signal.aborted) controller.abort(source.reason)
    }
    for (const source of signals) {
        if (source.aborted) {
            abortFrom(source)
            break
        }
        unbinds.push(bindAbort(source, () => abortFrom(source)))
    }
    return {
        signal: controller.signal,
        dispose: () => {
            for (const unbind of unbinds) unbind()
            unbinds.length = 0
        },
    }
}

async function executeAttempt(
    run: BoundedRequestOptions["attempt"],
    parent: AbortSignal,
    timeoutMs: number,
    maxBytes: number,
    clock: Clock,
    attempt: number,
    remainingMs: number,
): Promise<Uint8Array> {
    const child = new AbortController()
    const unbind = bindAbort(parent, () => {
        if (!child.signal.aborted) child.abort(parent.reason)
    })
    const cancel = clock.schedule(timeoutMs, () => {
        if (!child.signal.aborted) {
            child.abort(
                new DeadlineExceededError(
                    `attempt timed out after ${timeoutMs}ms`,
                    attempt,
                ),
            )
        }
    })
    try {
        const outcome = await run({
            signal: child.signal,
            attempt,
            remainingMs,
        })
        return await readBounded(
            outcome.stream,
            maxBytes,
            child.signal,
            outcome.contentLength,
        )
    } finally {
        cancel()
        unbind()
    }
}

export async function boundedRequest(
    opts: BoundedRequestOptions,
): Promise<Uint8Array> {
    if (!Number.isInteger(opts.maxRetries) || opts.maxRetries < 0) {
        throw new RangeError("maxRetries must be a non-negative integer")
    }
    const clock = opts.clock ?? systemClock()
    const budgetInput = opts.deadlineMs ?? opts.timeoutMs
    if (!Number.isFinite(budgetInput) || budgetInput <= 0) {
        throw new DeadlineExceededError("deadline budget is already expired", 0)
    }
    const budget = clampTimeoutMs(budgetInput)
    const started = clock.now()
    const deadline = new AbortController()
    const cancelDeadline = clock.schedule(budget, () => {
        if (!deadline.signal.aborted) {
            deadline.abort(
                new DeadlineExceededError(
                    `deadline of ${budget}ms exceeded`,
                    0,
                ),
            )
        }
    })
    const sources = opts.signal
        ? [deadline.signal, opts.signal]
        : [deadline.signal]
    const linked = linkSignals(sources)
    const remaining = () => budget - (clock.now() - started)
    const baseSleepMs = opts.baseSleepMs ?? 1
    const maxSleepMs = opts.maxSleepMs ?? 8_000
    let made = 0

    try {
        for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
            if (opts.signal?.aborted) throw new AbortError()
            if (deadline.signal.aborted || remaining() <= 0) {
                throw new DeadlineExceededError(
                    `deadline of ${budget}ms exceeded`,
                    made,
                )
            }
            const attemptBudget = Math.min(
                clampTimeoutMs(opts.timeoutMs),
                remaining(),
            )
            made += 1
            try {
                return await executeAttempt(
                    opts.attempt,
                    linked.signal,
                    attemptBudget,
                    opts.maxBytes,
                    clock,
                    attempt,
                    attemptBudget,
                )
            } catch (err) {
                if (opts.signal?.aborted) throw new AbortError()
                if (err instanceof ResponseTooLargeError) throw err
                if (
                    err instanceof DeadlineExceededError ||
                    deadline.signal.aborted ||
                    remaining() <= 0
                ) {
                    throw err instanceof DeadlineExceededError
                        ? new DeadlineExceededError(err.message, made)
                        : new DeadlineExceededError(
                              `deadline of ${budget}ms exceeded`,
                              made,
                          )
                }
                const retryable = err instanceof RetryableTransportError
                if (!retryable || attempt >= opts.maxRetries) throw err
                const backoff = Math.min(baseSleepMs * 2 ** attempt, maxSleepMs)
                const waitMs = Math.min(backoff, remaining())
                if (waitMs <= 0) {
                    throw new DeadlineExceededError(
                        `deadline of ${budget}ms exceeded`,
                        made,
                    )
                }
                // The sleep sits outside the attempt try/catch. A deadline
                // that fires during the sleep must stop the loop here, with
                // the attempt count already made, and must not be retried.
                try {
                    await clock.wait(waitMs, linked.signal)
                } catch (waitErr) {
                    if (opts.signal?.aborted) throw new AbortError()
                    if (
                        waitErr instanceof AbortError &&
                        !deadline.signal.aborted
                    ) {
                        throw waitErr
                    }
                    throw new DeadlineExceededError(
                        `deadline of ${budget}ms exceeded`,
                        made,
                    )
                }
                if (opts.signal?.aborted) throw new AbortError()
                if (deadline.signal.aborted || remaining() <= 0) {
                    throw new DeadlineExceededError(
                        `deadline of ${budget}ms exceeded`,
                        made,
                    )
                }
            }
        }
        throw new DeadlineExceededError(
            `deadline of ${budget}ms exceeded`,
            made,
        )
    } finally {
        cancelDeadline()
        linked.dispose()
    }
}

function scriptedStream(chunks: Uint8Array[]): AsyncIterable<Uint8Array> & {
    readonly pulled: number
} {
    let pulled = 0
    return {
        get pulled() {
            return pulled
        },
        async *[Symbol.asyncIterator]() {
            for (const chunk of chunks) {
                pulled += 1
                yield chunk
            }
        },
    }
}

async function settle(): Promise<void> {
    await new Promise(resolve => setImmediate(resolve))
}

afterEach(() => {
    for (const handle of liveTimers) global.clearTimeout(handle)
    liveTimers.clear()
    for (const unbind of [...liveUnlisteners]) unbind()
    liveUnlisteners.clear()
})

describe("32-bit timer overflow clamping", () => {
    it("clamps a delay above the signed 32-bit maximum before setTimeout", () => {
        expect(MAX_TIMEOUT_MS).toBe(2_147_483_647)
        expect(clampTimeoutMs(1)).toBe(1)
        expect(clampTimeoutMs(1.9)).toBe(1)
        expect(clampTimeoutMs(MAX_TIMEOUT_MS)).toBe(MAX_TIMEOUT_MS)
        expect(clampTimeoutMs(MAX_TIMEOUT_MS + 1)).toBe(MAX_TIMEOUT_MS)
        expect(clampTimeoutMs(2 ** 32)).toBe(MAX_TIMEOUT_MS)
        expect(clampTimeoutMs(Number.MAX_SAFE_INTEGER)).toBe(MAX_TIMEOUT_MS)
        expect(() => clampTimeoutMs(Number.NaN)).toThrow(TypeError)
        expect(() => clampTimeoutMs(Number.POSITIVE_INFINITY)).toThrow(
            TypeError,
        )
        expect(() => clampTimeoutMs(0)).toThrow(RangeError)
        expect(() => clampTimeoutMs(-5)).toThrow(RangeError)

        const delays: number[] = []
        const spy = jest.spyOn(global, "setTimeout").mockImplementation(((
            _fn: () => void,
            ms?: number,
        ) => {
            delays.push(Number(ms))
            return 0 as unknown as ReturnType<typeof setTimeout>
        }) as unknown as typeof setTimeout)
        try {
            const cancel = armTimer(2 ** 32, () => {})
            expect(delays).toEqual([MAX_TIMEOUT_MS])
            expect(delays[0]).not.toBe(2 ** 32)
            cancel()
            expect(liveTimers.size).toBe(0)
        } finally {
            spy.mockRestore()
        }
    })

    it("shows Node turns an unclamped delay above 2147483647 into a 1ms timer", async () => {
        const start = Date.now()
        await new Promise<void>(resolve => {
            setTimeout(() => resolve(), 2 ** 31)
        })
        expect(Date.now() - start).toBeLessThan(1_000)
    })
})

describe("caller AbortSignal cancels retries without leaks", () => {
    it("aborts during backoff and does not start another attempt", async () => {
        const caller = new AbortController()
        let attempts = 0
        const started = Date.now()
        const pending = boundedRequest({
            signal: caller.signal,
            timeoutMs: 10_000,
            deadlineMs: 60_000,
            maxRetries: 4,
            maxBytes: 128,
            baseSleepMs: 30_000,
            attempt: async () => {
                attempts += 1
                throw new RetryableTransportError("connection reset")
            },
        })

        const armed = Date.now()
        while (liveTimers.size < 2 && Date.now() - armed < 1_000) {
            await settle()
        }
        expect(attempts).toBe(1)
        expect(liveTimers.size).toBeGreaterThan(0)
        expect(liveUnlisteners.size).toBeGreaterThan(0)

        caller.abort()
        await expect(pending).rejects.toBeInstanceOf(AbortError)
        expect(attempts).toBe(1)
        expect(liveTimers.size).toBe(0)
        expect(liveUnlisteners.size).toBe(0)
        expect(Date.now() - started).toBeLessThan(2_000)
    })

    it("cancels the in-flight attempt and removes its socket listener", async () => {
        const caller = new AbortController()
        let attempts = 0
        let socketListeners = 0
        const pending = boundedRequest({
            signal: caller.signal,
            timeoutMs: 30_000,
            deadlineMs: 60_000,
            maxRetries: 4,
            maxBytes: 64,
            baseSleepMs: 30_000,
            attempt: ctx =>
                new Promise<AttemptOutcome>((_resolve, reject) => {
                    attempts += 1
                    const onAbort = () => {
                        socketListeners -= 1
                        ctx.signal.removeEventListener("abort", onAbort)
                        reject(new AbortError())
                    }
                    ctx.signal.addEventListener("abort", onAbort)
                    socketListeners += 1
                }),
        })

        expect(attempts).toBe(1)
        expect(socketListeners).toBe(1)
        expect(liveTimers.size).toBeGreaterThan(0)

        caller.abort()
        await expect(pending).rejects.toBeInstanceOf(AbortError)
        expect(attempts).toBe(1)
        expect(socketListeners).toBe(0)
        expect(liveTimers.size).toBe(0)
        expect(liveUnlisteners.size).toBe(0)
    })
})

describe("oversized response bodies are rejected before full buffering", () => {
    const clock = createVirtualClock()

    it("rejects a declared content-length before pulling any chunk", async () => {
        const stream = scriptedStream([new Uint8Array(100)])
        const err = await boundedRequest({
            timeoutMs: 1_000,
            deadlineMs: 1_000,
            maxRetries: 3,
            maxBytes: 50,
            clock,
            attempt: async () => ({ stream, contentLength: 100 }),
        }).catch(caught => caught)

        expect(err).toBeInstanceOf(ResponseTooLargeError)
        expect(err.bufferedBytes).toBe(0)
        expect(err.offendingBytes).toBe(100)
        expect(stream.pulled).toBe(0)
        expect(liveTimers.size).toBe(0)
        expect(liveUnlisteners.size).toBe(0)
    })

    it("stops the stream on the chunk that would cross the cap", async () => {
        const stream = scriptedStream([
            new Uint8Array(40),
            new Uint8Array(40),
            new Uint8Array(10_000),
        ])
        const err = await boundedRequest({
            timeoutMs: 1_000,
            deadlineMs: 1_000,
            maxRetries: 3,
            maxBytes: 50,
            clock,
            attempt: async () => ({ stream }),
        }).catch(caught => caught)

        expect(err).toBeInstanceOf(ResponseTooLargeError)
        expect(err.maxBytes).toBe(50)
        expect(err.bufferedBytes).toBe(40)
        expect(err.offendingBytes).toBe(40)
        expect(stream.pulled).toBe(2)
        expect(liveTimers.size).toBe(0)
        expect(liveUnlisteners.size).toBe(0)
    })

    it("returns a body that fits the cap", async () => {
        const stream = scriptedStream([new Uint8Array([1, 2, 3])])
        const body = await boundedRequest({
            timeoutMs: 1_000,
            deadlineMs: 1_000,
            maxRetries: 0,
            maxBytes: 10,
            clock,
            attempt: async () => ({ stream }),
        })
        expect(Array.from(body)).toEqual([1, 2, 3])
        expect(stream.pulled).toBe(1)
    })
})

describe("deadline budget stops retry loops on expiry", () => {
    it("stops with attempts remaining on a virtual clock", async () => {
        const clock = createVirtualClock()
        let attempts = 0
        const err = await boundedRequest({
            timeoutMs: 1_000,
            deadlineMs: 100,
            maxRetries: 5,
            maxBytes: 32,
            baseSleepMs: 80,
            clock,
            attempt: async () => {
                attempts += 1
                throw new RetryableTransportError("node unavailable")
            },
        }).catch(caught => caught)

        expect(err).toBeInstanceOf(DeadlineExceededError)
        expect(err.attempts).toBe(2)
        expect(attempts).toBe(2)
        expect(attempts).toBeLessThan(5 + 1)
        expect(liveTimers.size).toBe(0)
        expect(liveUnlisteners.size).toBe(0)
    })

    it("stops a real-timer retry loop once the deadline passes", async () => {
        let attempts = 0
        const started = Date.now()
        const err = await boundedRequest({
            timeoutMs: 20,
            deadlineMs: 80,
            maxRetries: 20,
            maxBytes: 32,
            baseSleepMs: 50,
            attempt: async () => {
                attempts += 1
                throw new RetryableTransportError("node unavailable")
            },
        }).catch(caught => caught)

        expect(err).toBeInstanceOf(DeadlineExceededError)
        expect(attempts).toBeGreaterThan(0)
        expect(attempts).toBeLessThanOrEqual(4)
        expect(Date.now() - started).toBeLessThan(2_000)
        expect(liveTimers.size).toBe(0)
        expect(liveUnlisteners.size).toBe(0)
    })
})

describe("bounded LRU cache", () => {
    it("evicts the least recently used entry and refuses an oversized one", () => {
        const cache = new BoundedLru<Uint8Array>(
            2,
            100,
            value => value.byteLength,
        )
        cache.set("a", new Uint8Array(40))
        cache.set("b", new Uint8Array(40))
        expect(cache.get("a")?.byteLength).toBe(40)
        cache.set("c", new Uint8Array(40))
        expect(cache.get("b")).toBeUndefined()
        expect(cache.get("a")?.byteLength).toBe(40)
        expect(cache.get("c")?.byteLength).toBe(40)

        expect(() => cache.set("d", new Uint8Array(101))).toThrow(RangeError)
        expect(cache.get("a")?.byteLength).toBe(40)
        expect(cache.size).toBe(2)
    })
})
