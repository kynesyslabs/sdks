import { Demos, DemosTransactions } from "@/websdk"
import { NetworkFeeUnavailableError } from "@/denomination"

// Under gasFeeSeparation the node refuses any transaction_fee but its own.
// When the fee cannot be read, sign() must refuse instead of stamping the fee
// it derives from the edits (the 1 DEM gas), which the node would refuse.

const MNEMONIC = "test test test test test test test test test test test junk"
const TO = "0x" + "b".repeat(64)

async function demosSeeing(opts: { feeSeparation: boolean; params: unknown }) {
    const demos = new Demos()
    jest.spyOn(demos, "getNetworkInfo").mockResolvedValue({
        forks: {
            osDenomination: { activated: true, activationHeight: 0, currentHeight: 10 },
            ...(opts.feeSeparation
                ? { gasFeeSeparation: { activated: true, activationHeight: 0, currentHeight: 10 } }
                : {}),
        },
    } as never)
    jest.spyOn(demos, "getAddressNonce").mockResolvedValue(7)
    jest.spyOn(demos, "getLastBlockNumber").mockResolvedValue(100)
    ;(demos as any)._getNetworkParametersCached = async () => opts.params
    await demos.connectWallet(MNEMONIC, { algorithm: "ed25519" })
    return demos
}

afterEach(() => jest.restoreAllMocks())

describe("sign() and the network fee", () => {
    it("stamps the node's fee when it can read it", async () => {
        const demos = await demosSeeing({ feeSeparation: true, params: { networkFee: 1, rpcFee: 1 } })
        const tx = await DemosTransactions.pay(TO, 5, demos)
        const fee = tx.content.transaction_fee
        expect(String(fee.network_fee)).toBe("1000000000")
        expect(String(fee.rpc_fee)).toBe("1000000000")
    })

    it("refuses to sign under gasFeeSeparation when the fee cannot be read", async () => {
        const demos = await demosSeeing({ feeSeparation: true, params: null })
        await expect(DemosTransactions.pay(TO, 5, demos)).rejects.toBeInstanceOf(
            NetworkFeeUnavailableError,
        )
    })

    it("still derives the fee from the edits on a network without the fork", async () => {
        const demos = await demosSeeing({ feeSeparation: false, params: null })
        const tx = await DemosTransactions.pay(TO, 5, demos)
        const fee = tx.content.transaction_fee
        expect(String(fee.network_fee)).toBe("1000000000")
        expect(String(fee.rpc_fee)).toBe("0")
    })
})

describe("auto nonces and the network fee", () => {
    it("reserves no nonce when the fee cannot be read, so the retry takes the same one", async () => {
        const params: { now: unknown } = { now: null }
        const demos = await demosSeeing({ feeSeparation: true, params: null })
        ;(demos as any)._getNetworkParametersCached = async () => params.now
        demos.enableAutoNonce()

        await expect(DemosTransactions.pay(TO, 5, demos)).rejects.toBeInstanceOf(
            NetworkFeeUnavailableError,
        )
        params.now = { networkFee: 1, rpcFee: 1 }
        const tx = await DemosTransactions.pay(TO, 5, demos)

        expect(tx.content.nonce).toBe(8)
    })
})

describe("a cached answer that predates gasFeeSeparation", () => {
    it("is fetched again, so the SDK sees the fork once the node reports it", async () => {
        const demos = new Demos()
        ;(demos as any).rpc_url = "http://node.test"
        const active = { activated: true, activationHeight: 0, currentHeight: 10 }
        const before = {
            osDenomination: active,
            signatureDomain: active,
            tlsnProofEnforcement: active,
            tlsnVerified: active,
            keylessWeb2Identity: active,
            nftValidatorGating: active,
        }
        const answers = [{ chainId: 1, forks: before }, { chainId: 1, forks: { ...before, gasFeeSeparation: active } }]
        const call = jest.spyOn(demos, "nodeCall").mockImplementation(async () => answers.shift() as never)
        ;(demos as any)._cachedNetworkInfoAt = 0

        await demos.getNetworkInfo()
        jest.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000)
        const info = await demos.getNetworkInfo()

        expect(call).toHaveBeenCalledTimes(2)
        expect(info?.forks?.gasFeeSeparation?.activated).toBe(true)
    })
})
