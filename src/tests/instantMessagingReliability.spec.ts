import {
    MessagingPeer,
    L2PSMessagingPeer,
    L2PSMessagingError,
    type Message,
} from "@/instant_messaging"
import { UnifiedCrypto, unifiedCrypto } from "@/encryption/unifiedCrypto"
import { signedHello } from "./instant_messaging/signedHello"

/** A minimal crypto provider matching the subset MessagingPeer uses. */
function fakeCrypto() {
    return {
        sign: jest.fn(async () => ({
            algorithm: "ml-dsa" as const,
            signature: new Uint8Array([1]),
            message: new Uint8Array([2]),
            publicKey: new Uint8Array([3]),
        })),
        encrypt: jest.fn(async () => ({
            algorithm: "ml-kem-aes" as const,
            cipherText: new Uint8Array([4]),
            encryptedData: new Uint8Array([5]),
        })),
        decrypt: jest.fn(async () => new Uint8Array([9])),
    }
}

class FakeSocket {
    static sockets: FakeSocket[] = []

    url: string
    readyState = 0
    onopen: ((event?: unknown) => void) | null = null
    onclose: ((event?: unknown) => void) | null = null
    onerror: ((event?: unknown) => void) | null = null
    onmessage: ((event: { data: unknown }) => void) | null = null
    sent: string[] = []

    constructor(url: string) {
        this.url = url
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
        const payload = typeof data === "string" ? data : JSON.stringify(data)
        this.onmessage?.({ data: payload })
    }
}

const originalWebSocket = globalThis.WebSocket

function useFakeSockets() {
    FakeSocket.sockets = []
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
}

function restoreSockets() {
    globalThis.WebSocket = originalWebSocket
}

describe("MessagingPeer reliability", () => {
    beforeEach(() => {
        useFakeSockets()
        jest.spyOn(console, "log").mockImplementation(() => undefined)
        jest.spyOn(console, "info").mockImplementation(() => undefined)
        jest.spyOn(console, "error").mockImplementation(() => undefined)
    })

    afterEach(() => {
        restoreSockets()
        jest.restoreAllMocks()
        jest.useRealTimers()
    })

    function peer(trustServerKeyDirectory = false) {
        return new MessagingPeer({
            serverUrl: "ws://127.0.0.1:9",
            clientId: "alice",
            publicKey: new Uint8Array([1, 2, 3]),
            trustServerKeyDirectory,
        })
    }

    test("a replaced socket close does not clear the live connection or reconnect", () => {
        jest.useFakeTimers()
        const client = peer()
        const states: string[] = []
        client.onConnectionStateChange(state => states.push(state))

        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const first = FakeSocket.sockets[0]
        first.open()
        const staleClose = first.onclose
        ;(client as unknown as { connectedPeers: Set<string> }).connectedPeers.add(
            "bob",
        )

        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const second = FakeSocket.sockets[1]
        second.open()
        ;(client as unknown as { connectedPeers: Set<string> }).connectedPeers.add(
            "carol",
        )

        staleClose?.call(first, {})
        jest.advanceTimersByTime(30_000)

        expect(client.ws).toBe(second)
        expect(client.isConnected).toBe(true)
        expect(
            Array.from(
                (client as unknown as { connectedPeers: Set<string> }).connectedPeers,
            ),
        ).toEqual(["carol"])
        expect(FakeSocket.sockets).toHaveLength(2)
        expect(states.at(-1)).toBe("connected")
    })

    test("the active socket close still marks the peer disconnected", () => {
        jest.useFakeTimers()
        const client = peer()
        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const socket = FakeSocket.sockets[0]
        socket.open()
        ;(client as unknown as { connectedPeers: Set<string> }).connectedPeers.add(
            "bob",
        )

        socket.onclose?.call(socket, {})
        jest.advanceTimersByTime(30_000)

        expect(client.isConnected).toBe(false)
        expect(
            (client as unknown as { connectedPeers: Set<string> }).connectedPeers.size,
        ).toBe(0)
    })

    test("an interleaved frame does not drop the response waiter", async () => {
        const client = peer()
        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const socket = FakeSocket.sockets[0]
        socket.open()

        const pending = client.awaitResponse<{ peerId: string; publicKey: number[] }>(
            "public_key_response",
            (message: Message) => message.payload.peerId === "bob",
            1000,
        )

        socket.receive({ type: "discover", payload: { peers: ["alice"] } })
        socket.receive({
            type: "public_key_response",
            payload: { peerId: "carol", publicKey: [1] },
        })
        socket.receive("not json")
        socket.receive({
            type: "public_key_response",
            payload: { peerId: "bob", publicKey: [9, 8] },
        })

        await expect(pending).resolves.toEqual({ peerId: "bob", publicKey: [9, 8] })
        expect(client.isConnected).toBe(true)
    })

    test("invalid JSON and decrypt failures are reported instead of thrown", async () => {
        const client = peer(true)
        const errors: { type: string; details: string }[] = []
        client.onError(error => errors.push(error))
        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const socket = FakeSocket.sockets[0]
        socket.open()

        expect(() => socket.receive("{")).not.toThrow()
        expect(() => socket.receive({ type: "message", payload: {} })).not.toThrow()

        jest.spyOn(UnifiedCrypto.prototype, "decrypt").mockRejectedValueOnce(
            new Error("bad key"),
        )
        socket.receive({
            type: "message",
            payload: {
                fromId: "bob",
                message: {
                    algorithm: "ml-kem-aes",
                    serializedCipherText: btoa("ct"),
                    serializedEncryptedData: btoa("ed"),
                },
            },
        })
        await new Promise(resolve => setImmediate(resolve))

        expect(errors.map(error => error.type)).toEqual([
            "PARSE_ERROR",
            "DECRYPT_ERROR",
            "DECRYPT_ERROR",
        ])
        expect(errors[2].details).toBe("bad key")
        expect(client.isConnected).toBe(true)
    })

    test("error frames are routed to onError, not onMessage (#326)", () => {
        const client = peer()
        const messages: { message: unknown; fromId: string }[] = []
        const errors: { type: string; details: string }[] = []
        client.onMessage((message, fromId) => messages.push({ message, fromId }))
        client.onError(error => errors.push(error))
        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const socket = FakeSocket.sockets[0]
        socket.open()

        socket.receive({
            type: "error",
            payload: { errorType: "L2PS_DISABLED", details: "subnet disabled" },
        })

        // The bug: error frames fell through to default and reached user
        // onMessage handlers with an empty fromId. They must now surface only
        // on the error channel.
        expect(messages).toEqual([])
        expect(errors).toEqual([
            { type: "L2PS_DISABLED", details: "subnet disabled" },
        ])
    })

    test("an unexpected close arms reconnection and re-registers on reopen (#327)", async () => {
        jest.useFakeTimers()
        const crypto = fakeCrypto()
        const client = new MessagingPeer({
            serverUrl: "ws://127.0.0.1:9",
            clientId: "alice",
            publicKey: new Uint8Array([1, 2, 3]),
            crypto,
        })
        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const first = FakeSocket.sockets[0]
        first.open()
        // The first open is the initial connection; connect() drives that
        // registration, so onopen must not re-register here.
        expect(crypto.sign).not.toHaveBeenCalled()

        // An unintended drop (this.ws still points at the socket).
        first.onclose?.call(first, {})
        expect(
            (client as unknown as { isReconnecting: boolean }).isReconnecting,
        ).toBe(true)

        // attemptReconnect schedules a new socket after the backoff delay.
        jest.advanceTimersByTime(1_000)
        expect(FakeSocket.sockets).toHaveLength(2)

        const second = FakeSocket.sockets[1]
        second.open()
        await Promise.resolve()
        // A reopen after a drop re-registers (with the ml-dsa proof).
        expect(crypto.sign).toHaveBeenCalledWith("ml-dsa", expect.anything())
    })

    function peerWith(crypto: ReturnType<typeof fakeCrypto>) {
        return new MessagingPeer({
            serverUrl: "ws://127.0.0.1:9",
            clientId: "alice",
            publicKey: new Uint8Array([1, 2, 3]),
            crypto,
        })
    }

    const frames = (socket: FakeSocket, type: string) =>
        socket.sent.map(raw => JSON.parse(raw)).filter(frame => frame.type === type)
    const settle = () => new Promise(resolve => setImmediate(resolve))

    test("a refused request fails with the node's reason instead of timing out", async () => {
        const client = peerWith(fakeCrypto())
        const messages: unknown[] = []
        const errors: { type: string; details: string }[] = []
        client.onMessage(message => messages.push(message))
        client.onError(error => errors.push(error))
        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const socket = FakeSocket.sockets[0]
        socket.open()

        const asking = client.requestPublicKey("bob")
        socket.receive({
            type: "error",
            payload: { errorType: "PEER_NOT_FOUND", details: "bob is not connected" },
        })

        await expect(asking).rejects.toThrow("bob is not connected")
        expect(messages).toEqual([])
        expect(errors).toEqual([
            { type: "PEER_NOT_FOUND", details: "bob is not connected" },
        ])
    })

    test("register() reports a refusal on onError and returns nothing to reject", async () => {
        const client = peerWith(fakeCrypto())
        const errors: { type: string; details: string }[] = []
        client.onError(error => errors.push(error))
        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const socket = FakeSocket.sockets[0]
        socket.open()

        expect(client.register()).toBeUndefined()
        await settle()
        socket.receive({
            type: "error",
            payload: { errorType: "CLIENT_ID_TAKEN", details: "alice is taken" },
        })
        await settle()

        expect(errors).toContainEqual({
            type: "REGISTRATION_ERROR",
            details: "alice is taken",
        })
    })

    test("registers once per socket, however often it is asked", async () => {
        const client = peerWith(fakeCrypto())
        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const socket = FakeSocket.sockets[0]
        socket.open()

        const first = client.registerAndWait()
        const second = client.registerAndWait()
        await settle()
        expect(frames(socket, "register")).toHaveLength(1)
        socket.receive({ type: "register", payload: { ok: true } })
        await Promise.all([first, second])

        await client.registerAndWait()
        client.register()
        await settle()
        expect(frames(socket, "register")).toHaveLength(1)
    })

    test("connect() registers once when its first socket closes before opening", async () => {
        jest.useFakeTimers()
        const client = peerWith(fakeCrypto())
        const connecting = client.connect()
        FakeSocket.sockets[0].close()
        await jest.advanceTimersByTimeAsync(1_000)
        const second = FakeSocket.sockets[1]
        second.open()
        // onopen (a reconnect) and connect()'s poll both ask to register.
        await jest.advanceTimersByTimeAsync(200)
        expect(frames(second, "register")).toHaveLength(1)

        second.receive({ type: "register", payload: { ok: true } })
        await expect(connecting).resolves.toBeUndefined()
    })

    test("frames queued during a drop go out only after the peer registers again", async () => {
        jest.useFakeTimers()
        const client = peerWith(fakeCrypto())
        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const first = FakeSocket.sockets[0]
        first.open()
        first.onclose?.call(first, {})

        client.respondToServer("q1", "yes")
        await jest.advanceTimersByTimeAsync(1_000)
        const second = FakeSocket.sockets[1]
        second.open()
        await jest.advanceTimersByTimeAsync(0)
        expect(second.sent.map(raw => JSON.parse(raw).type)).toEqual(["register"])

        second.receive({ type: "register", payload: { ok: true } })
        await jest.advanceTimersByTimeAsync(0)
        expect(second.sent.map(raw => JSON.parse(raw).type)).toEqual([
            "register",
            "peer_response",
        ])
    })

    test("an error naming one request leaves the other requests waiting", async () => {
        const client = peerWith(fakeCrypto())
        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const socket = FakeSocket.sockets[0]
        socket.open()

        const bob = client.requestPublicKey("bob")
        const carol = client.requestPublicKey("carol")
        const [bobFrame, carolFrame] = frames(socket, "request_public_key")
        expect(bobFrame.requestId).not.toBe(carolFrame.requestId)

        socket.receive({
            type: "error",
            requestId: bobFrame.requestId,
            payload: { errorType: "PEER_NOT_FOUND", details: "bob is not connected" },
        })
        await expect(bob).rejects.toThrow("bob is not connected")

        socket.receive({
            type: "public_key_response",
            payload: { peerId: "carol", publicKey: [5, 6] },
        })
        await expect(carol).resolves.toEqual(new Uint8Array([5, 6]))
    })

    test("an error with no request id ends a wait only when one request is waiting", async () => {
        const client = peerWith(fakeCrypto())
        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const socket = FakeSocket.sockets[0]
        socket.open()
        const legacyError = {
            type: "error",
            payload: { errorType: "PEER_NOT_FOUND", details: "not connected" },
        }

        // Two waiting: an older node's error cannot be placed, so neither ends.
        const bob = client.requestPublicKey("bob")
        const carol = client.requestPublicKey("carol")
        socket.receive(legacyError)
        socket.receive({ type: "public_key_response", payload: { peerId: "bob", publicKey: [1] } })
        socket.receive({ type: "public_key_response", payload: { peerId: "carol", publicKey: [2] } })
        await expect(bob).resolves.toEqual(new Uint8Array([1]))
        await expect(carol).resolves.toEqual(new Uint8Array([2]))

        // One waiting: the error is its answer.
        const dave = client.requestPublicKey("dave")
        socket.receive(legacyError)
        await expect(dave).rejects.toThrow("not connected")
    })

    test("disconnecting from the registration reply handler does not hang the queue", async () => {
        // FakeSocket closes synchronously, so disconnect() arms a reconnect
        // timer a real socket would not; fake timers keep it from running.
        jest.useFakeTimers()
        const settle = () => jest.advanceTimersByTimeAsync(0)
        const client = peerWith(fakeCrypto())
        client.respondToServer("q1", "queued before connecting")
        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const socket = FakeSocket.sockets[0]
        socket.open()
        client.onMessage(message => {
            if (message?.type === "register") client.disconnect()
        })

        const registering = client.registerAndWait()
        await settle()
        socket.receive({ type: "register", payload: { ok: true } })
        await registering
        await settle()

        expect(frames(socket, "peer_response")).toHaveLength(0)
        expect(
            (client as unknown as { messageQueue: unknown[] }).messageQueue,
        ).toHaveLength(1)
    })

    test("defaults to the global unifiedCrypto when no crypto is supplied (#336)", () => {
        const client = peer()
        expect((client as unknown as { crypto: unknown }).crypto).toBe(
            unifiedCrypto,
        )
    })

    test("uses a supplied crypto provider for the registration proof (#336)", async () => {
        const crypto = fakeCrypto()
        const client = new MessagingPeer({
            serverUrl: "ws://127.0.0.1:9",
            clientId: "alice",
            publicKey: new Uint8Array([7, 7, 7]),
            crypto,
        })
        expect((client as unknown as { crypto: unknown }).crypto).toBe(crypto)

        const signSpy = jest.spyOn(UnifiedCrypto.prototype, "sign")
        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const socket = FakeSocket.sockets[0]
        socket.open()

        // registerAndWait signs with the configured crypto, then waits for the
        // server's register confirmation.
        const registering = client.registerAndWait()
        // Flush the microtasks up to the sign + send, then confirm registration
        // so no response-timeout timer is left dangling.
        await new Promise(resolve => setImmediate(resolve))
        socket.receive({ type: "register", payload: { ok: true } })
        await registering

        expect(crypto.sign).toHaveBeenCalledWith(
            "ml-dsa",
            new Uint8Array([7, 7, 7]),
        )
        // The global singleton must not be used when a provider is supplied.
        expect(signSpy).not.toHaveBeenCalled()
    })
})

describe("L2PSMessagingPeer reliability", () => {
    beforeEach(() => {
        useFakeSockets()
    })

    afterEach(() => {
        restoreSockets()
        jest.useRealTimers()
    })

    function peer() {
        return new L2PSMessagingPeer({
            serverUrl: "ws://127.0.0.1:9",
            publicKey: "ab".repeat(32),
            l2psUid: "net-1",
            signFn: async () => "ab".repeat(64),
        })
    }

    function connect(client: L2PSMessagingPeer) {
        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const socket = FakeSocket.sockets.at(-1)!
        socket.open()
        ;(client as unknown as { _isRegistered: boolean })._isRegistered = true
        return socket
    }

    test("a rate-limited history read keeps its retry hint without rejecting another page", async () => {
        const client = peer()
        const socket = connect(client)
        const onError = jest.fn()
        client.onError(onError)
        const nonce = new URL(socket.url).searchParams.get("hello")!
        socket.receive({ type: "hello", payload: signedHello("5e".repeat(32), nonce) })

        const empty = client.history("cc".repeat(32))
        const limited = client.history("dd".repeat(32))
        await new Promise(resolve => setImmediate(resolve))
        const [first, second] = socket.sent.map(raw => JSON.parse(raw).requestId)
        const refusal = {
            code: "RATE_LIMITED",
            message: "Too many active history reads",
            retryAfterMs: 100,
        }
        socket.receive({ type: "error", requestId: second, payload: refusal })
        socket.receive({
            type: "history_response",
            requestId: first,
            payload: { messages: [], hasMore: false },
        })

        await expect(empty).resolves.toEqual({ messages: [], hasMore: false })
        await expect(limited).rejects.toBeInstanceOf(Error)
        await expect(limited).rejects.toBeInstanceOf(L2PSMessagingError)
        await expect(limited).rejects.toMatchObject(refusal)
        expect(onError).not.toHaveBeenCalled()
        expect(socket.sent).toHaveLength(2)
    })

    test.each([
        { code: "QUEUE_FULL", message: "Recipient has too many queued messages" },
        { code: "L2PS_BACKLOG_FULL", message: "L2PS queue is full, retry later", retryAfterMs: 10_000 },
    ])("a $code send refusal preserves the relay's optional retry delay", async refusal => {
        const client = peer()
        const socket = connect(client)
        const sent = client.send("cc".repeat(32), { ciphertext: "cipher", nonce: "nonce" }, "h")
        const { requestId } = JSON.parse(socket.sent[0])
        socket.receive({ type: "error", requestId, payload: refusal })

        await expect(sent).rejects.toThrow(refusal.message)
        await expect(sent).rejects.toMatchObject(refusal)
        if (refusal.retryAfterMs === undefined) {
            await expect(sent).rejects.not.toMatchObject({ retryAfterMs: expect.anything() })
        }
    })

    test("a queued send still resolves with the relay's confirmation", async () => {
        const client = peer()
        const socket = connect(client)
        const sent = client.send("cc".repeat(32), { ciphertext: "cipher", nonce: "nonce" }, "h")
        const { requestId } = JSON.parse(socket.sent[0])
        const payload = { messageHash: "h", status: "queued" }
        socket.receive({ type: "message_queued", requestId, payload })
        await expect(sent).resolves.toEqual(payload)
    })

    test("a replaced socket close does not drop the live peer or reconnect", () => {
        jest.useFakeTimers()
        const client = peer()
        const states: string[] = []
        client.onConnectionStateChange(state => states.push(state))
        const first = connect(client)
        const staleClose = first.onclose

        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const second = FakeSocket.sockets.at(-1)!
        second.open()
        ;(client as unknown as { _isRegistered: boolean })._isRegistered = true
        ;(client as unknown as { onlinePeers: Set<string> }).onlinePeers.add("live-peer")

        staleClose?.call(first, {})
        jest.advanceTimersByTime(30_000)

        expect(client.isConnected).toBe(true)
        expect(client.isRegistered).toBe(true)
        expect(client.peers).toEqual(["live-peer"])
        expect(FakeSocket.sockets).toHaveLength(2)
        expect(states.at(-1)).toBe("connected")
    })

    test("the active socket close still reconnects", () => {
        jest.useFakeTimers()
        const client = peer()
        const socket = connect(client)

        socket.onclose?.call(socket, {})
        expect(client.isConnected).toBe(false)
        expect(client.peers).toEqual([])

        jest.advanceTimersByTime(1_000)
        expect(FakeSocket.sockets).toHaveLength(2)
    })

    test("rejects malformed peers, public keys, and message frames", async () => {
        const client = peer()
        const socket = connect(client)
        const messages: unknown[] = []
        const errors: { code: string; message: string }[] = []
        client.onMessage(message => messages.push(message))
        client.onError(error => errors.push(error))

        const discovery = client.discover()
        const discoverId = JSON.parse(socket.sent.at(-1)!).requestId as string
        socket.receive({
            type: "discover_response",
            requestId: discoverId,
            payload: { peers: "not-a-list" },
        })
        await expect(discovery).rejects.toThrow("Invalid discover_response frame")
        expect(client.peers).toEqual([])

        const again = client.discover()
        const againId = JSON.parse(socket.sent.at(-1)!).requestId as string
        socket.receive({
            type: "discover_response",
            requestId: againId,
            payload: { peers: ["peer-a", "peer-b"] },
        })
        await expect(again).resolves.toEqual(["peer-a", "peer-b"])
        expect(client.peers).toEqual(["peer-a", "peer-b"])

        const keyLookup = client.requestPublicKey("bob")
        const keyId = JSON.parse(socket.sent.at(-1)!).requestId as string
        socket.receive({ type: "peer_joined", payload: { publicKey: { hex: "nope" } } })
        socket.receive({
            type: "public_key_response",
            requestId: keyId,
            payload: { targetId: "bob", publicKey: 12 },
        })
        await expect(keyLookup).rejects.toThrow("Invalid public_key_response frame")
        expect(client.peers).toEqual(["peer-a", "peer-b"])

        const missing = client.requestPublicKey("bob")
        const missingId = JSON.parse(socket.sent.at(-1)!).requestId as string
        socket.receive({
            type: "public_key_response",
            requestId: missingId,
            payload: { targetId: "bob", publicKey: null },
        })
        await expect(missing).resolves.toBeNull()

        expect(() => socket.receive("{")).not.toThrow()
        socket.receive({
            type: "message",
            payload: { from: "peer-a", messageHash: "h" },
        })
        socket.receive({
            type: "message",
            payload: {
                from: "peer-a",
                messageHash: "h",
                encrypted: { ciphertext: "cipher", nonce: "nonce" },
            },
        })
        socket.receive({ type: "peer_joined", payload: { publicKey: "peer-c" } })

        expect(messages).toEqual([
            {
                from: "peer-a",
                messageHash: "h",
                encrypted: { ciphertext: "cipher", nonce: "nonce" },
            },
        ])
        expect(client.peers).toEqual(["peer-a", "peer-b", "peer-c"])
        expect(errors.some(error => error.code === "INVALID_MESSAGE")).toBe(true)
    })
})
