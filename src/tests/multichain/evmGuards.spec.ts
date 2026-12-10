/**
 * The EVM adapter signs with the chain id the caller named and within fee
 * caps, whatever the RPC reports. Offline: the provider is a stand-in.
 */
import { Transaction, Wallet } from "ethers"
import { EVM, EVM_DEFAULT_MAX_FEE_PER_GAS, EVM_DEFAULT_MAX_PRIORITY_FEE_PER_GAS } from "@/multichain/core/evm"
import { ChainIdMismatchError, FeeCapError } from "@/multichain/core/chainErrors"

const GWEI = 10n ** 9n

function evmOn(reportedChainId: bigint, fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }, pinned?: number) {
    const evm = new EVM("", pinned)
    ;(evm as any).provider = {
        getNetwork: async () => ({ chainId: reportedChainId }),
        getFeeData: async () => ({ ...fees, gasPrice: null }),
        getTransactionCount: async () => 0,
    }
    evm.wallet = Wallet.createRandom() as unknown as Wallet
    return evm
}

const NORMAL = { maxFeePerGas: 30n * GWEI, maxPriorityFeePerGas: 2n * GWEI }
const TO = "0x" + "ab".repeat(20)

describe("EVM chain id", () => {
    it("refuses to sign when the RPC reports another chain than the one named", async () => {
        const evm = evmOn(1n, NORMAL, 11155111)
        expect(await evm.connect()).toBe(false)
        expect(evm.chainId).toBe(11155111)
        await expect(evm.preparePay(TO, "0.5")).rejects.toBeInstanceOf(ChainIdMismatchError)
    })

    it("refuses as well when the chain is named at connect", async () => {
        const evm = evmOn(1n, NORMAL)
        expect(await evm.connect(11155111)).toBe(false)
        await expect(evm.preparePay(TO, "0.5")).rejects.toBeInstanceOf(ChainIdMismatchError)
    })

    it("signs for the named chain when the RPC agrees", async () => {
        const evm = evmOn(11155111n, NORMAL, 11155111)
        expect(await evm.connect()).toBe(true)
        const tx = Transaction.from(await evm.preparePay(TO, "0.5"))
        expect(tx.chainId).toBe(11155111n)
    })

    it("takes the RPC's chain when none was named", async () => {
        const evm = evmOn(10n, NORMAL)
        expect(await evm.connect()).toBe(true)
        expect(Transaction.from(await evm.preparePay(TO, "0.5")).chainId).toBe(10n)
    })
})

describe("EVM fee caps", () => {
    it("refuses a fee per gas over the default cap", async () => {
        const evm = evmOn(1n, { maxFeePerGas: EVM_DEFAULT_MAX_FEE_PER_GAS + 1n, maxPriorityFeePerGas: GWEI })
        await evm.connect()
        await expect(evm.preparePay(TO, "0.01")).rejects.toBeInstanceOf(FeeCapError)
    })

    it("refuses a total fee over the cap the caller set", async () => {
        const evm = evmOn(1n, NORMAL)
        await evm.connect()
        evm.setFeeCaps({ maxTotalFee: 21_000n * 30n * GWEI - 1n })
        await expect(evm.preparePay(TO, "0.01")).rejects.toBeInstanceOf(FeeCapError)
    })

    it("refuses a priority fee over the default cap, though the fee per gas is under its own", async () => {
        const tip = EVM_DEFAULT_MAX_PRIORITY_FEE_PER_GAS + 1n
        const evm = evmOn(1n, { maxFeePerGas: tip, maxPriorityFeePerGas: tip })
        await evm.connect()
        await expect(evm.preparePay(TO, "0.01")).rejects.toThrow(/priority fee per gas/)
    })

    it("refuses a priority fee above the fee per gas", async () => {
        const evm = evmOn(1n, { maxFeePerGas: 30n * GWEI, maxPriorityFeePerGas: 31n * GWEI })
        await evm.connect()
        await expect(evm.preparePay(TO, "0.01")).rejects.toBeInstanceOf(FeeCapError)
    })

    it("signs an ordinary fee, and any fee once the caller lifts the caps", async () => {
        const evm = evmOn(1n, NORMAL)
        await evm.connect()
        expect(Transaction.from(await evm.preparePay(TO, "0.01")).maxFeePerGas).toBe(30n * GWEI)

        const high = evmOn(1n, { maxFeePerGas: 50_000n * GWEI, maxPriorityFeePerGas: GWEI })
        await high.connect()
        high.setFeeCaps({ maxFeePerGas: null, maxTotalFee: null, maxPriorityFeePerGas: null })
        expect(Transaction.from(await high.preparePay(TO, "0.01")).maxFeePerGas).toBe(50_000n * GWEI)
    })
})

describe("EVM transactions the caller builds", () => {
    const pinned = async () => {
        const evm = evmOn(1n, NORMAL, 1)
        await evm.connect()
        return evm
    }
    const raw = (over: Record<string, unknown>) => ({ to: TO, value: 1n, gasLimit: 21_000n, maxFeePerGas: 30n * GWEI, maxPriorityFeePerGas: GWEI, type: 2, ...over })

    it("are refused when they name another chain than the pin", async () => {
        const evm = await pinned()
        await expect(evm.signTransactions([raw({ chainId: 137 })])).rejects.toBeInstanceOf(ChainIdMismatchError)
    })

    it("get the pinned chain when they name none", async () => {
        const evm = await pinned()
        const [signed] = await evm.signTransactions([raw({})])
        expect(Transaction.from(signed).chainId).toBe(1n)
    })

    it("are refused over the fee caps", async () => {
        const evm = await pinned()
        await expect(evm.signTransactions([raw({ chainId: 1, maxFeePerGas: EVM_DEFAULT_MAX_FEE_PER_GAS + 1n })])).rejects.toBeInstanceOf(FeeCapError)
    })

    it("count the blob fee of a blob transaction against the caps", async () => {
        const evm = await pinned()
        const blob = (maxFeePerBlobGas: bigint, blobs = 1) =>
            raw({ chainId: 1, type: 3, maxFeePerBlobGas, blobVersionedHashes: Array(blobs).fill("0x01" + "00".repeat(31)) })

        // Over the cap per gas, on blob gas alone.
        expect(() => (evm as any).assertSignable(blob(EVM_DEFAULT_MAX_FEE_PER_GAS + 1n))).toThrow(FeeCapError)
        // Under it per gas, but 4 blobs at 1000 gwei pay about 0.52 in all.
        expect(() => (evm as any).assertSignable(blob(1_000n * GWEI, 4))).toThrow(/over the cap of 500000000000000000 wei/)
        // An ordinary blob fee passes.
        expect(() => (evm as any).assertSignable(blob(10n * GWEI, 6))).not.toThrow()
    })
})

describe("an EVM instance with no chain named", () => {
    it("warns once that it signs for whatever chain the RPC reports", async () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
        try {
            const evm = evmOn(5n, NORMAL)
            await evm.connect()
            await evm.preparePay(TO, "0.01")
            await evm.preparePay(TO, "0.01")
            const unpinned = warn.mock.calls.filter(call => String(call[0]).includes("no chain id was named"))
            expect(unpinned).toHaveLength(1)
        } finally {
            warn.mockRestore()
        }
    })
})

// The adapter loads the whole core barrel; TON is not under test here.
jest.mock("@/multichain/core/ton", () => ({ TON: class {} }))

describe("the local EVM adapter's sendTransaction", () => {
    it("checks the filled-in transaction before signing it", async () => {
        const { EVM: LocalEVM } = await import("@/multichain/localsdk/evm")
        const evm = new LocalEVM("", 1)
        const broadcast = jest.fn()
        ;(evm as any).provider = { getNetwork: async () => ({ chainId: 1n }), broadcastTransaction: broadcast }
        await evm.connect()
        evm.wallet = {
            populateTransaction: async (tx: object) => ({ ...tx, chainId: 1n, gasLimit: 21_000n, maxFeePerGas: EVM_DEFAULT_MAX_FEE_PER_GAS * 2n }),
            signTransaction: jest.fn(),
        } as any
        await expect(evm.sendTransaction({ to: TO, value: 1n })).rejects.toBeInstanceOf(FeeCapError)
        expect((evm.wallet as any).signTransaction).not.toHaveBeenCalled()
        expect(broadcast).not.toHaveBeenCalled()
    })
})
