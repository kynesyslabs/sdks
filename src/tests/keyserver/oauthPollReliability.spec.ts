import { KeyServerClient } from "@/keyserver"

const mockFetch = jest.fn()
;(global as unknown as { fetch: typeof fetch }).fetch = mockFetch

const MAX_TIMER_MS = 2_147_483_647

function jsonResponse(body: unknown, ok = true, status = ok ? 200 : 500) {
    return {
        ok,
        status,
        json: async () => body,
    }
}

const initBody = {
    success: true,
    authUrl: "https://github.com/login",
    state: "state-1",
    expiresAt: 1,
}

const completedBody = {
    success: true,
    status: "completed",
    result: {
        service: "github",
        providerId: "1",
        username: "octocat",
        verifiedAt: 1,
    },
    attestation: {
        attestationVersion: "1",
        requestHash: "abc",
        responseHash: "def",
        signature: { type: "Ed25519", data: "sig" },
        metadata: {
            sessionId: "sess",
            timestamp: 1,
            keyServerPubKey: "ks",
            nodePubKey: "node",
            version: "1.0.0",
        },
    },
}

describe("KeyServerClient OAuth poll deadline", () => {
    const client = new KeyServerClient({
        endpoint: "http://127.0.0.1:9",
        nodePubKey: "node",
    })

    beforeEach(() => {
        ;(global as unknown as { fetch: typeof fetch }).fetch = mockFetch
        mockFetch.mockReset()
    })

    afterEach(() => {
        jest.restoreAllMocks()
    })

    test("passes the remaining deadline to each poll and accepts a completed body", async () => {
        mockFetch
            .mockResolvedValueOnce(jsonResponse(initBody))
            .mockResolvedValueOnce(jsonResponse({ success: true, status: "pending" }))
            .mockResolvedValueOnce(jsonResponse(completedBody))

        const result = await client.verifyOAuth("github", {
            timeout: 1_000,
            pollInterval: 5,
        })

        expect(result.user.username).toBe("octocat")
        const polls = mockFetch.mock.calls.slice(1)
        expect(polls).toHaveLength(2)
        for (const call of polls) {
            expect(call[1].signal).toBeInstanceOf(AbortSignal)
            expect(call[1].signal.aborted).toBe(false)
        }
    })

    test("aborts a poll that is still running at the deadline", async () => {
        mockFetch.mockResolvedValueOnce(jsonResponse(initBody))
        mockFetch.mockImplementationOnce((_url: string, init: RequestInit) => {
            return new Promise((_resolve, reject) => {
                const signal = init.signal
                const abort = () => {
                    const error = new Error("The operation was aborted")
                    error.name = "AbortError"
                    reject(error)
                }
                if (!signal) {
                    abort()
                    return
                }
                if (signal.aborted) abort()
                else signal.addEventListener("abort", abort, { once: true })
            })
        })

        await expect(
            client.verifyOAuth("github", { timeout: 40, pollInterval: 5 }),
        ).rejects.toMatchObject({ code: "OAUTH_TIMEOUT" })
    })

    test("rejects a non-OK response and invalid JSON before treating it as a poll result", async () => {
        mockFetch.mockResolvedValueOnce(jsonResponse({ error: "down" }, false, 503))
        await expect(client.pollOAuth("state-1")).rejects.toMatchObject({
            code: "NETWORK_ERROR",
            message: expect.stringContaining("HTTP 503"),
        })

        mockFetch.mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => {
                throw new SyntaxError("Unexpected token")
            },
        })
        await expect(client.pollOAuth("state-1")).rejects.toMatchObject({
            code: "INTERNAL_ERROR",
            message: expect.stringContaining("invalid JSON"),
        })

        mockFetch.mockResolvedValueOnce(jsonResponse(["nope"]))
        await expect(client.pollOAuth("state-1")).rejects.toMatchObject({
            code: "INTERNAL_ERROR",
        })

        mockFetch.mockResolvedValueOnce(jsonResponse({ success: true, status: "later" }))
        await expect(client.pollOAuth("state-1")).rejects.toMatchObject({
            code: "INTERNAL_ERROR",
            message: expect.stringContaining("invalid poll"),
        })
    })

    test("clamps pollInterval into the range setTimeout can wait", async () => {
        const delays: number[] = []
        const realSetTimeout = global.setTimeout
        jest.spyOn(global, "setTimeout").mockImplementation(((
            handler: TimerHandler,
            timeout?: number,
            ...args: unknown[]
        ) => {
            delays.push(Number(timeout ?? 0))
            return realSetTimeout(handler as never, timeout as never, ...(args as []))
        }) as unknown as typeof setTimeout)

        mockFetch
            .mockResolvedValueOnce(jsonResponse(initBody))
            .mockResolvedValueOnce(jsonResponse({ success: true, status: "pending" }))
            .mockResolvedValueOnce(jsonResponse(completedBody))

        await client.verifyOAuth("github", {
            timeout: 1_000,
            pollInterval: 0,
        })

        mockFetch
            .mockResolvedValueOnce(jsonResponse(initBody))
            .mockResolvedValueOnce(jsonResponse(completedBody))

        await client.verifyOAuth("github", {
            timeout: 3_000_000_000,
            pollInterval: 3_000_000_000,
        })

        expect(delays.some(delay => delay === 1)).toBe(true)
        expect(delays.some(delay => delay === MAX_TIMER_MS)).toBe(true)
        expect(delays.every(delay => delay >= 0 && delay <= MAX_TIMER_MS)).toBe(true)
    })
})
