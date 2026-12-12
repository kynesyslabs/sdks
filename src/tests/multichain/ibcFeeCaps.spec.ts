/**
 * The IBC adapter signs the gas the RPC simulates only within its fee caps,
 * and simulates every transaction of a batch on its own. Offline: the
 * provider and signing client are stand-ins.
 */
import { afterEach, describe, expect, it, jest } from "@jest/globals"
import { SigningStargateClient, StargateClient } from "@cosmjs/stargate"

import { IBC, IBC_DEFAULT_MAX_GAS_LIMIT } from "@/multichain/core/ibc"
import { FeeCapError } from "@/multichain/core/chainErrors"

const RPC = "http://ibc.invalid"
const CHAIN = "theta-testnet-001"
// Any valid secp256k1 scalar; signing here is offline
const COSMOS_KEY = "11".repeat(32)
const RECEIVER = "cosmos1qypqxpq9qcrsszg2pvxq6rs0zqg3yyc5lzv7xu"

afterEach(() => {
    jest.restoreAllMocks()
})

/** A connected IBC whose RPC simulates the given gas, call by call. */
async function ibcSimulating(...gas: unknown[]) {
    jest.spyOn(StargateClient, "connect").mockResolvedValue(
        { getChainId: async () => CHAIN } as unknown as StargateClient,
    )
    const simulate = jest.fn(async () => gas.shift())
    const sign = jest.fn(async (..._args: unknown[]) => ({
        bodyBytes: new Uint8Array(),
        authInfoBytes: new Uint8Array(),
        signatures: [],
    }))
    jest.spyOn(SigningStargateClient, "connectWithSigner").mockResolvedValue({
        getChainId: async () => CHAIN,
        getAccount: async () => ({ accountNumber: 7, sequence: 3 }),
        simulate,
        sign,
    } as unknown as SigningStargateClient)
    const ibc = await IBC.createForChain(RPC, CHAIN)
    await ibc.connectWallet(COSMOS_KEY, { prefix: "cosmos", gasPrice: "0.025uatom" })
    return { ibc, simulate, sign }
}

const signedFee = (sign: jest.Mock, call: number) =>
    sign.mock.calls[call]?.[2] as { gas: string; amount: { amount: string }[] }

describe("IBC fee caps", () => {
    it("signs a simulated fee within the caps", async () => {
        const { ibc, sign } = await ibcSimulating(80_000)
        await ibc.preparePay(RECEIVER, "1", { denom: "uatom" })
        expect(signedFee(sign, 0).gas).toBe("160000")
    })

    it("refuses gas the RPC simulates over the default gas limit and signs nothing", async () => {
        const { ibc, sign } = await ibcSimulating(IBC_DEFAULT_MAX_GAS_LIMIT)
        await expect(ibc.preparePay(RECEIVER, "1", { denom: "uatom" })).rejects.toBeInstanceOf(FeeCapError)
        expect(sign).not.toHaveBeenCalled()
    })

    it("refuses a fee coin over a caller's total fee cap", async () => {
        const { ibc, sign } = await ibcSimulating(80_000)
        ibc.setFeeCaps({ maxTotalFee: 1_000n })
        // 160000 gas × 0.025 = 4000 uatom
        await expect(ibc.preparePay(RECEIVER, "1", { denom: "uatom" })).rejects.toThrow(/over the cap of 1000/)
        expect(sign).not.toHaveBeenCalled()
    })

    it("signs past the default only when the caller lifts the cap", async () => {
        const { ibc, sign } = await ibcSimulating(IBC_DEFAULT_MAX_GAS_LIMIT)
        ibc.setFeeCaps({ maxGasLimit: null })
        await ibc.preparePay(RECEIVER, "1", { denom: "uatom" })
        expect(sign).toHaveBeenCalledTimes(1)
    })

    it.each([[NaN], [-1], [0], [Infinity], ["80000"]])("refuses a simulated gas of %p", async gas => {
        const { ibc, sign } = await ibcSimulating(gas)
        await expect(ibc.preparePay(RECEIVER, "1", { denom: "uatom" })).rejects.toBeInstanceOf(FeeCapError)
        expect(sign).not.toHaveBeenCalled()
    })

    it("refuses a caller-built fee over the caps before signing any transaction of the batch", async () => {
        const { ibc, sign } = await ibcSimulating()
        const tx = (gas: string) => ({
            signerAddress: ibc.getAddress(),
            messages: [],
            fee: { amount: [{ denom: "uatom", amount: "1" }], gas },
            memo: "",
        })
        await expect(
            ibc.signTransactions([tx("100000"), tx(String(IBC_DEFAULT_MAX_GAS_LIMIT + 1))]),
        ).rejects.toBeInstanceOf(FeeCapError)
        expect(sign).not.toHaveBeenCalled()
    })

    it("simulates every transaction of a batch on its own", async () => {
        const { ibc, simulate, sign } = await ibcSimulating(80_000, 900_000)
        ibc.setFeeCaps({ maxGasLimit: 1_000_000 })
        // The second transaction's own gas (1.8M after the multiplier) is over the cap
        await expect(
            ibc.preparePays(
                [{ address: RECEIVER, amount: "1" }, { address: RECEIVER, amount: "2" }],
                { denom: "uatom" },
            ),
        ).rejects.toBeInstanceOf(FeeCapError)
        expect(simulate).toHaveBeenCalledTimes(2)
        expect(sign).not.toHaveBeenCalled()
    })

    it("gives each transaction of a batch its own simulated fee", async () => {
        const { ibc, sign } = await ibcSimulating(80_000, 120_000)
        await ibc.preparePays(
            [{ address: RECEIVER, amount: "1" }, { address: RECEIVER, amount: "2" }],
            { denom: "uatom" },
        )
        expect(signedFee(sign, 0).gas).toBe("160000")
        expect(signedFee(sign, 1).gas).toBe("240000")
    })
})
