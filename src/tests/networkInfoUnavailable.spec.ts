import { Demos } from "@/websdk"
import { NetworkInfoUnavailableError, SubDemPrecisionError } from "@/denomination"
import type { NetworkInfo } from "@/denomination/networkInfo"

// A node that never answers getNetworkInfo (down or rate-limiting the client)
// must not be taken for a pre-fork node: that produced a misleading
// SubDemPrecisionError on every send for as long as the limit lasted.

const postFork: NetworkInfo = {
    forks: { osDenomination: { activationHeight: 0, activated: true, currentHeight: 10 } },
    chainId: 1,
}

function demosAnswering(answer: () => NetworkInfo | null): Demos {
    const demos = new Demos()
    ;(demos as any).rpc_url = "http://node-a"
    ;(demos as any).nodeCall = async (message: string) =>
        message === "getNetworkInfo" ? answer() : null
    return demos
}

describe("network info unavailable", () => {
    beforeEach(() => jest.spyOn(console, "warn").mockImplementation(() => undefined))
    afterEach(() => jest.restoreAllMocks())

    test("fork checks throw NetworkInfoUnavailableError, naming the RPC", async () => {
        const demos = demosAnswering(() => null)
        const err = await (demos as any)._isPostForkCached().catch((e: unknown) => e)
        expect(err).toBeInstanceOf(NetworkInfoUnavailableError)
        expect(err.rpcUrl).toBe("http://node-a")
        await expect((demos as any)._isSignatureDomainActiveCached()).rejects.toBeInstanceOf(
            NetworkInfoUnavailableError,
        )
    })

    test("a sub-DEM amount is not reported as a pre-fork precision problem", async () => {
        const demos = demosAnswering(() => null)
        const err = await (demos as any)._assertAmountAcceptableOnTargetNode(1_000_000n).catch((e: unknown) => e)
        expect(err).toBeInstanceOf(NetworkInfoUnavailableError)
        expect(err).not.toBeInstanceOf(SubDemPrecisionError)
    })

    test("recovers once the node answers again after the failure TTL", async () => {
        let answer: NetworkInfo | null = null
        const demos = demosAnswering(() => answer)
        await expect((demos as any)._isPostForkCached()).rejects.toBeInstanceOf(NetworkInfoUnavailableError)
        answer = postFork
        ;(demos as any)._cachedNetworkInfoFailedAt = Date.now() - 60_000
        expect(await (demos as any)._isPostForkCached()).toBe(true)
    })

    test("a failed refresh keeps the last answer instead of throwing", async () => {
        let answer: NetworkInfo | null = postFork
        const demos = demosAnswering(() => answer)
        expect(await (demos as any)._isPostForkCached()).toBe(true)
        answer = null
        ;(demos as any)._cachedNetworkInfoAt = 0
        ;(demos as any)._cachedNetworkInfo = { ...postFork, forks: { ...postFork.forks, signatureDomain: { activationHeight: 99, activated: false, currentHeight: 10 } } }
        expect(await (demos as any)._isPostForkCached()).toBe(true)
    })

    test("auto-nonce does not spend a nonce on a send the node's silence refused", async () => {
        let answer: NetworkInfo | null = null
        const demos = new Demos()
        ;(demos as any).rpc_url = "http://node-a"
        ;(demos as any).nodeCall = async (message: string) =>
            message === "getNetworkInfo"
                ? answer
                : message === "getLastBlockNumber"
                  ? 100
                  : message === "getAddressNonce"
                    ? 3
                    : null
        await demos.connectWallet(demos.newMnemonic())
        demos.enableAutoNonce()

        await expect(demos.pay("0x" + "ab".repeat(32), 1_000_000_000n)).rejects.toBeInstanceOf(
            NetworkInfoUnavailableError,
        )
        answer = postFork
        ;(demos as any)._cachedNetworkInfoFailedAt = Date.now() - 60_000
        const tx = await demos.pay("0x" + "ab".repeat(32), 1_000_000_000n)
        expect(tx.content.nonce).toBe(4)
    })
})
