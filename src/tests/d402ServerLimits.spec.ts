import http from "http"
import type { AddressInfo } from "net"
import { D402Server } from "@/d402/server/D402Server"

/**
 * verify() must not hang on a silent node, buffer an unbounded body, or
 * retain every hash it has ever accepted. The node is either a stubbed
 * fetch or a loopback server.
 */

const HASH = "ab".repeat(32)
const PAYER = "0x" + "cd".repeat(32)
const PAYEE = "0x" + "ef".repeat(32)

function storedPayment(hash = HASH) {
    return {
        hash,
        blockNumber: 250197,
        status: "confirmed",
        content: {
            type: "d402_payment",
            from: PAYER,
            from_ed25519_address: PAYER,
            to: PAYEE,
            amount: 0,
            nonce: 5,
            timestamp: 1_700_000_000_000,
            data: ["d402_payment", { to: PAYEE, amount: "1000", memo: "resourceId:report-42" }],
            gcr_edits: [
                {
                    type: "balance",
                    operation: "add",
                    isRollback: false,
                    account: PAYEE,
                    txhash: hash,
                    amount: "1000",
                },
            ],
        },
    }
}

function envelope(hash: string, result = 200) {
    return {
        result,
        response: storedPayment(hash),
        require_reply: false,
        extra: null,
    }
}

const realFetch = global.fetch

afterEach(() => {
    global.fetch = realFetch
    jest.useRealTimers()
    jest.restoreAllMocks()
})

describe("D402Server verification limits", () => {
    it("schedules the default 10s deadline on the verification fetch", async () => {
        const hashes: string[] = []
        global.fetch = jest.fn(async (_url: string, init: RequestInit) => {
            hashes.push(JSON.parse(String(init.body)).params[0].data.hash)
            return {
                ok: true,
                status: 200,
                json: async () => envelope(HASH),
            }
        }) as unknown as typeof fetch
        const scheduled = jest.spyOn(global, "setTimeout")

        const result = await new D402Server({ rpcUrl: "http://node.example" }).verify(HASH)

        expect(result.valid).toBe(true)
        expect(hashes).toEqual([HASH])
        expect(scheduled).toHaveBeenCalledWith(expect.any(Function), 10_000)
        const init = (global.fetch as jest.Mock).mock.calls[0][1] as RequestInit
        expect(init.signal).toBeInstanceOf(AbortSignal)
    })

    it("refuses a fetch timeout, a non-positive size, and a non-positive cache cap", () => {
        const rpcUrl = "http://node.example"
        expect(() => new D402Server({ rpcUrl, fetchTimeoutMs: 0 })).toThrow(RangeError)
        expect(() => new D402Server({ rpcUrl, fetchTimeoutMs: Number.POSITIVE_INFINITY })).toThrow(
            RangeError,
        )
        expect(() => new D402Server({ rpcUrl, fetchTimeoutMs: 2 ** 31 })).toThrow(RangeError)
        expect(() => new D402Server({ rpcUrl, maxResponseBytes: 0 })).toThrow(RangeError)
        expect(() => new D402Server({ rpcUrl, maxCacheEntries: 0 })).toThrow(RangeError)
    })

    it("drops expired entries during verify and caps how many payments it keeps", async () => {
        jest.useFakeTimers()
        jest.setSystemTime(1_700_000_000_000)
        const fetched: string[] = []
        global.fetch = jest.fn(async (_url: string, init: RequestInit) => {
            const hash = JSON.parse(String(init.body)).params[0].data.hash as string
            fetched.push(hash)
            return {
                ok: true,
                status: 200,
                json: async () => envelope(hash),
            }
        }) as unknown as typeof fetch
        const server = new D402Server({
            rpcUrl: "http://node.example",
            cacheTTL: 1,
            maxCacheEntries: 2,
            fetchTimeoutMs: 1_000,
        })
        const first = "11".repeat(32)
        const second = "22".repeat(32)
        const third = "33".repeat(32)

        expect((await server.verify(first)).valid).toBe(true)
        expect((await server.verify(second)).valid).toBe(true)
        expect((await server.verify(first)).valid).toBe(true)
        expect(fetched).toEqual([first, second])

        await server.verify(third)
        expect(fetched).toEqual([first, second, third])
        fetched.length = 0
        await server.verify(second)
        await server.verify(third)
        await server.verify(first)
        expect(fetched).toEqual([first])

        jest.setSystemTime(1_700_000_000_000 + 1_000)
        await server.verify(second)
        await server.verify(third)
        await server.verify(second)
        expect(fetched).toEqual([first, second, third])
    })
})

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void

async function listen(handler: Handler) {
    const server = http.createServer(handler)
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve())
    })
    const { port } = server.address() as AddressInfo
    return {
        url: `http://127.0.0.1:${port}`,
        close() {
            server.closeAllConnections()
            return new Promise<void>((resolve) => server.close(() => resolve()))
        },
    }
}

describe("D402Server verification fetch", () => {
    const nodes: Array<{ close: () => Promise<void> }> = []

    beforeEach(() => {
        jest.spyOn(console, "error").mockImplementation(() => undefined)
    })

    afterEach(async () => {
        await Promise.all(nodes.splice(0).map((node) => node.close()))
    })

    it("aborts a node that never answers", async () => {
        const node = await listen(() => undefined)
        nodes.push(node)
        const started = Date.now()

        const result = await new D402Server({
            rpcUrl: node.url,
            fetchTimeoutMs: 200,
        }).verify(HASH)

        expect(result.valid).toBe(false)
        expect(Date.now() - started).toBeLessThan(2_000)
    })

    it("rejects a body larger than the cap and does not cache it", async () => {
        let closed = 0
        const node = await listen((_req, res) => {
            res.writeHead(200, { "Content-Type": "application/json" })
            res.write('{"result":200,"response":"')
            const timer = setInterval(() => res.write("x".repeat(512)), 5)
            res.on("close", () => {
                closed += 1
                clearInterval(timer)
            })
        })
        nodes.push(node)
        const server = new D402Server({
            rpcUrl: node.url,
            maxResponseBytes: 1024,
            fetchTimeoutMs: 2_000,
        })
        jest.spyOn(console, "error").mockImplementation(() => undefined)

        expect((await server.verify(HASH)).valid).toBe(false)
        expect((await server.verify(HASH)).valid).toBe(false)
        expect(closed).toBeGreaterThan(0)
    })

    it("reads a normal stored payment from the node", async () => {
        const node = await listen((_req, res) => {
            res.end(JSON.stringify(envelope(HASH)))
        })
        nodes.push(node)

        const result = await new D402Server({
            rpcUrl: node.url,
            fetchTimeoutMs: 2_000,
        }).verify(HASH)

        expect(result).toMatchObject({
            valid: true,
            verified_from: PAYER,
            verified_to: PAYEE,
            verified_amount: "1000",
            verified_memo: "resourceId:report-42",
        })
    })
})
