import { Web2Proxy } from "@/websdk/Web2Calls"
import type { Demos } from "@/websdk/demosclass"

// Offline guards for Web2Proxy.startProxy:
//   #335 - a failed proxy envelope ({ result: 502, response: null }) must throw
//          the node's own message instead of a TypeError on null.status, and
//          the allowNonSuccessStatus opt-in must reach raw.parameters.
//   #325 - credential headers in options.headers must be rejected locally so
//          they cannot bypass options.authorization.

const ADDRESS = "0x" + "ab".repeat(32)
const TX_HASH = "e".repeat(64)

const SUCCESS_RESPONSE = {
    status: 200,
    statusText: "OK",
    headers: {},
    data: "body",
    responseHash: "hash",
    responseHeadersHash: "headers-hash",
}

function makeDemos(callImpl: jest.Mock) {
    return {
        call: callImpl,
        getEd25519Address: jest.fn(async () => ADDRESS),
        getAddressNonce: jest.fn(async () => 1),
        _nonceReserver: () => undefined,
        sign: jest.fn(async (tx: unknown) => tx),
        confirm: jest.fn(async () => ({
            response: { data: { transaction: { hash: TX_HASH } } },
        })),
        broadcast: jest.fn(async () => ({
            result: 200,
            response: { message: "ok" },
            require_reply: false,
            extra: null,
        })),
    }
}

const request = { url: "https://example.com/resource", method: "GET" as const }

describe("Web2Proxy.startProxy #335 non-success envelope guard", () => {
    test("throws the node message on { result: 502, response: null }", async () => {
        const call = jest.fn(async () => ({
            result: 502,
            response: null,
            message: "upstream gateway refused the proxied request",
        }))
        const proxy = new Web2Proxy("session-1", makeDemos(call) as unknown as Demos)

        await expect(proxy.startProxy(request)).rejects.toThrow(
            /upstream gateway refused the proxied request/,
        )
        // Must fail at the guard, before signing/broadcasting a bogus anchor.
        expect(call).toHaveBeenCalledTimes(1)
    })

    test("prefers response.extra when present", async () => {
        const call = jest.fn(async () => ({
            result: 502,
            response: null,
            extra: "node extra detail",
            message: "fallback message",
        }))
        const proxy = new Web2Proxy("session-1", makeDemos(call) as unknown as Demos)

        await expect(proxy.startProxy(request)).rejects.toThrow(
            /node extra detail/,
        )
    })

    test("allowNonSuccessStatus sets a parameter on raw.parameters", async () => {
        const call = jest.fn(async () => ({ response: SUCCESS_RESPONSE }))
        const proxy = new Web2Proxy("session-1", makeDemos(call) as unknown as Demos)

        await proxy.startProxy({ ...request, allowNonSuccessStatus: true })

        const sent = (call.mock.calls[0] as any[])[1]
        expect(sent.web2Request.raw.parameters).toContainEqual({
            name: "allowNonSuccessStatus",
            value: true,
        })
    })

    test("omits the parameter when allowNonSuccessStatus is not set", async () => {
        const call = jest.fn(async () => ({ response: SUCCESS_RESPONSE }))
        const proxy = new Web2Proxy("session-1", makeDemos(call) as unknown as Demos)

        await proxy.startProxy(request)

        const sent = (call.mock.calls[0] as any[])[1]
        expect(sent.web2Request.raw.parameters).not.toContainEqual(
            expect.objectContaining({ name: "allowNonSuccessStatus" }),
        )
    })

    test("a successful envelope (no result field) still returns the txHash", async () => {
        const call = jest.fn(async () => ({ response: SUCCESS_RESPONSE }))
        const proxy = new Web2Proxy("session-1", makeDemos(call) as unknown as Demos)

        const result = await proxy.startProxy(request)

        expect(result.txHash).toBe(TX_HASH)
        expect(result.status).toBe(200)
    })
})

describe("Web2Proxy.startProxy #325 credential header rejection", () => {
    test.each(["Authorization", "authorization", "Cookie", "Proxy-Authorization", "X-Api-Key", "api-key", "X-Auth-Token", "x-access-token", "X-Authorization", "x-session-token", "Set-Cookie"])(
        "rejects the %s header locally",
        async headerName => {
            const call = jest.fn(async () => ({ response: SUCCESS_RESPONSE }))
            const proxy = new Web2Proxy(
                "session-1",
                makeDemos(call) as unknown as Demos,
            )

            await expect(
                proxy.startProxy({
                    ...request,
                    options: { headers: { [headerName]: "secret-value" } },
                }),
            ).rejects.toThrow(/options\.authorization/)

            // Rejected before ever reaching the node.
            expect(call).not.toHaveBeenCalled()
        },
    )

    test("options.authorization is still accepted and forwarded", async () => {
        const call = jest.fn(async () => ({ response: SUCCESS_RESPONSE }))
        const proxy = new Web2Proxy("session-1", makeDemos(call) as unknown as Demos)

        await proxy.startProxy({
            ...request,
            options: { authorization: "Bearer token-123" },
        })

        const sent = (call.mock.calls[0] as any[])[1]
        expect(sent.authorization).toBe("Bearer token-123")
    })
})
