import { NonceManager } from "@/websdk/NonceManager"

const ADDR = "0x" + "ab".repeat(32)

describe("NonceManager", () => {
    it("seeds from fetchNext once, then increments locally", async () => {
        let calls = 0
        const fetchNext = async () => {
            calls++
            return 5
        }
        const m = new NonceManager()

        expect(await m.reserve(ADDR, fetchNext)).toBe(5)
        expect(await m.reserve(ADDR, fetchNext)).toBe(6)
        expect(await m.reserve(ADDR, fetchNext)).toBe(7)
        // Seeded exactly once — later reservations don't re-read the node.
        expect(calls).toBe(1)
    })

    it("gives concurrent reservations distinct, contiguous nonces (no collision)", async () => {
        let calls = 0
        const fetchNext = async () => {
            calls++
            // Simulate node latency so races would surface without serialization.
            await new Promise(r => setTimeout(r, 5))
            return 10
        }
        const m = new NonceManager()

        const results = await Promise.all(
            Array.from({ length: 20 }, () => m.reserve(ADDR, fetchNext)),
        )
        const sorted = [...results].sort((a, b) => a - b)

        expect(new Set(results).size).toBe(20) // all unique
        expect(sorted).toEqual(
            Array.from({ length: 20 }, (_, i) => 10 + i),
        )
        expect(calls).toBe(1) // seeded once despite concurrency
    })

    it("keys state per address", async () => {
        const other = "0x" + "cd".repeat(32)
        const m = new NonceManager()
        expect(await m.reserve(ADDR, async () => 1)).toBe(1)
        expect(await m.reserve(other, async () => 100)).toBe(100)
        expect(await m.reserve(ADDR, async () => 999)).toBe(2) // ADDR keeps its own counter
        expect(await m.reserve(other, async () => 999)).toBe(101)
    })

    it("reseeds from the node after reset", async () => {
        const m = new NonceManager()
        expect(await m.reserve(ADDR, async () => 3)).toBe(3)
        expect(await m.reserve(ADDR, async () => 3)).toBe(4)
        m.reset(ADDR)
        // Chain advanced to 8 while we were away — reseed picks it up.
        expect(await m.reserve(ADDR, async () => 8)).toBe(8)
        expect(await m.reserve(ADDR, async () => 8)).toBe(9)
    })

    it("does not poison the address after a transient seed failure", async () => {
        const m = new NonceManager()
        let attempt = 0
        const flaky = async () => {
            attempt++
            if (attempt === 1) throw new Error("transient RPC error")
            return 42
        }
        await expect(m.reserve(ADDR, flaky)).rejects.toThrow("transient RPC error")
        // Next reservation retries the seed and succeeds.
        expect(await m.reserve(ADDR, flaky)).toBe(42)
        expect(await m.reserve(ADDR, flaky)).toBe(43)
    })

    it("seed() forces the next reserved nonce; peek() reports it", async () => {
        const m = new NonceManager()
        expect(m.peek(ADDR)).toBeUndefined()
        m.seed(ADDR, 77)
        expect(m.peek(ADDR)).toBe(77)
        expect(await m.reserve(ADDR, async () => 0)).toBe(77)
        expect(m.peek(ADDR)).toBe(78)
    })

    it("rejects an invalid seed instead of poisoning later reservations", async () => {
        const m = new NonceManager()
        await expect(m.reserve(ADDR, async () => NaN)).rejects.toThrow()
        await expect(m.reserve(ADDR, async () => -1)).rejects.toThrow()
        await expect(m.reserve(ADDR, async () => 3.5)).rejects.toThrow()
        // A valid seed still works afterwards (state not poisoned).
        expect(await m.reserve(ADDR, async () => 9)).toBe(9)
    })

    it("retries a seed invalidated by reset inside the same reservation, even when the reseed is the same nonce", async () => {
        const m = new NonceManager()
        let fetches = 0
        let started: () => void
        const startedP = new Promise<void>(r => (started = r))
        let releaseFirst: (v: number) => void
        const fetchNext = () => {
            fetches++
            if (fetches === 1) {
                started()
                return new Promise<number>(r => (releaseFirst = r))
            }
            // The reset asked for a fresh seed, and the chain still says 10.
            return Promise.resolve(10)
        }

        const inflight = m.reserve(ADDR, fetchNext)
        const queued = m.reserve(ADDR, fetchNext)
        await startedP
        m.reset(ADDR)
        releaseFirst!(10)

        // The stale 10 is not handed out uncached. The reservation caches
        // the reseed, so the caller waiting behind it cannot reuse 10.
        expect(await inflight).toBe(10)
        expect(await queued).toBe(11)
        expect(fetches).toBe(2)
        expect(await m.reserve(ADDR, async () => 10)).toBe(12)
    })

    it("uses the reseed after reset, not the seed the reset invalidated", async () => {
        const m = new NonceManager()
        let fetches = 0
        let started: () => void
        const startedP = new Promise<void>(r => (started = r))
        let releaseFirst: (v: number) => void
        const fetchNext = () => {
            fetches++
            if (fetches === 1) {
                started()
                return new Promise<number>(r => (releaseFirst = r))
            }
            return Promise.resolve(20)
        }

        const inflight = m.reserve(ADDR, fetchNext)
        await startedP
        m.reset(ADDR)
        releaseFirst!(10)

        expect(await inflight).toBe(20)
        expect(await m.reserve(ADDR, async () => 10)).toBe(21)
    })

    it("repeats an unknown-outcome nonce instead of allocating the next one", async () => {
        const m = new NonceManager()
        expect(await m.reserve(ADDR, async () => 10)).toBe(10)
        m.noteUnknown(ADDR, 10)

        expect(m.peek(ADDR)).toBe(10)
        expect(await m.reserve(ADDR, async () => 50)).toBe(10)
        expect(await m.reserve(ADDR, async () => 50)).toBe(10)

        m.accept(ADDR, 10)
        expect(await m.reserve(ADDR, async () => 50)).toBe(11)
    })

    it("reissues a refused nonce, then continues the sequence", async () => {
        const m = new NonceManager()
        expect(await m.reserve(ADDR, async () => 10)).toBe(10)
        m.release(ADDR, 10)

        expect(m.peek(ADDR)).toBe(10)
        expect(await m.reserve(ADDR, async () => 99)).toBe(10)
        expect(await m.reserve(ADDR, async () => 99)).toBe(11)
    })

    it("reissues a refused nonce without skipping one that is still in flight", async () => {
        const m = new NonceManager()
        expect(await m.reserve(ADDR, async () => 10)).toBe(10)
        expect(await m.reserve(ADDR, async () => 10)).toBe(11)
        m.release(ADDR, 10)

        expect(await m.reserve(ADDR, async () => 99)).toBe(10)
        expect(await m.reserve(ADDR, async () => 99)).toBe(12)
    })

    it("ignores an outcome for a nonce it did not issue", async () => {
        const m = new NonceManager()
        expect(await m.reserve(ADDR, async () => 10)).toBe(10)
        m.noteUnknown(ADDR, 3)
        m.release(ADDR, 3)
        expect(await m.reserve(ADDR, async () => 10)).toBe(11)
    })

    it("reset drops an outstanding nonce and reseeds", async () => {
        const m = new NonceManager()
        expect(await m.reserve(ADDR, async () => 10)).toBe(10)
        m.noteUnknown(ADDR, 10)
        m.reset(ADDR)
        expect(await m.reserve(ADDR, async () => 10)).toBe(10)
        expect(await m.reserve(ADDR, async () => 10)).toBe(11)
    })

    it("seed() overrides an outstanding nonce", async () => {
        const m = new NonceManager()
        expect(await m.reserve(ADDR, async () => 10)).toBe(10)
        m.noteUnknown(ADDR, 10)
        m.seed(ADDR, 40)
        expect(await m.reserve(ADDR, async () => 0)).toBe(40)
    })
})
