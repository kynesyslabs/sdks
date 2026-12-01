import { Demos } from "../src/client"

const ADDRESS = "0x" + "ab".repeat(32)
const MAX_TIMER_DELAY_MS = 2_147_483_647

function client(): Demos {
    return new Demos()
}

describe("native waitForNonce and rpcCall delays", () => {
    it("returns the observed nonce once it reaches the target", async () => {
        const demos = client()
        const seen = [1, 2, 5]
        demos.getAddressNonce = async () => seen.shift() ?? 5

        await expect(
            demos.waitForNonce(ADDRESS, 5, { timeoutMs: 500, pollIntervalMs: 1 }),
        ).resolves.toBe(5)
        expect(seen).toEqual([])
    })

    it("keeps polling when getAddressNonce throws, then returns the nonce", async () => {
        const demos = client()
        let calls = 0
        demos.getAddressNonce = async () => {
            calls += 1
            if (calls < 3) throw new Error("node unavailable")
            return 4
        }

        await expect(
            demos.waitForNonce(ADDRESS, 4, { timeoutMs: 500, pollIntervalMs: 1 }),
        ).resolves.toBe(4)
        expect(calls).toBe(3)
    })

    it("reports the last nonce read when the deadline passes", async () => {
        const demos = client()
        let calls = 0
        demos.getAddressNonce = async () => {
            calls += 1
            return 2
        }

        await expect(
            demos.waitForNonce(ADDRESS, 9, { timeoutMs: 30, pollIntervalMs: 5 }),
        ).rejects.toThrow(/Timed out waiting for nonce 9 \(last observed 2\)/)
        expect(calls).toBeGreaterThan(1)
    })

    it("reports the last read error when every poll throws", async () => {
        const demos = client()
        let calls = 0
        demos.getAddressNonce = async () => {
            calls += 1
            throw new Error("rpc down")
        }

        await expect(
            demos.waitForNonce(ADDRESS, 4, { timeoutMs: 30, pollIntervalMs: 5 }),
        ).rejects.toThrow(/last error: rpc down/)
        expect(calls).toBeGreaterThan(1)
    })

    it.each([
        ["timeoutMs", { timeoutMs: Number.NaN }],
        ["timeoutMs", { timeoutMs: 0 }],
        ["timeoutMs", { timeoutMs: -5 }],
        ["timeoutMs", { timeoutMs: Number.POSITIVE_INFINITY }],
        ["timeoutMs", { timeoutMs: 2 ** 31 }],
        ["pollIntervalMs", { pollIntervalMs: Number.NaN }],
        ["pollIntervalMs", { pollIntervalMs: 0 }],
        ["pollIntervalMs", { pollIntervalMs: Number.POSITIVE_INFINITY }],
        ["pollIntervalMs", { pollIntervalMs: 2 ** 31 }],
    ])("rejects %s %p before reading the nonce", async (label, options) => {
        const demos = client()
        let calls = 0
        demos.getAddressNonce = async () => {
            calls += 1
            return 1
        }

        await expect(demos.waitForNonce(ADDRESS, 1, options)).rejects.toThrow(
            new RegExp(label),
        )
        expect(calls).toBe(0)
    })

    it("accepts the inclusive timer bounds when the nonce is already current", async () => {
        const demos = client()
        demos.getAddressNonce = async () => 3

        await expect(
            demos.waitForNonce(ADDRESS, 3, {
                timeoutMs: MAX_TIMER_DELAY_MS,
                pollIntervalMs: 1,
            }),
        ).resolves.toBe(3)
    })

    it("rejects an illegal retry delay instead of sleeping about 1 ms", async () => {
        const demos = client()
        let posts = 0
        ;(demos as unknown as { post: () => Promise<unknown> }).post = async () => {
            posts += 1
            return { result: 503, response: null, require_reply: false, extra: null }
        }

        await expect(
            demos.rpcCall({ method: "nodeCall", params: [] }, false, 2, 2 ** 31),
        ).rejects.toThrow(/sleepTime/)
        expect(posts).toBe(0)
    })

    it("waits the supplied legal retry delay", async () => {
        const demos = client()
        let posts = 0
        ;(demos as unknown as { post: () => Promise<unknown> }).post = async () => {
            posts += 1
            return { result: 503, response: null, require_reply: false, extra: null }
        }
        const delays: number[] = []
        const scheduled = jest.spyOn(global, "setTimeout").mockImplementation(((
            fn: TimerHandler,
            ms?: number,
        ) => {
            delays.push(ms ?? -1)
            if (typeof fn === "function") fn()
            return 0 as unknown as ReturnType<typeof setTimeout>
        }) as unknown as typeof setTimeout)
        try {
            const response = await demos.rpcCall(
                { method: "nodeCall", params: [] },
                false,
                1,
                MAX_TIMER_DELAY_MS,
            )
            expect(response.result).toBe(503)
            expect(posts).toBe(2)
            expect(delays).toContain(MAX_TIMER_DELAY_MS)
        } finally {
            scheduled.mockRestore()
        }
    })
})
