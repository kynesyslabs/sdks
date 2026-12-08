import { Web2Proxy } from "@/websdk/Web2Calls"
import {
    BroadcastOutcomeUnknownError,
    TransportError,
} from "@/websdk/TransportError"
import type { Demos } from "@/websdk/demosclass"

const ADDRESS = "0x" + "ab".repeat(32)
const TX_HASH = "e".repeat(64)

function proxyWith(broadcast: jest.Mock) {
    const demos = {
        call: jest.fn(async () => ({
            response: {
                status: 200,
                statusText: "OK",
                headers: {},
                data: "body",
                responseHash: "hash",
                responseHeadersHash: "headers-hash",
            },
        })),
        getEd25519Address: jest.fn(async () => ADDRESS),
        getAddressNonce: jest.fn(async () => 1),
        _nonceReserver: () => undefined,
        sign: jest.fn(async (tx: unknown) => tx),
        confirm: jest.fn(async () => ({
            response: { data: { transaction: { hash: TX_HASH } } },
        })),
        broadcast,
    }
    return new Web2Proxy("session-1", demos as unknown as Demos)
}

const request = { url: "https://example.com/resource", method: "GET" as const }

describe("Web2Proxy.startProxy broadcast result", () => {
    test("returns txHash only after a confirmed 200", async () => {
        const broadcast = jest.fn(async () => ({
            result: 200,
            response: { message: "ok" },
            require_reply: false,
            extra: null,
        }))
        const proxy = proxyWith(broadcast)

        const result = await proxy.startProxy(request)

        expect(broadcast).toHaveBeenCalledTimes(1)
        expect(result.txHash).toBe(TX_HASH)
        expect(result.status).toBe(200)
    })

    test("throws BroadcastOutcomeUnknownError instead of returning txHash", async () => {
        const lost = new BroadcastOutcomeUnknownError(
            TX_HASH,
            Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
        )
        const broadcast = jest.fn(async () => ({
            result: 500,
            response: lost,
            require_reply: false,
            extra: null,
        }))
        const proxy = proxyWith(broadcast)

        await expect(proxy.startProxy(request)).rejects.toBe(lost)
    })

    test("throws a transport failure instead of returning txHash", async () => {
        const failure = new TransportError("post failed", {
            cause: Object.assign(new Error("connect ECONNREFUSED"), {
                code: "ECONNREFUSED",
            }),
            attempts: 1,
        })
        const broadcast = jest.fn(async () => ({
            result: 500,
            response: failure,
            require_reply: false,
            extra: null,
        }))

        await expect(proxyWith(broadcast).startProxy(request)).rejects.toBe(failure)
    })

    test("a 4xx refusal does not come back as a successful call", async () => {
        const broadcast = jest.fn(async () => ({
            result: 400,
            response: "nonce mismatch",
            require_reply: false,
            extra: null,
        }))

        await expect(proxyWith(broadcast).startProxy(request)).rejects.toThrow(
            /Web2 broadcast was not accepted \(400\)/,
        )
    })
})
