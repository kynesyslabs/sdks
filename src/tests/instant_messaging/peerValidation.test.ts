import { L2PSMessagingPeer } from "@/instant_messaging/L2PSMessagingPeer"
import {
    historyProofMessage,
    registerProofMessage,
} from "@/instant_messaging/proofs"
import { NODE, signedHello } from "./signedHello"

const SESSION = "5e".repeat(32)
const KEY = "ab".repeat(32)
const PEER = "cc".repeat(32)

const REMOTE_PLAINTEXT_URLS = [
    " ws://remote.example:3006",
    "\tws://remote.example:3006",
    "w\ts://remote.example:3006",
    "//remote.example:3006/x",
    "ws://remote.example:3006",
    "https://remote.example:3006",
    "ws://localhost.evil.example:3006",
    "ws://127.0.0.1.evil.example:3006",
]

const VALID_URLS = [
    "wss://remote.example:3006",
    "ws://localhost:3006",
    "ws://127.0.0.1:3006",
    "ws://[::1]:3006",
]

const AMBIGUOUS_UIDS = ["subnet:a", `subnet:${KEY}`, `subnet:${PEER}:tail`]
const INVALID_KEYS = [
    "a:bc",
    "",
    ` ${KEY}`,
    `${KEY}\n`,
    `${KEY.slice(0, 32)} ${KEY.slice(32)}`,
    "g".repeat(64),
    "zz".repeat(32),
    "ab".repeat(31),
]
const HONEST_KEY_SPELLINGS = [KEY, "0x" + KEY, KEY.toUpperCase(), "0X" + KEY.toUpperCase()]

const originalWebSocket = globalThis.WebSocket

afterEach(() => {
    globalThis.WebSocket = originalWebSocket
    jest.restoreAllMocks()
})

describe("L2PSMessagingPeer config and proof-field validation", () => {
    it("builds no proof whose ':' could move the uid/key boundary", () => {
        const ts = Date.now()
        expect(() => registerProofMessage(NODE, SESSION, "subnet", "a:bc", ts)).toThrow("without ':'")
        expect(() => registerProofMessage(NODE, SESSION, "subnet:a", "bc", ts)).toThrow("without ':'")
        expect(() => registerProofMessage(NODE, SESSION, `subnet:${KEY}`, "tail", ts)).toThrow("without ':'")
        expect(() => historyProofMessage(NODE, SESSION, "subnet", "a:bc", ts)).toThrow("without ':'")
    })

    it("refuses non-TLS remote or malformed serverUrl at construction before opening a socket", () => {
        const socketSpy = jest.fn()
        globalThis.WebSocket = socketSpy as unknown as typeof WebSocket

        for (const serverUrl of REMOTE_PLAINTEXT_URLS) {
            expect(() => new L2PSMessagingPeer({
                serverUrl,
                publicKey: KEY,
                l2psUid: "subnet_1",
                signFn: () => "cd".repeat(64),
            })).toThrow()
        }
        expect(socketSpy).not.toHaveBeenCalled()
    })

    it("accepts wss and loopback ws URLs and passes the canonical href to WebSocket", () => {
        for (const serverUrl of VALID_URLS) {
            expect(() => new L2PSMessagingPeer({
                serverUrl,
                publicKey: KEY,
                l2psUid: "subnet_1",
                signFn: () => "cd".repeat(64),
            })).not.toThrow()
        }

        const opened: string[] = []
        globalThis.WebSocket = class {
            constructor(url: string) {
                opened.push(url)
            }
            close() {}
        } as unknown as typeof WebSocket

        const peer = new L2PSMessagingPeer({
            serverUrl: "wss://remote.example:3006",
            publicKey: KEY,
            l2psUid: "subnet_1",
            signFn: () => "cd".repeat(64),
        })
        ;(peer as unknown as { connectWebSocket: () => void }).connectWebSocket()
        // The canonical href, with the nonce the node signs its hello over
        const nonce = (peer as unknown as { helloNonce: string }).helloNonce
        expect(nonce).toMatch(/^[0-9a-f]{32}$/)
        expect(opened).toEqual([`wss://remote.example:3006/?hello=${nonce}`])
    })

    it("refuses ':' in l2psUid and non-Ed25519 publicKey at construction", () => {
        for (const l2psUid of AMBIGUOUS_UIDS) {
            expect(() => new L2PSMessagingPeer({
                serverUrl: "ws://127.0.0.1:3006",
                publicKey: KEY,
                l2psUid,
                signFn: () => "cd".repeat(64),
            })).toThrow()
        }

        for (const publicKey of INVALID_KEYS) {
            expect(() => new L2PSMessagingPeer({
                serverUrl: "ws://127.0.0.1:3006",
                publicKey,
                l2psUid: "subnet_1",
                signFn: () => "cd".repeat(64),
            })).toThrow()
        }
    })

    it("never signs a history proof for an ambiguous peer key", async () => {
        const signed: string[] = []
        const frames: Array<{ type: string; payload: Record<string, unknown> }> = []
        const peer = new L2PSMessagingPeer({
            serverUrl: "ws://127.0.0.1:3006",
            publicKey: KEY,
            l2psUid: "subnet_1",
            signFn: message => {
                signed.push(message)
                return "cd".repeat(64)
            },
        })
        const internals = peer as unknown as {
            sendFrame: (frame: (typeof frames)[number]) => void
            waitForResponse: () => Promise<{ onlinePeers: string[] }>
            handleFrame: (frame: unknown) => void
            _isRegistered: boolean
        }
        internals.sendFrame = frame => frames.push(frame)
        internals.waitForResponse = async () => ({ onlinePeers: [] })
        internals.handleFrame({
            type: "hello",
            payload: signedHello(SESSION, (peer as any).helloNonce),
            timestamp: 1,
        })
        internals._isRegistered = true

        for (const peerKey of INVALID_KEYS) {
            await expect(peer.history(peerKey, {})).rejects.toThrow()
        }
        expect(signed).toHaveLength(0)
        expect(frames).toHaveLength(0)
    })

    it("accepts 0x-prefixed and upper-case keys unchanged in proofs and frames", async () => {
        for (const publicKey of HONEST_KEY_SPELLINGS) {
            const signed: string[] = []
            const frames: Array<{ type: string; payload: Record<string, unknown>; timestamp: number }> = []
            const peer = new L2PSMessagingPeer({
                serverUrl: "ws://127.0.0.1:3006",
                publicKey,
                l2psUid: "subnet_1",
                signFn: message => {
                    signed.push(message)
                    return "cd".repeat(64)
                },
            })
            const internals = peer as unknown as {
                sendFrame: (frame: (typeof frames)[number]) => void
                waitForResponse: () => Promise<{ onlinePeers: string[] }>
                handleFrame: (frame: unknown) => void
                register: () => Promise<unknown>
                _isRegistered: boolean
            }
            internals.sendFrame = frame => frames.push(frame)
            internals.waitForResponse = async () => ({ onlinePeers: [] })
            internals.handleFrame({
                type: "hello",
                payload: signedHello(SESSION, (peer as any).helloNonce),
                timestamp: 1,
            })
            await internals.register()
            internals._isRegistered = true
            await peer.history(publicKey)

            expect(signed).toEqual([
                `l2ps-im:v2:register:${NODE}:${SESSION}:subnet_1:${publicKey}:${frames[0].timestamp}`,
                `l2ps-im:v2:history:${NODE}:${SESSION}:subnet_1:${publicKey}:${frames[1].timestamp}`,
            ])
            expect(frames[0].payload).toEqual({ publicKey, l2psUid: "subnet_1", proof: "cd".repeat(64) })
            expect(frames[1].payload).toEqual({
                peerKey: publicKey,
                before: undefined,
                limit: undefined,
                proof: "cd".repeat(64),
            })
        }
    })

    it("still signs honest loopback and wss registrations and history reads", async () => {
        for (const serverUrl of ["ws://localhost:3006", "wss://remote.example:3006"]) {
            const signed: string[] = []
            const frames: Array<{ type: string; payload: Record<string, unknown>; timestamp: number }> = []
            const peer = new L2PSMessagingPeer({
                serverUrl,
                publicKey: KEY,
                l2psUid: "subnet_1",
                signFn: message => {
                    signed.push(message)
                    return "cd".repeat(64)
                },
            })
            const internals = peer as unknown as {
                sendFrame: (frame: (typeof frames)[number]) => void
                waitForResponse: () => Promise<{ onlinePeers: string[] }>
                handleFrame: (frame: unknown) => void
                register: () => Promise<unknown>
                _isRegistered: boolean
            }
            internals.sendFrame = frame => frames.push(frame)
            internals.waitForResponse = async () => ({ onlinePeers: [] })
            internals.handleFrame({
                type: "hello",
                payload: signedHello(SESSION, (peer as any).helloNonce),
                timestamp: 1,
            })
            await internals.register()
            internals._isRegistered = true
            await peer.history(PEER)

            expect(signed).toEqual([
                `l2ps-im:v2:register:${NODE}:${SESSION}:subnet_1:${KEY}:${frames[0].timestamp}`,
                `l2ps-im:v2:history:${NODE}:${SESSION}:subnet_1:${PEER}:${frames[1].timestamp}`,
            ])
        }
    })
})

describe("messaging proofs and transport", () => {
    it("builds no proof string from a field holding ':' or a bad timestamp", () => {
        const { registerProofMessage, historyProofMessage } = require("@/instant_messaging/proofs")
        expect(() => registerProofMessage(NODE, SESSION, "a:b", KEY, 1)).toThrow("without ':'")
        expect(() => historyProofMessage(NODE, SESSION, "subnet_1", `${KEY}:1`, 1)).toThrow("without ':'")
        expect(() => registerProofMessage(NODE, SESSION, "subnet_1", KEY, 1.5)).toThrow("timestamp")
        expect(registerProofMessage(NODE, SESSION, "subnet_1", KEY, 7)).toBe(
            `l2ps-im:v2:register:${NODE}:${SESSION}:subnet_1:${KEY}:7`,
        )
    })

    it("sends no history request when signFn returns something other than a hex signature", async () => {
        for (const bad of ["sig", "", 42, null, { signature: "cd" }]) {
            const frames: unknown[] = []
            const peer = new L2PSMessagingPeer({
                serverUrl: "ws://127.0.0.1:3006",
                publicKey: KEY,
                l2psUid: "subnet_1",
                signFn: () => bad as never,
            })
            const internals = peer as unknown as {
                sendFrame: (frame: unknown) => void
                handleFrame: (frame: unknown) => void
                _isRegistered: boolean
            }
            internals.sendFrame = frame => frames.push(frame)
            internals.handleFrame({
                type: "hello",
                payload: signedHello(SESSION, (peer as any).helloNonce),
                timestamp: 1,
            })
            internals._isRegistered = true
            await expect(peer.history(KEY, {})).rejects.toThrow("hex signature")
            expect(frames).toHaveLength(0)
        }
    })

    it("refuses a remote plaintext server in the legacy MessagingPeer too", () => {
        const { MessagingPeer } = require("@/instant_messaging")
        const config = { clientId: "c", publicKey: new Uint8Array(32) }
        expect(() => new MessagingPeer({ ...config, serverUrl: "ws://your-signaling-server:3000" })).toThrow("wss:")
        expect(() => new MessagingPeer({ ...config, serverUrl: "ws://localhost:3005" })).not.toThrow()
        expect(() => new MessagingPeer({ ...config, serverUrl: "wss://signal.example.org" })).not.toThrow()
    })
})
