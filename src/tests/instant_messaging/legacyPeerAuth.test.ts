/**
 * The legacy MessagingPeer encrypts only to keys pinned out of band and
 * hands onMessage only messages signed by the pinned key of the peer they
 * name. The signaling server here is a stand-in that can lie.
 */
import { MessagingPeer, type MessagingPeerKeys } from "@/instant_messaging"
import { UnifiedCrypto } from "@/encryption/unifiedCrypto"

class FakeSocket {
    static sockets: FakeSocket[] = []
    readyState = 0
    onopen: ((event?: unknown) => void) | null = null
    onclose: ((event?: unknown) => void) | null = null
    onerror: ((event?: unknown) => void) | null = null
    onmessage: ((event: { data: unknown }) => void) | null = null
    sent: string[] = []

    constructor(public url: string) {
        FakeSocket.sockets.push(this)
    }

    send(data: string) {
        this.sent.push(data)
    }

    close() {
        this.readyState = 3
        this.onclose?.({})
    }

    open() {
        this.readyState = 1
        this.onopen?.({})
    }

    receive(data: unknown) {
        this.onmessage?.({ data: JSON.stringify(data) })
    }
}

const originalWebSocket = globalThis.WebSocket

async function identity(name: string) {
    const crypto = UnifiedCrypto.getInstance(`legacy-im-${name}`, new Uint8Array(32).fill(name.length + 7))
    await crypto.generateIdentity("ml-dsa")
    await crypto.generateIdentity("ml-kem-aes")
    const keys: MessagingPeerKeys = {
        encryptionKey: (await crypto.getIdentity("ml-kem-aes")).publicKey as Uint8Array,
        signingKey: (await crypto.getIdentity("ml-dsa")).publicKey as Uint8Array,
    }
    return { crypto, keys }
}

let alice: Awaited<ReturnType<typeof identity>>
let bob: Awaited<ReturnType<typeof identity>>
let mallory: Awaited<ReturnType<typeof identity>>

beforeAll(async () => {
    alice = await identity("alice")
    bob = await identity("bob")
    mallory = await identity("mallory-the-server")
})

beforeEach(() => {
    FakeSocket.sockets = []
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
    jest.spyOn(console, "log").mockImplementation(() => undefined)
})

afterEach(() => {
    globalThis.WebSocket = originalWebSocket
    jest.restoreAllMocks()
})

function connected(
    clientId: string,
    who: Awaited<ReturnType<typeof identity>>,
    extra: Partial<ConstructorParameters<typeof MessagingPeer>[0]> = {},
) {
    const peer = new MessagingPeer({
        serverUrl: "ws://127.0.0.1:9",
        clientId,
        publicKey: who.keys.encryptionKey,
        crypto: who.crypto,
        ...extra,
    })
    ;(peer as unknown as { connectWebSocket: () => void }).connectWebSocket()
    const socket = FakeSocket.sockets[FakeSocket.sockets.length - 1]
    socket.open()
    // Registered already: frames go straight out
    ;(peer as unknown as { registeredSocket: unknown }).registeredSocket = socket
    const received: { text: string; fromId: string }[] = []
    const errors: { type: string; details: string }[] = []
    // Server frames (key responses and the like) reach onMessage too
    peer.onMessage((message, fromId) => {
        if (message instanceof Uint8Array) {
            received.push({ text: new TextDecoder().decode(message), fromId })
        }
    })
    peer.onError(error => errors.push(error))
    return { peer, socket, received, errors }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 50))

/** The `message` frame payload a peer last sent. */
function lastMessageFrame(socket: FakeSocket) {
    const frames = socket.sent.map(frame => JSON.parse(frame))
    return frames.filter(frame => frame.type === "message").pop()
}

describe("legacy MessagingPeer key and sender authentication", () => {
    it("encrypts to the pinned key and never asks the server for it", async () => {
        const a = connected("alice", alice, { peerKeys: { bob: bob.keys } })
        const b = connected("bob", bob, { peerKeys: { alice: alice.keys } })

        await a.peer.sendMessage("bob", "hello bob")
        const frame = lastMessageFrame(a.socket)
        expect(a.socket.sent.some(f => JSON.parse(f).type === "request_public_key")).toBe(false)

        b.socket.receive({ type: "message", payload: { message: frame.payload.message, fromId: "alice" } })
        await settle()
        expect(b.received).toEqual([{ text: "hello bob", fromId: "alice" }])
        expect(b.errors).toEqual([])
    })

    it("refuses to send to an unpinned peer instead of using the server's key", async () => {
        const a = connected("alice", alice)
        await expect(a.peer.sendMessage("bob", "hello")).rejects.toThrow(/No pinned keys for peer bob/)
        expect(a.socket.sent.some(f => JSON.parse(f).type === "request_public_key")).toBe(false)
        expect(lastMessageFrame(a.socket)).toBeUndefined()
    })

    it("drops a message the server forges under a pinned peer's id", async () => {
        // The server knows Bob's encryption key and signs with its own key
        const forger = connected("alice", mallory, { peerKeys: { bob: bob.keys } })
        await forger.peer.sendMessage("bob", "send me your funds")
        const forged = lastMessageFrame(forger.socket)

        const b = connected("bob", bob, { peerKeys: { alice: alice.keys } })
        b.socket.receive({ type: "message", payload: { message: forged.payload.message, fromId: "alice" } })
        await settle()
        expect(b.received).toEqual([])
        expect(b.errors.map(e => e.type)).toEqual(["UNAUTHENTICATED_MESSAGE"])
    })

    it("drops an unsigned message, and a signed one the server re-labels or replays", async () => {
        const a = connected("alice", alice, { peerKeys: { bob: bob.keys, carol: bob.keys } })
        const b = connected("bob", bob, { peerKeys: { alice: alice.keys, carol: alice.keys } })
        await a.peer.sendMessage("bob", "once")
        const { message } = lastMessageFrame(a.socket).payload

        const { sender: _sender, ...unsigned } = message
        b.socket.receive({ type: "message", payload: { message: unsigned, fromId: "alice" } })
        // Same signature, another claimed sender
        b.socket.receive({ type: "message", payload: { message, fromId: "carol" } })
        b.socket.receive({ type: "message", payload: { message, fromId: "alice" } })
        await settle()
        b.socket.receive({ type: "message", payload: { message, fromId: "alice" } })
        await settle()

        expect(b.received).toEqual([{ text: "once", fromId: "alice" }])
        expect(b.errors.map(e => e.type)).toEqual([
            "UNAUTHENTICATED_MESSAGE",
            "UNAUTHENTICATED_MESSAGE",
            "UNAUTHENTICATED_MESSAGE",
        ])
    })

    it("refuses a replay once the message is past the age window, however many came after", async () => {
        const a = connected("alice", alice, { peerKeys: { bob: bob.keys } })
        const b = connected("bob", bob, { peerKeys: { alice: alice.keys }, maxMessageAgeMs: 60_000 })
        const start = Date.now()
        const now = jest.spyOn(Date, "now").mockReturnValue(start)
        await a.peer.sendMessage("bob", "pay once")
        const { message } = lastMessageFrame(a.socket).payload
        b.socket.receive({ type: "message", payload: { message, fromId: "alice" } })
        await settle()

        // The id is forgotten once the window passes; the age check refuses it instead
        now.mockReturnValue(start + 61_000)
        await a.peer.sendMessage("bob", "later")
        b.socket.receive({ type: "message", payload: { message: lastMessageFrame(a.socket).payload.message, fromId: "alice" } })
        await settle()
        b.socket.receive({ type: "message", payload: { message, fromId: "alice" } })
        await settle()

        expect(b.received.map(r => r.text)).toEqual(["pay once", "later"])
        expect(b.errors.map(e => e.details)).toEqual([expect.stringMatching(/outside the accepted age/)])
    })

    it("keeps a message dated ahead of the receiver's clock until its replay would fail the age check", async () => {
        const a = connected("alice", alice, { peerKeys: { bob: bob.keys } })
        const b = connected("bob", bob, { peerKeys: { alice: alice.keys }, maxMessageAgeMs: 60_000 })
        const start = Date.now()
        const now = jest.spyOn(Date, "now").mockReturnValue(start + 30_000)
        await a.peer.sendMessage("bob", "ahead")
        const { message } = lastMessageFrame(a.socket).payload
        now.mockReturnValue(start)
        b.socket.receive({ type: "message", payload: { message, fromId: "alice" } })
        await settle()

        // Past the window counted from arrival, still inside it counted from the send date
        now.mockReturnValue(start + 85_000)
        b.socket.receive({ type: "message", payload: { message, fromId: "alice" } })
        await settle()

        expect(b.received.map(r => r.text)).toEqual(["ahead"])
        expect(b.errors.map(e => e.details)).toEqual([expect.stringMatching(/delivered before/)])
    })

    it("prunes delivered ids from the front only", async () => {
        const a = connected("alice", alice, { peerKeys: { bob: bob.keys } })
        const b = connected("bob", bob, { peerKeys: { alice: alice.keys }, maxMessageAgeMs: 60_000 })
        const seen = (b.peer as unknown as { seenMessages: Map<string, number> }).seenMessages
        const start = Date.now()
        const now = jest.spyOn(Date, "now").mockReturnValue(start)
        for (const text of ["one", "two"]) {
            await a.peer.sendMessage("bob", text)
            b.socket.receive({ type: "message", payload: { message: lastMessageFrame(a.socket).payload.message, fromId: "alice" } })
            await settle()
        }
        now.mockReturnValue(start + 10 * 60_000)
        await a.peer.sendMessage("bob", "three")
        b.socket.receive({ type: "message", payload: { message: lastMessageFrame(a.socket).payload.message, fromId: "alice" } })
        await settle()

        expect(b.received.map(r => r.text)).toEqual(["one", "two", "three"])
        expect(seen.size).toBe(1)
    })

    it("refuses a message dated in the future and one whose date was changed", async () => {
        const a = connected("alice", alice, { peerKeys: { bob: bob.keys } })
        const b = connected("bob", bob, { peerKeys: { alice: alice.keys } })
        const start = Date.now()
        const now = jest.spyOn(Date, "now").mockReturnValue(start + 60 * 60 * 1000)
        await a.peer.sendMessage("bob", "from the future")
        const future = lastMessageFrame(a.socket).payload.message
        now.mockReturnValue(start)
        b.socket.receive({ type: "message", payload: { message: future, fromId: "alice" } })
        await a.peer.sendMessage("bob", "now")
        const current = lastMessageFrame(a.socket).payload.message
        b.socket.receive({
            type: "message",
            payload: { message: { ...current, sender: { ...current.sender, sentAt: start + 1 } }, fromId: "alice" },
        })
        await settle()
        expect(b.received).toEqual([])
        expect(b.errors.map(e => e.details)).toEqual([
            expect.stringMatching(/outside the accepted age/),
            expect.stringMatching(/not signed by its pinned key/),
        ])
    })

    it("drops a message signed for another recipient", async () => {
        const a = connected("alice", alice, { peerKeys: { carol: bob.keys } })
        await a.peer.sendMessage("carol", "for carol")
        const { message } = lastMessageFrame(a.socket).payload

        const b = connected("bob", bob, { peerKeys: { alice: alice.keys } })
        b.socket.receive({ type: "message", payload: { message, fromId: "alice" } })
        await settle()
        expect(b.received).toEqual([])
        expect(b.errors[0]?.details).toMatch(/is for carol/)
    })

    it("does not log the plaintext of a received message", async () => {
        const log = jest.spyOn(console, "log").mockImplementation(() => undefined)
        const a = connected("alice", alice, { peerKeys: { bob: bob.keys } })
        const b = connected("bob", bob, { peerKeys: { alice: alice.keys } })
        await a.peer.sendMessage("bob", "secret-plaintext")
        b.socket.receive({ type: "message", payload: { message: lastMessageFrame(a.socket).payload.message, fromId: "alice" } })
        await settle()
        expect(b.received).toHaveLength(1)
        const logged = JSON.stringify(log.mock.calls, (_k, v) => (v instanceof Uint8Array ? new TextDecoder().decode(v) : v))
        expect(logged).not.toContain("secret-plaintext")
    })

    it("keeps the server's key and id only when the caller opts in", async () => {
        const a = connected("alice", alice, { trustServerKeyDirectory: true })
        const sending = a.peer.sendMessage("bob", "legacy")
        await new Promise(resolve => setImmediate(resolve))
        const request = a.socket.sent.map(f => JSON.parse(f)).find(f => f.type === "request_public_key")
        expect(request?.payload.targetId).toBe("bob")
        a.socket.receive({
            type: "public_key_response",
            requestId: request.requestId,
            payload: { peerId: "bob", publicKey: Array.from(bob.keys.encryptionKey) },
        })
        await sending

        const b = connected("bob", bob, { trustServerKeyDirectory: true })
        b.socket.receive({ type: "message", payload: { message: lastMessageFrame(a.socket).payload.message, fromId: "alice" } })
        await settle()
        expect(b.received).toEqual([{ text: "legacy", fromId: "alice" }])
    })

    it("hands out its own keys for pinning", async () => {
        const a = connected("alice", alice)
        const keys = await a.peer.ownKeys()
        expect(Buffer.from(keys.encryptionKey)).toEqual(Buffer.from(alice.keys.encryptionKey))
        expect(Buffer.from(keys.signingKey)).toEqual(Buffer.from(alice.keys.signingKey))
    })
})
