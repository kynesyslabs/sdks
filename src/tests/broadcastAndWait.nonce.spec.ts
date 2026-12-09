import { Demos, DemosTransactions } from "@/websdk"
import { BroadcastFailedError } from "@/websdk/BroadcastFailedError"
import { BroadcastTimeoutError } from "@/websdk/BroadcastTimeoutError"
import {
    BroadcastOutcomeUnknownError,
    TransportError,
} from "@/websdk/TransportError"
import { useLegacyNetwork } from "./legacyNetwork"

// The validity data is a node response, not something the SDK builds, so a
// fixture is the honest shape to drive these tests with.
const TX_HASH = "a".repeat(64)

function validityData(hash: string = TX_HASH) {
    return {
        response: {
            data: {
                valid: true,
                message: "",
                transaction: { hash },
            },
        },
    } as any
}

/**
 * Stands in for a Demos instance: `broadcast` goes through `call("execute", ...)`
 * and every status poll through `call("nodeCall", "getTransactionStatus", ...)`.
 */
function mockDemos(statuses: Array<Record<string, unknown>>) {
    const calls: string[] = []
    const demos = {
        call: jest.fn(async (method: string, message: string) => {
            calls.push(`${method}:${message}`)
            if (method === "execute") return { result: 200, response: "ok" }
            return statuses.shift() ?? { state: "pending" }
        }),
    } as any
    return { demos, calls }
}

describe("broadcastAndWait returns the transaction hash", () => {
    it("reports the hash alongside the included status", async () => {
        const { demos } = mockDemos([{ state: "included", blockNumber: 42 }])

        const res = await DemosTransactions.broadcastAndWait(
            validityData(),
            demos,
            { pollIntervalMs: 1 },
        )

        expect(res.hash).toBe(TX_HASH)
        expect(res.status).toEqual({ state: "included", blockNumber: 42 })
        expect(res.broadcast).toEqual({ result: 200, response: "ok" })
    })

    it("reports the hash on a failed transaction too", async () => {
        const { demos } = mockDemos([{ state: "failed" }])

        const res = await DemosTransactions.broadcastAndWait(
            validityData(),
            demos,
            { pollIntervalMs: 1 },
        )

        expect(res.hash).toBe(TX_HASH)
        expect(res.status.state).toBe("failed")
    })

    it("returns the hash the status polls ran against", async () => {
        const nodeHash = "b".repeat(64)
        const { demos } = mockDemos([{ state: "included" }])

        const res = await DemosTransactions.broadcastAndWait(
            validityData(nodeHash),
            demos,
            { pollIntervalMs: 1 },
        )

        expect(res.hash).toBe(nodeHash)
        expect(demos.call).toHaveBeenCalledWith(
            "nodeCall",
            "getTransactionStatus",
            { hash: nodeHash },
        )
    })

    it("still carries the hash on a timeout instead of returning one", async () => {
        const { demos } = mockDemos([])

        await expect(
            DemosTransactions.broadcastAndWait(validityData(), demos, {
                timeoutMs: 5,
                pollIntervalMs: 1,
            }),
        ).rejects.toMatchObject({ txHash: TX_HASH })
    })

    it("rejects when the validity data carries no hash", async () => {
        const { demos } = mockDemos([{ state: "included" }])
        const missing = validityData()
        delete missing.response.data.transaction.hash

        await expect(
            DemosTransactions.broadcastAndWait(missing, demos, {
                pollIntervalMs: 1,
            }),
        ).rejects.toThrow()
    })
})

const ADDR = "0x" + "ab".repeat(32)

function failureEnvelope(response: unknown) {
    return { result: 500, response, require_reply: false, extra: null }
}

function validityWith(nonce: number, hash = "c".repeat(64)) {
    return {
        response: {
            data: {
                valid: true,
                message: "",
                transaction: {
                    hash,
                    content: {
                        nonce,
                        from_ed25519_address: ADDR,
                    },
                },
            },
        },
    } as any
}

async function sequencingDemos() {
    const demos = new Demos()
    ;(demos as any).rpc_url = "http://node.test"
    useLegacyNetwork(demos)
    jest.spyOn(demos, "getAddressNonce").mockResolvedValue(9)
    demos.enableAutoNonce()
    const reserve = demos._nonceReserver(ADDR)!
    // Confirmed nonce 9, so the first reservation is 10.
    expect(await reserve()).toBe(10)
    return { demos, reserve }
}

describe("broadcastAndWait fail-fast classification", () => {
    it("reads ECONNREFUSED from error.cause and does not poll", async () => {
        const cause = Object.assign(new Error("connect ECONNREFUSED"), {
            code: "ECONNREFUSED",
        })
        const wrapped = new TransportError("post failed", { cause, attempts: 1 })
        const demos = {
            call: jest.fn(async (method: string) => {
                if (method === "execute") return failureEnvelope(wrapped)
                return { state: "included", blockNumber: 1 }
            }),
        }

        await expect(
            DemosTransactions.broadcastAndWait(validityData(), demos as any, {
                failFastOnBroadcastError: true,
                pollIntervalMs: 1,
                timeoutMs: 30,
            }),
        ).rejects.toBeInstanceOf(BroadcastFailedError)
        expect(demos.call).toHaveBeenCalledTimes(1)
    })

    it("still reads a code carried directly on the error", async () => {
        const cause = Object.assign(new Error("connect ECONNREFUSED"), {
            code: "ECONNREFUSED",
        })
        const demos = {
            call: jest.fn(async (method: string) => {
                if (method === "execute") return failureEnvelope(cause)
                return { state: "included" }
            }),
        }

        await expect(
            DemosTransactions.broadcastAndWait(validityData(), demos as any, {
                failFastOnBroadcastError: true,
                pollIntervalMs: 1,
            }),
        ).rejects.toBeInstanceOf(BroadcastFailedError)
        expect(demos.call).toHaveBeenCalledTimes(1)
    })

    it.each(["ECONNRESET", "ETIMEDOUT"])(
        "does not treat %s as never sent, even from error.cause",
        async code => {
            const cause = Object.assign(new Error(code), { code })
            const wrapped = new BroadcastOutcomeUnknownError(TX_HASH, cause)
            const demos = {
                call: jest.fn(async (method: string) => {
                    if (method === "execute") return failureEnvelope(wrapped)
                    return { state: "included", blockNumber: 3 }
                }),
            }

            const res = await DemosTransactions.broadcastAndWait(
                validityData(),
                demos as any,
                { failFastOnBroadcastError: true, pollIntervalMs: 1 },
            )

            expect(res.status).toEqual({ state: "included", blockNumber: 3 })
            expect(demos.call).toHaveBeenCalledWith(
                "nodeCall",
                "getTransactionStatus",
                { hash: TX_HASH },
            )
        },
    )

    it("treats an HTTP 4xx on error.cause as a refusal and does not poll", async () => {
        const cause = Object.assign(new Error("bad request"), {
            code: "ERR_BAD_REQUEST",
            response: { status: 400 },
        })
        const wrapped = new TransportError("post failed", { cause, attempts: 1 })
        const demos = {
            call: jest.fn(async () => failureEnvelope(wrapped)),
        }

        await expect(
            DemosTransactions.broadcastAndWait(validityData(), demos as any, {
                failFastOnBroadcastError: true,
                pollIntervalMs: 1,
                timeoutMs: 30,
            }),
        ).rejects.toThrow(/node refused the transaction/)
        expect(demos.call).toHaveBeenCalledTimes(1)
    })

    it("throws a 4xx refusal before polling", async () => {
        const demos = {
            call: jest.fn(async (method: string) => {
                if (method === "execute") {
                    return {
                        result: 400,
                        response: "nonce mismatch",
                        require_reply: false,
                        extra: null,
                    }
                }
                return { state: "included" }
            }),
        }

        await expect(
            DemosTransactions.broadcastAndWait(validityData(), demos as any, {
                pollIntervalMs: 1,
                timeoutMs: 30,
            }),
        ).rejects.toThrow(/node refused the transaction/)
        expect(demos.call).toHaveBeenCalledTimes(1)
    })
})

describe("broadcast nonce accounting", () => {
    it("repeats the nonce after a lost ack instead of allocating the next one", async () => {
        const { demos, reserve } = await sequencingDemos()
        const lost = new BroadcastOutcomeUnknownError(
            "c".repeat(64),
            Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
        )
        ;(jest.spyOn(demos, "call") as any).mockImplementation(async (method: string) => {
            if (method === "execute") return failureEnvelope(lost)
            return { state: "pending" }
        })

        await expect(
            DemosTransactions.broadcastAndWait(validityWith(10), demos, {
                timeoutMs: 15,
                pollIntervalMs: 1,
                failFastOnBroadcastError: true,
            }),
        ).rejects.toBeInstanceOf(BroadcastTimeoutError)

        expect(await reserve()).toBe(10)
        expect(await reserve()).toBe(10)
    })

    it("releases the nonce after a definitive 4xx refusal", async () => {
        const { demos, reserve } = await sequencingDemos()
        jest.spyOn(demos, "call").mockResolvedValue({
            result: 400,
            response: "nonce mismatch",
            require_reply: false,
            extra: null,
        })

        await expect(
            DemosTransactions.broadcastAndWait(validityWith(10), demos, {
                pollIntervalMs: 1,
            }),
        ).rejects.toThrow(/node refused/)

        expect(await reserve()).toBe(10)
        expect(await reserve()).toBe(11)
    })

    it("does not release the nonce when fail-fast proves the request was never sent", async () => {
        const { demos, reserve } = await sequencingDemos()
        const cause = Object.assign(new Error("connect ECONNREFUSED"), {
            code: "ECONNREFUSED",
        })
        const wrapped = new TransportError("post failed", { cause, attempts: 1 })
        jest.spyOn(demos, "call").mockResolvedValue(failureEnvelope(wrapped))

        await expect(
            DemosTransactions.broadcastAndWait(validityWith(10), demos, {
                failFastOnBroadcastError: true,
                pollIntervalMs: 1,
            }),
        ).rejects.toBeInstanceOf(BroadcastFailedError)

        // Not a 4xx refusal, so the nonce stays outstanding and a retry
        // cannot move on to 11 while this submission is unresolved.
        expect(await reserve()).toBe(10)
        expect(await reserve()).toBe(10)
    })

    it("clears the outstanding nonce once the lost broadcast is observed on chain", async () => {
        const { demos, reserve } = await sequencingDemos()
        const lost = new BroadcastOutcomeUnknownError(
            "c".repeat(64),
            Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
        )
        ;(jest.spyOn(demos, "call") as any).mockImplementation(async (method: string) => {
            if (method === "execute") return failureEnvelope(lost)
            return { state: "included", blockNumber: 8 }
        })

        const res = await DemosTransactions.broadcastAndWait(
            validityWith(10),
            demos,
            { failFastOnBroadcastError: true, pollIntervalMs: 1 },
        )

        expect(res.status).toEqual({ state: "included", blockNumber: 8 })
        expect(await reserve()).toBe(11)
    })

    it("accounts a settled L2PS refusal on the subnet counter", async () => {
        const { demos } = await sequencingDemos()
        jest.spyOn(demos, "getL2PSNonce").mockResolvedValue(4)
        const subnet = demos._l2psNonceReserver(ADDR, "subnet-1")!
        const l1 = demos._nonceReserver(ADDR)!
        expect(await subnet()).toBe(5)
        expect(await l1()).toBe(11)

        jest.spyOn(demos, "call").mockResolvedValue({
            result: 400,
            response: "refused",
            require_reply: false,
            extra: null,
        })
        const validity = {
            response: {
                data: {
                    valid: true,
                    transaction: {
                        hash: "d".repeat(64),
                        content: {
                            nonce: 5,
                            from_ed25519_address: ADDR,
                            data: [
                                "native",
                                { l2ps_uid: "subnet-1", settlement: { fee: "1" } },
                            ],
                        },
                    },
                },
            },
        }

        await expect(
            DemosTransactions.broadcast(validity as any, demos),
        ).resolves.toMatchObject({ result: 400 })

        expect(await subnet()).toBe(5)
        expect(await l1()).toBe(12)
    })
})

describe("BroadcastTimeoutError", () => {
    it("keeps the hash reachable for a caller resuming the poll", () => {
        const error = new BroadcastTimeoutError({
            txHash: TX_HASH,
            lastSeenState: "pending",
            elapsedMs: 100,
        })

        expect(error.txHash).toBe(TX_HASH)
    })
})
