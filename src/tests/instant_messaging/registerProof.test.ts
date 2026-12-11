import nacl from "tweetnacl"
import { L2PSMessagingPeer } from "@/instant_messaging/L2PSMessagingPeer"
import { NODE, signedHello } from "./signedHello"

/**
 * Every proof names the node key and session from the connection's hello and
 * the subnet, so a proof seen on one node, session or subnet registers nothing
 * elsewhere.
 */
const SESSION = "5e".repeat(32)
const KEY = "ab".repeat(32)

function peer(nodeKey?: string) {
    const signed: string[] = []
    const frames: any[] = []
    const p = new L2PSMessagingPeer({
        serverUrl: "ws://127.0.0.1:3006",
        publicKey: KEY,
        l2psUid: "subnet_1",
        signFn: message => {
            signed.push(message)
            return "cd".repeat(64)
        },
        ...(nodeKey !== undefined && { nodeKey }),
    })
    const internals = p as any
    internals.sendFrame = (frame: any) => frames.push(frame)
    internals.waitForResponse = async () => ({ onlinePeers: [], messages: [], hasMore: false })
    // Signed by the test node over this peer's nonce unless the payload says otherwise
    const hello = (payload: Record<string, unknown>) =>
        internals.handleFrame({
            type: "hello",
            payload: {
                ...signedHello(String(payload.session), internals.helloNonce, String(payload.nodeKey)),
                ...payload,
            },
            timestamp: 1,
        })
    return { internals, signed, frames, hello }
}

describe("L2PSMessagingPeer proofs", () => {
    it("waits for the hello and signs the node, session, subnet, key and timestamp", async () => {
        const { internals, signed, frames, hello } = peer()
        const registering = internals.register()
        expect(frames).toHaveLength(0)
        hello({ nodeKey: NODE, session: SESSION })
        await registering

        expect(frames).toHaveLength(1)
        expect(signed).toEqual([`l2ps-im:v2:register:${NODE}:${SESSION}:subnet_1:${KEY}:${frames[0].timestamp}`])
        expect(frames[0].payload).toEqual({ publicKey: KEY, l2psUid: "subnet_1", proof: "cd".repeat(64) })
    })

    it("signs a history read for this node, session and subnet", async () => {
        const { internals, signed, frames, hello } = peer()
        hello({ nodeKey: NODE, session: SESSION })
        await internals.register()
        const other = "cc".repeat(32)
        await internals.history(other)
        expect(signed[1]).toBe(`l2ps-im:v2:history:${NODE}:${SESSION}:subnet_1:${other}:${frames[1].timestamp}`)
    })

    it("keeps the socket's first hello: a later one does not change what proofs name", async () => {
        const { internals, signed, frames, hello } = peer()
        hello({ nodeKey: NODE, session: SESSION })
        await internals.register()
        const other = nacl.sign.keyPair()
        const otherKey = Buffer.from(other.publicKey).toString("hex")
        const otherSession = "6f".repeat(32)
        internals.handleFrame({
            type: "hello",
            payload: signedHello(otherSession, internals.helloNonce, otherKey, other.secretKey),
            timestamp: 2,
        })
        const peerKey = "cc".repeat(32)
        await internals.history(peerKey)
        expect(signed[1]).toBe(`l2ps-im:v2:history:${NODE}:${SESSION}:subnet_1:${peerKey}:${frames[1].timestamp}`)
    })

    it("refuses to register on a node that is not the configured one", async () => {
        const { internals, frames, hello } = peer("0x" + "DD".repeat(32))
        hello({ nodeKey: NODE, session: SESSION })
        await expect(internals.register()).rejects.toThrow("is not the configured node key")
        expect(frames).toHaveLength(0)
    })

    it("registers on the configured node in any key spelling", async () => {
        const { internals, frames, hello } = peer("0x" + NODE.toUpperCase())
        hello({ nodeKey: NODE, session: SESSION })
        await internals.register()
        expect(frames).toHaveLength(1)
    })

    it("closes the socket when registration fails on connect", async () => {
        const { internals, hello } = peer("dd".repeat(32))
        const close = jest.fn()
        internals.connectWebSocket = () => {
            internals.ws = { close }
            internals._isConnected = true
            hello({ nodeKey: NODE, session: SESSION })
        }
        await expect(internals.connect()).rejects.toThrow("is not the configured node key")
        expect(close).toHaveBeenCalledTimes(1)
        expect(internals.ws).toBeNull()
        expect(internals._isConnected).toBe(false)
        expect(internals.shouldReconnect).toBe(false)
    })

    it("leaves a later connection alone when an earlier attempt fails", async () => {
        const { internals, hello } = peer("dd".repeat(32))
        const first = { close: jest.fn() }
        const later = { close: jest.fn() }
        internals.connectWebSocket = () => {
            internals.ws = first
            internals._isConnected = true
        }
        const attempt = internals.connect()
        await new Promise(resolve => setTimeout(resolve, 80))
        // A newer connection took over before the first attempt's hello came.
        internals.ws = later
        hello({ nodeKey: NODE, session: SESSION })
        await expect(attempt).rejects.toThrow("is not the configured node key")
        expect(later.close).not.toHaveBeenCalled()
        expect(internals.ws).toBe(later)
    })

    describe("signs nothing for a hello not signed by the node key it names", () => {
        const otherNode = require("tweetnacl").sign.keyPair()
        const cases: Array<[string, (nonce: string) => Record<string, unknown>]> = [
            ["unsigned", () => ({ nodeKey: NODE, session: SESSION, signature: undefined })],
            ["signed over another nonce", () => signedHello(SESSION, "0".repeat(32))],
            ["signed for another session", nonce => ({ ...signedHello("6f".repeat(32), nonce), session: SESSION })],
            ["signed by another key", nonce => signedHello(SESSION, nonce, NODE, otherNode.secretKey)],
            ["of another signature type", nonce => {
                const payload = signedHello(SESSION, nonce)
                return { ...payload, signature: { ...payload.signature, type: "ml-dsa" } }
            }],
        ]
        for (const [label, payload] of cases) {
            it(label, async () => {
                const { internals, signed, frames, hello } = peer()
                hello(payload(internals.helloNonce))

                await expect(internals.register()).rejects.toThrow("not signed by the node key")
                internals._isRegistered = true
                await expect(internals.history(KEY)).rejects.toThrow("not signed by the node key")
                expect(signed).toHaveLength(0)
                expect(frames).toHaveLength(0)
            })
        }
    })

    it("ignores a malformed hello", async () => {
        const { internals, hello } = peer()
        hello({ nodeKey: NODE, session: "x:y" })
        expect(internals.hello).toBeNull()
    })
})
