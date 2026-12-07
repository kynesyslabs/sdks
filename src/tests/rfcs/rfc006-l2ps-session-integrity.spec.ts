/**
 * Offline spike for RFC-006. The codec lives in this file so the test does
 * not import the SDK. Production peers still seal frames without session
 * additional data. See docs/rfcs/rfc-006-l2ps-session-frame-integrity.md.
 */

const FRAME_DOMAIN = "l2ps-session-frame:v2"
const MAX_FIELD_BYTES = 2048
const DEFAULT_REPLAY_WINDOW = 64
const DEFAULT_MAX_AHEAD = 256
const DEFAULT_MAX_WAITERS = 32

type IntegrityCode =
    | "malformed"
    | "session"
    | "sender"
    | "recipient"
    | "aad"
    | "replay"
    | "window"
    | "closed"
    | "overflow"
    | "timeout"
    | "duplicate"

class IntegrityError extends Error {
    readonly code: IntegrityCode

    constructor(code: IntegrityCode, message: string) {
        super(message)
        this.name = "IntegrityError"
        this.code = code
    }
}

interface FrameBinding {
    sessionId: string
    sender: string
    recipient: string
    sequence: number
}

interface LocalSession {
    sessionId: string
    localId: string
    peerId: string
}

interface SessionFrame {
    v: 2
    sessionId: string
    sender: string
    recipient: string
    sequence: number
    nonceB64: string
    ciphertextB64: string
}

function utf8(text: string): Uint8Array {
    return new TextEncoder().encode(text)
}

function concat(parts: Uint8Array[]): Uint8Array {
    let total = 0
    for (const part of parts) total += part.length
    const out = new Uint8Array(total)
    let offset = 0
    for (const part of parts) {
        out.set(part, offset)
        offset += part.length
    }
    return out
}

function assertSequence(sequence: number): void {
    if (!Number.isSafeInteger(sequence) || sequence < 1) {
        throw new IntegrityError(
            "malformed",
            "sequence must be a positive safe integer",
        )
    }
}

function lenPrefixed(text: string): Uint8Array {
    if (typeof text !== "string") {
        throw new IntegrityError("malformed", "identity field must be a string")
    }
    const body = utf8(text)
    if (body.length === 0 || body.length > MAX_FIELD_BYTES) {
        throw new IntegrityError(
            "malformed",
            "identity field is empty or longer than 2048 bytes",
        )
    }
    const out = new Uint8Array(4 + body.length)
    new DataView(out.buffer).setUint32(0, body.length, false)
    out.set(body, 4)
    return out
}

function canonicalAad(binding: FrameBinding): Uint8Array {
    assertSequence(binding.sequence)
    const fields = lenPrefixed(FRAME_DOMAIN)
    const session = lenPrefixed(binding.sessionId)
    const sender = lenPrefixed(binding.sender)
    const recipient = lenPrefixed(binding.recipient)
    const sequence = new Uint8Array(8)
    new DataView(sequence.buffer).setBigUint64(0, BigInt(binding.sequence), false)
    return concat([fields, session, sender, recipient, sequence])
}

function asBuffer(bytes: Uint8Array): ArrayBuffer {
    return bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer
}

function bytesToB64(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString("base64")
}

function b64ToBytes(value: string): Uint8Array {
    return new Uint8Array(Buffer.from(value, "base64"))
}

async function importSessionKey(raw: Uint8Array): Promise<CryptoKey> {
    if (raw.byteLength !== 32) {
        throw new IntegrityError("malformed", "session key must be 32 bytes")
    }
    return crypto.subtle.importKey("raw", asBuffer(raw), { name: "AES-GCM" }, false, [
        "encrypt",
        "decrypt",
    ])
}

async function sealFrame(
    key: CryptoKey,
    binding: FrameBinding,
    plaintext: Uint8Array,
): Promise<SessionFrame> {
    const additionalData = canonicalAad(binding)
    const nonce = crypto.getRandomValues(new Uint8Array(12))
    const cipher = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: asBuffer(nonce), additionalData: asBuffer(additionalData) },
        key,
        asBuffer(plaintext),
    )
    return {
        v: 2,
        sessionId: binding.sessionId,
        sender: binding.sender,
        recipient: binding.recipient,
        sequence: binding.sequence,
        nonceB64: bytesToB64(nonce),
        ciphertextB64: bytesToB64(new Uint8Array(cipher)),
    }
}

function assertFrameShape(frame: SessionFrame): void {
    if (!frame || typeof frame !== "object" || frame.v !== 2) {
        throw new IntegrityError("malformed", "unsupported frame version")
    }
    const strings = [
        frame.sessionId,
        frame.sender,
        frame.recipient,
        frame.nonceB64,
        frame.ciphertextB64,
    ]
    for (const field of strings) {
        if (typeof field !== "string" || field.length === 0) {
            throw new IntegrityError("malformed", "frame is missing a string field")
        }
    }
    assertSequence(frame.sequence)
}

class ReplayWindow {
    private highest = 0
    private readonly seen = new Set<number>()

    constructor(
        readonly window: number = DEFAULT_REPLAY_WINDOW,
        readonly maxAhead: number = DEFAULT_MAX_AHEAD,
    ) {
        if (!Number.isInteger(window) || window < 1) {
            throw new IntegrityError(
                "malformed",
                "replay window must be a positive integer",
            )
        }
        if (!Number.isInteger(maxAhead) || maxAhead < 1) {
            throw new IntegrityError(
                "malformed",
                "forward window must be a positive integer",
            )
        }
    }

    get highestAccepted(): number {
        return this.highest
    }

    get size(): number {
        return this.seen.size
    }

    accept(sequence: number): void {
        assertSequence(sequence)
        if (sequence - this.highest > this.maxAhead) {
            throw new IntegrityError("window", "sequence is ahead of the replay window")
        }
        if (this.highest > 0 && sequence <= this.highest - this.window) {
            throw new IntegrityError("window", "sequence is behind the replay window")
        }
        if (this.seen.has(sequence)) {
            throw new IntegrityError("replay", "sequence was already accepted")
        }
        this.seen.add(sequence)
        if (sequence > this.highest) this.highest = sequence
        const oldestKept = this.highest - this.window
        for (const seq of this.seen) {
            if (seq <= oldestKept) this.seen.delete(seq)
        }
    }
}

async function openFrame(
    key: CryptoKey,
    local: LocalSession,
    frame: SessionFrame,
    replay: ReplayWindow,
): Promise<Uint8Array> {
    assertFrameShape(frame)
    if (frame.sessionId !== local.sessionId) {
        throw new IntegrityError("session", "frame session does not match the open session")
    }
    if (frame.recipient !== local.localId) {
        throw new IntegrityError(
            "recipient",
            "frame recipient does not match the local identity",
        )
    }
    if (frame.sender !== local.peerId) {
        throw new IntegrityError("sender", "frame sender does not match the session peer")
    }
    const nonce = b64ToBytes(frame.nonceB64)
    const ciphertext = b64ToBytes(frame.ciphertextB64)
    if (nonce.length !== 12) {
        throw new IntegrityError("malformed", "nonce must be 12 bytes")
    }
    if (ciphertext.length < 16) {
        throw new IntegrityError(
            "malformed",
            "ciphertext is shorter than the authentication tag",
        )
    }
    const additionalData = canonicalAad({
        sessionId: local.sessionId,
        sender: local.peerId,
        recipient: local.localId,
        sequence: frame.sequence,
    })
    let plain: ArrayBuffer
    try {
        plain = await crypto.subtle.decrypt(
            {
                name: "AES-GCM",
                iv: asBuffer(nonce),
                additionalData: asBuffer(additionalData),
            },
            key,
            asBuffer(ciphertext),
        )
    } catch {
        throw new IntegrityError("aad", "frame authentication failed")
    }
    replay.accept(frame.sequence)
    return new Uint8Array(plain)
}

type ScheduleFn = (fn: () => void, ms: number) => unknown
type ClearFn = (handle: unknown) => void

interface WaiterSlot {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer: unknown
}

class WaiterQueue {
    private readonly slots = new Map<string, WaiterSlot>()
    private closed = false

    constructor(
        readonly maxPending: number = DEFAULT_MAX_WAITERS,
        private readonly schedule: ScheduleFn = (fn, ms) => setTimeout(fn, ms),
        private readonly clearTimer: ClearFn = handle => {
            clearTimeout(handle as ReturnType<typeof setTimeout>)
        },
    ) {
        if (!Number.isInteger(maxPending) || maxPending < 1) {
            throw new IntegrityError("malformed", "waiter bound must be a positive integer")
        }
    }

    get size(): number {
        return this.slots.size
    }

    wait(id: string, timeoutMs: number): Promise<unknown> {
        if (this.closed) {
            throw new IntegrityError("closed", "waiter queue is closed")
        }
        if (typeof id !== "string" || id.length === 0) {
            throw new IntegrityError("malformed", "waiter id is required")
        }
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            throw new IntegrityError("malformed", "waiter timeout must be positive")
        }
        if (this.slots.has(id)) {
            throw new IntegrityError("duplicate", "a waiter with this id is already pending")
        }
        if (this.slots.size >= this.maxPending) {
            throw new IntegrityError("overflow", "waiter queue is full")
        }
        return new Promise((resolve, reject) => {
            const timer = this.schedule(() => {
                const slot = this.slots.get(id)
                if (!slot) return
                this.slots.delete(id)
                slot.reject(new IntegrityError("timeout", "waiter timed out"))
            }, timeoutMs)
            this.slots.set(id, { resolve, reject, timer })
        })
    }

    settle(id: string, value: unknown): boolean {
        const slot = this.slots.get(id)
        if (!slot) return false
        this.clearTimer(slot.timer)
        this.slots.delete(id)
        slot.resolve(value)
        return true
    }

    close(): void {
        if (this.closed) return
        this.closed = true
        for (const slot of this.slots.values()) {
            this.clearTimer(slot.timer)
            slot.reject(new IntegrityError("closed", "session closed"))
        }
        this.slots.clear()
    }
}

class ManualClock {
    private nextId = 1
    readonly pending = new Map<number, () => void>()

    readonly schedule: ScheduleFn = (fn, _ms) => {
        const id = this.nextId++
        this.pending.set(id, fn)
        return id
    }

    readonly clear: ClearFn = handle => {
        if (typeof handle === "number") this.pending.delete(handle)
    }

    fire(handle: number): void {
        const fn = this.pending.get(handle)
        if (!fn) return
        this.pending.delete(handle)
        fn()
    }
}

class MessagingSocket {
    readonly queue: WaiterQueue
    private readonly replay: ReplayWindow
    private closed = false
    epoch = 1

    constructor(
        private readonly key: CryptoKey,
        readonly local: LocalSession,
        queue?: WaiterQueue,
        replay?: ReplayWindow,
    ) {
        this.queue = queue ?? new WaiterQueue()
        this.replay = replay ?? new ReplayWindow()
    }

    async receive(frame: SessionFrame): Promise<Uint8Array> {
        if (this.closed) {
            throw new IntegrityError("closed", "socket is closed")
        }
        return openFrame(this.key, this.local, frame, this.replay)
    }

    close(): void {
        if (this.closed) return
        this.closed = true
        this.epoch += 1
        this.queue.close()
    }
}

function thrownCode(fn: () => void): string {
    try {
        fn()
    } catch (err) {
        expect(err).toBeInstanceOf(IntegrityError)
        return (err as IntegrityError).code
    }
    throw new Error("expected the call to throw")
}

async function expectRejectedCode(
    pending: Promise<unknown>,
    code: IntegrityCode,
): Promise<void> {
    try {
        await pending
    } catch (err) {
        expect(err).toBeInstanceOf(IntegrityError)
        expect((err as IntegrityError).code).toBe(code)
        return
    }
    throw new Error(`expected rejection ${code}`)
}

const ALICE: LocalSession = {
    sessionId: "sess-a",
    localId: "alice",
    peerId: "bob",
}

function peerBinding(sequence: number, overrides: Partial<FrameBinding> = {}): FrameBinding {
    return {
        sessionId: ALICE.sessionId,
        sender: ALICE.peerId,
        recipient: ALICE.localId,
        sequence,
        ...overrides,
    }
}

describe("RFC-006 session frame integrity", () => {
    let key: CryptoKey

    beforeAll(async () => {
        key = await importSessionKey(new Uint8Array(32).fill(7))
    })

    it("round-trips a frame bound to the open session", async () => {
        const replay = new ReplayWindow(4, 4)
        const frame = await sealFrame(key, peerBinding(1), utf8("ping"))
        const plain = await openFrame(key, ALICE, frame, replay)
        expect(new TextDecoder().decode(plain)).toBe("ping")
        expect(replay.highestAccepted).toBe(1)
    })

    it("rejects a frame transplanted into another session that shares the key", async () => {
        const frame = await sealFrame(key, peerBinding(1), utf8("ping"))
        const other: LocalSession = { ...ALICE, sessionId: "sess-b" }
        await expectRejectedCode(
            openFrame(key, other, frame, new ReplayWindow(4, 4)),
            "session",
        )
    })

    it("rejects a header rewritten so the session id matches the receiver", async () => {
        const frame = await sealFrame(key, peerBinding(1), utf8("ping"))
        const other: LocalSession = { ...ALICE, sessionId: "sess-b" }
        const rewritten: SessionFrame = { ...frame, sessionId: "sess-b" }
        await expectRejectedCode(
            openFrame(key, other, rewritten, new ReplayWindow(4, 4)),
            "aad",
        )
    })

    it("rejects a sender that is not the peer, and a sender relabeled as the peer", async () => {
        const sealed = await sealFrame(
            key,
            peerBinding(1, { sender: "mallory" }),
            utf8("ping"),
        )
        await expectRejectedCode(
            openFrame(key, ALICE, sealed, new ReplayWindow(4, 4)),
            "sender",
        )
        const relabeled: SessionFrame = { ...sealed, sender: ALICE.peerId }
        await expectRejectedCode(
            openFrame(key, ALICE, relabeled, new ReplayWindow(4, 4)),
            "aad",
        )
    })

    it("rejects a recipient that is not local, and a recipient relabeled as local", async () => {
        const sealed = await sealFrame(
            key,
            peerBinding(1, { recipient: "carol" }),
            utf8("ping"),
        )
        await expectRejectedCode(
            openFrame(key, ALICE, sealed, new ReplayWindow(4, 4)),
            "recipient",
        )
        const relabeled: SessionFrame = { ...sealed, recipient: ALICE.localId }
        await expectRejectedCode(
            openFrame(key, ALICE, relabeled, new ReplayWindow(4, 4)),
            "aad",
        )
    })

    it("rejects a rewritten sequence and a tampered ciphertext", async () => {
        const frame = await sealFrame(key, peerBinding(1), utf8("ping"))
        const bumped: SessionFrame = { ...frame, sequence: 2 }
        await expectRejectedCode(
            openFrame(key, ALICE, bumped, new ReplayWindow(4, 4)),
            "aad",
        )
        const raw = b64ToBytes(frame.ciphertextB64)
        raw[0] ^= 0xff
        const tampered: SessionFrame = { ...frame, ciphertextB64: bytesToB64(raw) }
        await expectRejectedCode(
            openFrame(key, ALICE, tampered, new ReplayWindow(4, 4)),
            "aad",
        )
    })

    it("rejects a frame decrypted with a different key", async () => {
        const frame = await sealFrame(key, peerBinding(1), utf8("ping"))
        const other = await importSessionKey(new Uint8Array(32).fill(1))
        await expectRejectedCode(
            openFrame(other, ALICE, frame, new ReplayWindow(4, 4)),
            "aad",
        )
    })

    it("keeps adjacent identity fields from sharing additional data", () => {
        const left = canonicalAad({
            sessionId: "ab",
            sender: "c",
            recipient: "d",
            sequence: 1,
        })
        const right = canonicalAad({
            sessionId: "a",
            sender: "bc",
            recipient: "d",
            sequence: 1,
        })
        expect(Buffer.compare(left, right)).not.toBe(0)
    })

    it("rejects a frame that is not version 2", async () => {
        await expectRejectedCode(
            openFrame(key, ALICE, null as unknown as SessionFrame, new ReplayWindow(4, 4)),
            "malformed",
        )
    })
})

describe("RFC-006 replay window", () => {
    let key: CryptoKey

    beforeAll(async () => {
        key = await importSessionKey(new Uint8Array(32).fill(9))
    })

    async function sealed(sequence: number): Promise<SessionFrame> {
        return sealFrame(key, peerBinding(sequence), utf8(`body-${sequence}`))
    }

    it("accepts a gap inside the window and then the missing sequence", async () => {
        const replay = new ReplayWindow(4, 4)
        const third = await openFrame(key, ALICE, await sealed(3), replay)
        const second = await openFrame(key, ALICE, await sealed(2), replay)
        expect(new TextDecoder().decode(third)).toBe("body-3")
        expect(new TextDecoder().decode(second)).toBe("body-2")
        expect(replay.highestAccepted).toBe(3)
    })

    it("rejects an exact replay and does not deliver the plaintext", async () => {
        const replay = new ReplayWindow(4, 4)
        const frame = await sealed(1)
        const delivered: string[] = []
        const deliver = async (value: SessionFrame): Promise<void> => {
            const plain = await openFrame(key, ALICE, value, replay)
            delivered.push(new TextDecoder().decode(plain))
        }
        await deliver(frame)
        await expectRejectedCode(deliver(frame), "replay")
        expect(delivered).toEqual(["body-1"])
        expect(replay.highestAccepted).toBe(1)
    })

    it("rejects a never-seen sequence that has fallen behind the window", async () => {
        const replay = new ReplayWindow(2, 8)
        await openFrame(key, ALICE, await sealed(6), replay)
        await expectRejectedCode(
            openFrame(key, ALICE, await sealed(1), replay),
            "window",
        )
        expect(replay.highestAccepted).toBe(6)
    })

    it("rejects a sequence ahead of the forward cap", async () => {
        const replay = new ReplayWindow(4, 4)
        await openFrame(key, ALICE, await sealed(1), replay)
        await expectRejectedCode(
            openFrame(key, ALICE, await sealed(6), replay),
            "window",
        )
        expect(replay.highestAccepted).toBe(1)
    })

    it("rejects a sequence that is not a positive safe integer", async () => {
        const frame = await sealed(1)
        const fraction: SessionFrame = { ...frame, sequence: 1.5 }
        const zero: SessionFrame = { ...frame, sequence: 0 }
        await expectRejectedCode(
            openFrame(key, ALICE, fraction, new ReplayWindow(4, 4)),
            "malformed",
        )
        await expectRejectedCode(
            openFrame(key, ALICE, zero, new ReplayWindow(4, 4)),
            "malformed",
        )
    })

    it("uses a window of 64 and a forward cap of 256", () => {
        const replay = new ReplayWindow()
        expect(replay.window).toBe(64)
        expect(replay.maxAhead).toBe(256)
        expect(new WaiterQueue().maxPending).toBe(32)
        replay.accept(1)
        expect(thrownCode(() => replay.accept(258))).toBe("window")
        replay.accept(257)
        expect(replay.highestAccepted).toBe(257)
        const aged = new ReplayWindow()
        aged.accept(100)
        expect(thrownCode(() => aged.accept(36))).toBe("window")
        aged.accept(37)
        expect(aged.highestAccepted).toBe(100)
    })

    it("forgets sequences that fall behind the window", () => {
        const replay = new ReplayWindow(4, 8)
        for (let sequence = 1; sequence <= 10; sequence++) replay.accept(sequence)
        expect(replay.highestAccepted).toBe(10)
        expect(replay.size).toBe(4)
        expect(thrownCode(() => replay.accept(6))).toBe("window")
        expect(thrownCode(() => replay.accept(10))).toBe("replay")
    })
})

describe("RFC-006 bounded waiter queue", () => {
    it("rejects overflow without dropping waiters that are already queued", async () => {
        const clock = new ManualClock()
        const queue = new WaiterQueue(2, clock.schedule, clock.clear)
        const first = queue.wait("a", 1000)
        const second = queue.wait("b", 1000)
        expect(thrownCode(() => queue.wait("c", 1000))).toBe("overflow")
        expect(queue.size).toBe(2)
        expect(clock.pending.size).toBe(2)
        const done = expect(first).resolves.toBe("one")
        expect(queue.settle("a", "one")).toBe(true)
        await done
        expect(queue.size).toBe(1)
        queue.close()
        await expect(second).rejects.toMatchObject({ code: "closed" })
        expect(queue.size).toBe(0)
        expect(clock.pending.size).toBe(0)
    })

    it("evicts a waiter when its timeout fires and ignores a late settle", async () => {
        const clock = new ManualClock()
        const queue = new WaiterQueue(2, clock.schedule, clock.clear)
        const pending = queue.wait("a", 1000)
        const handle = [...clock.pending.keys()][0]
        const timedOut = expect(pending).rejects.toMatchObject({ code: "timeout" })
        clock.fire(handle)
        await timedOut
        expect(queue.size).toBe(0)
        expect(clock.pending.size).toBe(0)
        expect(queue.settle("a", "late")).toBe(false)
    })

    it("close rejects every waiter, clears timers, and refuses a new wait", async () => {
        const clock = new ManualClock()
        const queue = new WaiterQueue(4, clock.schedule, clock.clear)
        const first = queue.wait("a", 5000)
        const second = queue.wait("b", 5000)
        const closedFirst = expect(first).rejects.toMatchObject({ code: "closed" })
        const closedSecond = expect(second).rejects.toMatchObject({ code: "closed" })
        queue.close()
        await closedFirst
        await closedSecond
        expect(queue.size).toBe(0)
        expect(clock.pending.size).toBe(0)
        expect(thrownCode(() => queue.wait("c", 1000))).toBe("closed")
        queue.close()
        expect(queue.size).toBe(0)
    })

    it("does not replace a waiter when the same id is registered again", async () => {
        const clock = new ManualClock()
        const queue = new WaiterQueue(2, clock.schedule, clock.clear)
        const first = queue.wait("a", 1000)
        expect(thrownCode(() => queue.wait("a", 1000))).toBe("duplicate")
        expect(queue.size).toBe(1)
        expect(clock.pending.size).toBe(1)
        const done = expect(first).resolves.toBe("kept")
        expect(queue.settle("a", "kept")).toBe(true)
        await done
        expect(clock.pending.size).toBe(0)
    })

    it("evicts a waiter through the default timer", async () => {
        const queue = new WaiterQueue(2)
        const pending = queue.wait("a", 20)
        await expect(pending).rejects.toMatchObject({ code: "timeout" })
        expect(queue.size).toBe(0)
    })

    it("socket close rejects waiters and does not accept a later frame", async () => {
        const clock = new ManualClock()
        const replay = new ReplayWindow(4, 4)
        const socketKey = await importSessionKey(new Uint8Array(32).fill(4))
        const socket = new MessagingSocket(
            socketKey,
            ALICE,
            new WaiterQueue(2, clock.schedule, clock.clear),
            replay,
        )
        const pending = socket.queue.wait("req-1", 5000)
        const frame = await sealFrame(socketKey, peerBinding(1), utf8("hello"))
        const closed = expect(pending).rejects.toMatchObject({ code: "closed" })
        socket.close()
        await closed
        expect(socket.queue.size).toBe(0)
        expect(clock.pending.size).toBe(0)
        expect(socket.epoch).toBe(2)
        socket.close()
        expect(socket.epoch).toBe(2)
        await expectRejectedCode(socket.receive(frame), "closed")
        expect(replay.highestAccepted).toBe(0)
        const twin = new MessagingSocket(
            socketKey,
            ALICE,
            new WaiterQueue(2, clock.schedule, clock.clear),
            replay,
        )
        const plain = await twin.receive(frame)
        expect(new TextDecoder().decode(plain)).toBe("hello")
        twin.close()
    })
})
