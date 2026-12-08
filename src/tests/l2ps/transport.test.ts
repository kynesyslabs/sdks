import {
    L2PSChannelTransport,
    type ChannelSessionLike,
    type IncomingMessagePayload,
    type L2PSMessagingPeerLike,
    type SerializedEncryptedMessage,
} from "@/l2ps/channel/transport"
import type { ChannelMessage, ChannelMessageType } from "@/l2ps/channel"

const CHANNEL = "ch-test-1"
const KEY = new Uint8Array(32).fill(7)

/**
 * Fake session: enforces the same monotonic rule as the real
 * ChannelSession (`sequence` must be strictly greater than the highest
 * seen) and records the order it accepted messages, but without real
 * signatures so the reorder logic can be tested in isolation.
 */
class FakeSession implements ChannelSessionLike {
    readonly channelId = CHANNEL
    highestSeen = 0
    applied: number[] = []
    private outSeq = 0

    /** Mirror the real ChannelSession so the transport can seed its counter
     * from a restored position. */
    get highestSequence(): number {
        return this.highestSeen
    }

    async sendOutgoing(opts: {
        type: ChannelMessageType
        body: unknown
    }): Promise<ChannelMessage> {
        const sequence = ++this.highestSeen
        this.outSeq = sequence
        return makeMsg(sequence, opts.type, opts.body)
    }

    async receiveIncoming(msg: ChannelMessage): Promise<void> {
        if (msg.sequence <= this.highestSeen) {
            throw new Error(
                `non-monotonic ${msg.sequence} <= ${this.highestSeen}`,
            )
        }
        this.highestSeen = msg.sequence
        this.applied.push(msg.sequence)
    }
}

/** Fake peer: lets the test capture sends and inject inbound frames. */
class FakePeer implements L2PSMessagingPeerLike {
    sent: { to: string; messageHash: string }[] = []
    private handler: ((p: IncomingMessagePayload) => void) | null = null

    async send(to: string, _e: SerializedEncryptedMessage, messageHash: string) {
        this.sent.push({ to, messageHash })
        return { messageHash, l2psStatus: "submitted" as const }
    }
    onMessage(handler: (p: IncomingMessagePayload) => void): void {
        this.handler = handler
    }
    inject(p: IncomingMessagePayload): void {
        if (!this.handler) throw new Error("no handler registered")
        this.handler(p)
    }
}

function makeMsg(
    sequence: number,
    type: ChannelMessageType = "offer",
    body: unknown = {},
): ChannelMessage {
    return {
        channelId: CHANNEL,
        sequence,
        sender: "demos:0x" + "a".repeat(64),
        sentAt: 1000 + sequence,
        type,
        body,
        signature: { sigVersion: "1", signature: "0xsig" + sequence },
    } as ChannelMessage
}

/**
 * AES-256-GCM encrypt to the SerializedEncryptedMessage wire shape using
 * the same scheme the adapter decrypts with, so an injected frame
 * round-trips. (The adapter's own encrypt() is private; this mirrors it.)
 */
async function encryptEnvelope(
    msg: ChannelMessage,
): Promise<SerializedEncryptedMessage> {
    const nonce = crypto.getRandomValues(new Uint8Array(12))
    const key = await crypto.subtle.importKey(
        "raw",
        KEY.buffer as ArrayBuffer,
        "AES-GCM",
        false,
        ["encrypt"],
    )
    const cipher = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: nonce },
        key,
        new TextEncoder().encode(JSON.stringify(msg)),
    )
    return {
        ciphertext: Buffer.from(new Uint8Array(cipher)).toString("base64"),
        nonce: Buffer.from(nonce).toString("base64"),
    }
}

async function inject(
    peer: FakePeer,
    msg: ChannelMessage,
    from = "0xpeer",
): Promise<void> {
    peer.inject({
        from,
        encrypted: await encryptEnvelope(msg),
        messageHash: msg.signature.signature,
    })
}

/**
 * Poll until `done()` holds, failing after `timeoutMs`. The adapter
 * decrypts inbound frames with Web Crypto, which finishes off the main
 * thread, so a fixed number of event-loop turns is not enough on a busy
 * machine.
 */
async function waitFor(
    done: () => boolean,
    what: string,
    timeoutMs = 5_000,
): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!done()) {
        if (Date.now() > deadline) {
            throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`)
        }
        await new Promise(r => setTimeout(r, 5))
    }
}

describe("L2PSChannelTransport — reorder buffer", () => {
    function setup() {
        const session = new FakeSession()
        const peer = new FakePeer()
        const applied: number[] = []
        const transport = new L2PSChannelTransport({
            session,
            peer,
            sharedKey: KEY,
            recipients: ["0xpeer"],
            onMessage: m => applied.push(m.sequence),
        })
        transport.start()
        return { session, peer, transport, applied }
    }

    it("applies in-order arrivals immediately", async () => {
        const { peer, transport, applied } = setup()
        await inject(peer, makeMsg(1))
        await waitFor(() => applied.length >= 1, "seq 1 to be applied")
        await inject(peer, makeMsg(2))
        await waitFor(() => applied.length >= 2, "seq 2 to be applied")
        expect(applied).toEqual([1, 2])
        expect(transport.bufferedCount).toBe(0)
    })

    it("buffers a gap and applies in order once it fills", async () => {
        const { peer, transport, applied } = setup()
        // seq 3 and 2 arrive before 1 (offline-queue replay / reorder)
        await inject(peer, makeMsg(3))
        await waitFor(() => transport.bufferedCount >= 1, "seq 3 to be buffered")
        expect(applied).toEqual([]) // held — gap at 1,2
        expect(transport.bufferedCount).toBe(1)

        await inject(peer, makeMsg(2))
        await waitFor(() => transport.bufferedCount >= 2, "seq 2 to be buffered")
        expect(applied).toEqual([]) // still held — gap at 1
        expect(transport.bufferedCount).toBe(2)

        await inject(peer, makeMsg(1))
        await waitFor(() => applied.length >= 3, "seqs 1-3 to be applied")
        // 1 fills the gap → 1,2,3 drain contiguously, in order
        expect(applied).toEqual([1, 2, 3])
        expect(transport.bufferedCount).toBe(0)
    })

    it("drops duplicates / already-applied sequences", async () => {
        const { peer, applied } = setup()
        await inject(peer, makeMsg(1))
        await waitFor(() => applied.length >= 1, "seq 1 to be applied")
        await inject(peer, makeMsg(1)) // replay
        // Frames are handled in arrival order, so once seq 2 is applied the
        // replay before it has been handled too.
        await inject(peer, makeMsg(2))
        await waitFor(() => applied.length >= 2, "seq 2 to be applied")
        expect(applied).toEqual([1, 2])
    })

    it("ignores envelopes for a different channel on the same subnet", async () => {
        const { peer, transport, applied } = setup()
        const other = makeMsg(1)
        ;(other as { channelId: string }).channelId = "ch-other"
        await inject(peer, other)
        // Frames are handled in arrival order, so once our seq 2 is buffered
        // or applied, the other channel's seq 1 has been handled too.
        await inject(peer, makeMsg(2))
        await waitFor(
            () => transport.bufferedCount + applied.length > 0,
            "seq 2 to be handled",
        )
        expect(applied).toEqual([]) // seq 1 from ch-other did not fill the gap
        expect(transport.bufferedCount).toBe(1)
    })

    it("interleaves our sends with peer replies on the shared counter", async () => {
        const { peer, transport, applied } = setup()
        // We send seq 1; peer replies seq 2; we send seq 3; peer seq 4.
        await transport.send({ type: "offer", body: {} }) // seq 1 (outgoing)
        await inject(peer, makeMsg(2, "counter"))
        await waitFor(() => applied.length >= 1, "seq 2 to be applied")
        await transport.send({ type: "counter", body: {} }) // seq 3 (outgoing)
        await inject(peer, makeMsg(4, "accept"))
        await waitFor(() => applied.length >= 2, "seq 4 to be applied")
        // Only inbound (2,4) go through onMessage; sends are returned directly.
        expect(applied).toEqual([2, 4])
        expect(peer.sent.length).toBe(2) // one delivery per send to the single recipient
    })

    it("does not commit appliedSeq when a recipient send fails", async () => {
        // A session whose sendOutgoing mints a sequence but, unlike the
        // monotonic FakeSession, does not raise highestSeen — so we can
        // observe purely the transport's appliedSeq behaviour on a send
        // that fails downstream at peer.send.
        const recvApplied: number[] = []
        const session: ChannelSessionLike = {
            channelId: CHANNEL,
            async sendOutgoing(opts) {
                return makeMsg(1, opts.type, opts.body)
            },
            async receiveIncoming(msg) {
                recvApplied.push(msg.sequence)
            },
        }
        const peer = new FakePeer()
        // Make the (only) send reject.
        peer.send = async () => {
            throw new Error("transport down")
        }
        const transport = new L2PSChannelTransport({
            session,
            peer,
            sharedKey: KEY,
            recipients: ["0xpeer"],
        })
        transport.start()

        // sendOutgoing mints seq 1; peer.send rejects → send() throws and
        // appliedSeq must stay 0 (never advanced past the failed send).
        await expect(
            transport.send({ type: "offer", body: {} }),
        ).rejects.toThrow(/transport down/)

        // appliedSeq still 0, so an inbound seq 1 is fresh and is applied —
        // proving the failed send did not consume the channel sequence.
        await inject(peer, makeMsg(1))
        await waitFor(() => recvApplied.length >= 1, "seq 1 to be received")
        expect(recvApplied).toEqual([1])
    })

    it("accepts a 32-byte key that is a subarray of a larger buffer", async () => {
        // A 32-byte key view backed by a 64-byte ArrayBuffer. `key.buffer`
        // would expose all 64 bytes and break Web Crypto's AES-256 import;
        // the adapter must slice the exact view bytes.
        const backing = new Uint8Array(64).fill(9)
        const keyView = backing.subarray(0, 32)
        const session = new FakeSession()
        const peer = new FakePeer()
        const transport = new L2PSChannelTransport({
            session,
            peer,
            sharedKey: keyView,
            recipients: ["0xpeer"],
        })
        transport.start()
        // If the key import used the 64-byte backing buffer, encrypt would
        // throw a DataError here.
        await expect(
            transport.send({ type: "offer", body: { ok: true } }),
        ).resolves.toBeDefined()
        expect(peer.sent.length).toBe(1)
    })

    it("resumes a restored session from its sequence (seeds appliedSeq)", async () => {
        // A session restored through sequence 2: it reports highestSequence 2.
        const session = new FakeSession()
        session.highestSeen = 2
        const peer = new FakePeer()
        const applied: number[] = []
        const transport = new L2PSChannelTransport({
            session,
            peer,
            sharedKey: KEY,
            recipients: ["0xpeer"],
            onMessage: m => applied.push(m.sequence),
        })
        transport.start()

        // The next contiguous inbound is seq 3 — it must apply immediately,
        // not wait forever for the already-applied seq 1.
        await inject(peer, makeMsg(3, "accept"))
        await waitFor(() => applied.length >= 1, "restored seq 3 to be applied")
        expect(applied).toEqual([3])
        expect(transport.bufferedCount).toBe(0)
    })

    it("honours an explicit resumeFrom when the session can't report its position", async () => {
        // A structural fake with no highestSequence: the caller supplies the
        // restored position directly.
        const recvApplied: number[] = []
        const session: ChannelSessionLike = {
            channelId: CHANNEL,
            async sendOutgoing(opts) {
                return makeMsg(1, opts.type, opts.body)
            },
            async receiveIncoming(msg) {
                recvApplied.push(msg.sequence)
            },
        }
        const peer = new FakePeer()
        const transport = new L2PSChannelTransport({
            session,
            peer,
            sharedKey: KEY,
            recipients: ["0xpeer"],
            resumeFrom: 5,
        })
        transport.start()
        // seq 5 and earlier are already applied → dropped; seq 6 applies.
        await inject(peer, makeMsg(5, "counter"))
        await inject(peer, makeMsg(6, "accept"))
        // Arrival order makes seq 6 a completion signal for both frames.
        await waitFor(() => recvApplied.includes(6), "resumed seq 6 to be applied")
        expect(recvApplied).toEqual([6])
    })

    it("drops inbound frames more than the reorder window ahead", async () => {
        const errors: Error[] = []
        const session = new FakeSession()
        const peer = new FakePeer()
        const transport = new L2PSChannelTransport({
            session,
            peer,
            sharedKey: KEY,
            recipients: ["0xpeer"],
            onError: e => errors.push(e),
        })
        transport.start()
        // appliedSeq is 0; a frame at seq 1000 is far beyond MAX_REORDER_AHEAD.
        await inject(peer, makeMsg(1000))
        await waitFor(() => errors.length >= 1, "seq 1000 to be rejected")
        expect(transport.bufferedCount).toBe(0) // not buffered
        expect(errors.some(e => /ahead of applied/.test(e.message))).toBe(true)
    })
})

/** Fake peer whose send fails for any recipient in `failTargets`. */
class FailablePeer implements L2PSMessagingPeerLike {
    sent: { to: string; messageHash: string }[] = []
    failTargets = new Set<string>()
    private handler: ((p: IncomingMessagePayload) => void) | null = null

    async send(to: string, _e: SerializedEncryptedMessage, messageHash: string) {
        if (this.failTargets.has(to)) {
            throw new Error(`peer send to ${to} failed`)
        }
        this.sent.push({ to, messageHash })
        return { messageHash, l2psStatus: "submitted" as const }
    }
    onMessage(handler: (p: IncomingMessagePayload) => void): void {
        this.handler = handler
    }
}

describe("L2PSChannelTransport — idempotent resend", () => {
    it("retries an explicit failed status while preserving queued confirmations", async () => {
        const send = jest.fn<Promise<unknown>, Parameters<L2PSMessagingPeerLike["send"]>>()
        send.mockResolvedValueOnce({ status: "queued", messageHash: "0xsig1" })
            .mockResolvedValueOnce({ l2psStatus: "failed", messageHash: "0xsig1" })
            .mockResolvedValueOnce({ l2psStatus: "submitted", messageHash: "0xsig1" })
        const transport = new L2PSChannelTransport({
            session: new FakeSession(),
            peer: { send, onMessage: () => {} },
            sharedKey: KEY,
            recipients: ["0xA", "0xB"],
        })
        await expect(transport.send({ type: "offer", body: {} })).rejects.toThrow(/failed/)
        expect(transport.hasPendingSend).toBe(true)
        expect((await transport.resendPending())?.sequence).toBe(1)
        expect(send.mock.calls.map(([to]) => to)).toEqual(["0xA", "0xB", "0xB"])
        expect(send.mock.calls[2]).toEqual(send.mock.calls[1])
        expect(transport.hasPendingSend).toBe(false)
    })

    it("retains a failed send and resends the exact same envelope", async () => {
        const session = new FakeSession()
        const peer = new FailablePeer()
        const attempts = jest.spyOn(peer, "send")
        peer.failTargets.add("0xpeer")
        const transport = new L2PSChannelTransport({
            session,
            peer,
            sharedKey: KEY,
            recipients: ["0xpeer"],
        })
        transport.start()

        await expect(
            transport.send({ type: "offer", body: {} }),
        ).rejects.toThrow(/failed/)
        expect(transport.hasPendingSend).toBe(true)
        expect(peer.sent.length).toBe(0)

        const originalBytes = { ...attempts.mock.calls[0][1] }
        peer.failTargets.clear()
        const msg = await transport.resendPending()
        expect(attempts).toHaveBeenCalledTimes(2)
        expect(attempts.mock.calls[1][1]).toEqual(originalBytes)
        expect(msg?.sequence).toBe(1)
        expect(transport.hasPendingSend).toBe(false)
        // Same sequence and messageHash as the original mint — no new envelope.
        expect(peer.sent).toEqual([{ to: "0xpeer", messageHash: "0xsig1" }])
    })

    it("preserves a failed envelope across overlapping sends and retries", async () => {
        const peer = new FailablePeer()
        const session = new FakeSession()
        const transport = new L2PSChannelTransport({
            session,
            peer,
            sharedKey: KEY,
            recipients: ["0xpeer"],
        })
        peer.failTargets.add("0xpeer")
        const first = expect(
            transport.send({ type: "offer", body: {} }),
        ).rejects.toThrow(/failed/)
        await expect(
            transport.send({ type: "counter", body: {} }),
        ).rejects.toThrow(/in progress/)
        await first
        expect(session.highestSeen).toBe(1)

        peer.failTargets.clear()
        const retry = transport.resendPending()
        await expect(transport.resendPending()).rejects.toThrow(/in progress/)
        expect((await retry)?.sequence).toBe(1)
        expect(peer.sent).toHaveLength(1)
        expect(transport.hasPendingSend).toBe(false)
    })

    it("refuses a new send while one is pending, then keeps the sequence gapless", async () => {
        const session = new FakeSession()
        const peer = new FailablePeer()
        peer.failTargets.add("0xpeer")
        const transport = new L2PSChannelTransport({
            session,
            peer,
            sharedKey: KEY,
            recipients: ["0xpeer"],
        })
        transport.start()

        await expect(
            transport.send({ type: "offer", body: {} }),
        ).rejects.toThrow(/failed/)
        // A second send must not mint seq 2 while seq 1 is undelivered.
        await expect(
            transport.send({ type: "counter", body: {} }),
        ).rejects.toThrow(/awaiting delivery/)

        peer.failTargets.clear()
        await transport.resendPending() // seq 1 lands
        const next = await transport.send({ type: "counter", body: {} })
        // Next message is seq 2 — the failed send did not burn the number.
        expect(next.sequence).toBe(2)
        expect(peer.sent.map(s => s.messageHash)).toEqual(["0xsig1", "0xsig2"])
    })

    it("on partial delivery only resends to the recipients still missing it", async () => {
        const session = new FakeSession()
        const peer = new FailablePeer()
        peer.failTargets.add("0xB")
        const transport = new L2PSChannelTransport({
            session,
            peer,
            sharedKey: KEY,
            recipients: ["0xA", "0xB"],
        })
        transport.start()

        await expect(
            transport.send({ type: "offer", body: {} }),
        ).rejects.toThrow(/failed/)
        // A received it; B did not.
        expect(peer.sent.map(s => s.to)).toEqual(["0xA"])
        expect(transport.hasPendingSend).toBe(true)

        peer.failTargets.clear()
        await transport.resendPending()
        // Only B is retried; A is not sent to twice.
        expect(peer.sent.map(s => s.to)).toEqual(["0xA", "0xB"])
        expect(transport.hasPendingSend).toBe(false)
    })

    it("resendPending with nothing pending is a no-op", async () => {
        const session = new FakeSession()
        const peer = new FailablePeer()
        const transport = new L2PSChannelTransport({
            session,
            peer,
            sharedKey: KEY,
            recipients: ["0xpeer"],
        })
        transport.start()
        await expect(transport.resendPending()).resolves.toBeNull()
    })
})
