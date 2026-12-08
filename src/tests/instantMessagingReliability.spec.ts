import { MessagingPeer, L2PSMessagingPeer, type Message } from "@/instant_messaging"
import { UnifiedCrypto } from "@/encryption/unifiedCrypto"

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

    function peer() {
        return new MessagingPeer({
            serverUrl: "ws://127.0.0.1:9",
            clientId: "alice",
            publicKey: new Uint8Array([1, 2, 3]),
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
        const client = peer()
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
            signFn: async () => "sig",
        })
    }

    function connect(client: L2PSMessagingPeer) {
        ;(client as unknown as { connectWebSocket: () => void }).connectWebSocket()
        const socket = FakeSocket.sockets.at(-1)!
        socket.open()
        ;(client as unknown as { _isRegistered: boolean })._isRegistered = true
        return socket
    }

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
