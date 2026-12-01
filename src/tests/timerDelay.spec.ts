import { D402Client } from "@/d402/client/D402Client"
import { EVM } from "@/multichain/core/evm"
import { assertTimerDelay, MAX_TIMER_DELAY_MS, sleep } from "@/utils"

const HASH = "ab".repeat(32)

describe("timer delays", () => {
    const illegal = [Number.NaN, 0, -1, Number.POSITIVE_INFINITY, 2 ** 31]

    describe("assertTimerDelay and sleep", () => {
        it.each(illegal)("rejects %p before scheduling a timer", async (delay) => {
            const scheduled = jest.spyOn(global, "setTimeout")
            try {
                expect(() => assertTimerDelay(delay)).toThrow(RangeError)
                await expect(sleep(delay)).rejects.toThrow(RangeError)
                expect(scheduled).not.toHaveBeenCalled()
            } finally {
                scheduled.mockRestore()
            }
        })

        it("accepts the inclusive 1 ms and 2^31-1 bounds", () => {
            expect(assertTimerDelay(1)).toBe(1)
            expect(assertTimerDelay(MAX_TIMER_DELAY_MS)).toBe(MAX_TIMER_DELAY_MS)
        })

        it("passes a legal delay through to setTimeout", async () => {
            const scheduled = jest.spyOn(global, "setTimeout")
            try {
                await sleep(5)
                expect(scheduled).toHaveBeenCalledWith(expect.any(Function), 5)
            } finally {
                scheduled.mockRestore()
            }
        })
    })

    describe("D402Client.waitForSettlement", () => {
        function settlementClient() {
            const getTxByHash = jest.fn()
            const client = new D402Client({ getTxByHash } as any)
            return { client, getTxByHash }
        }

        it.each(illegal)("rejects timeoutMs %p before asking the node", async (timeoutMs) => {
            const { client, getTxByHash } = settlementClient()

            await expect(
                client.waitForSettlement(HASH, { timeoutMs, pollIntervalMs: 5 }),
            ).rejects.toThrow(/timeoutMs/)

            expect(getTxByHash).not.toHaveBeenCalled()
        })

        it.each(illegal)("rejects pollIntervalMs %p before asking the node", async (pollIntervalMs) => {
            const { client, getTxByHash } = settlementClient()
            const scheduled = jest.spyOn(global, "setTimeout")
            try {
                await expect(
                    client.waitForSettlement(HASH, { timeoutMs: 50, pollIntervalMs }),
                ).rejects.toThrow(/pollIntervalMs/)
                expect(getTxByHash).not.toHaveBeenCalled()
                expect(scheduled).not.toHaveBeenCalled()
            } finally {
                scheduled.mockRestore()
            }
        })

        it("polls with the supplied legal interval", async () => {
            const { client, getTxByHash } = settlementClient()
            getTxByHash
                .mockResolvedValueOnce(null)
                .mockResolvedValueOnce({
                    hash: HASH,
                    blockNumber: 4,
                    status: "confirmed",
                })
            const scheduled = jest.spyOn(global, "setTimeout")
            try {
                await expect(
                    client.waitForSettlement(HASH, { timeoutMs: 1_000, pollIntervalMs: 1 }),
                ).resolves.toMatchObject({ success: true, blockNumber: 4 })
                expect(scheduled).toHaveBeenCalledWith(expect.any(Function), 1)
            } finally {
                scheduled.mockRestore()
            }
        })
    })

    describe("EVM.listenForEvent", () => {
        const contract = "0x" + "11".repeat(20)

        it("rejects a timeout Node would collapse to about 1 ms", async () => {
            const evm = new EVM("")
            const scheduled = jest.spyOn(global, "setTimeout")
            try {
                await expect(
                    evm.listenForEvent(contract, [], "Transfer", Number.POSITIVE_INFINITY),
                ).rejects.toThrow(/timeout/)
                expect(scheduled).not.toHaveBeenCalled()
            } finally {
                scheduled.mockRestore()
            }
        })

        it("still reports a missing provider when the timeout is legal", async () => {
            const evm = new EVM("")

            await expect(evm.listenForEvent(contract, [], "Transfer", 5)).rejects.toThrow(
                "Provider not connected",
            )
            await expect(
                evm.listenForEvent(contract, [], "Transfer", MAX_TIMER_DELAY_MS),
            ).rejects.toThrow("Provider not connected")
        })
    })
})
