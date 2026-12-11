/**
 * Aptos signs only for the chain id it expects: the network's fixed id, the
 * one the caller named, and on devnet or a custom network never the id of
 * mainnet or testnet, whatever the RPC reports. Offline: the transactions are
 * built from fixed fields, no RPC is asked.
 */
import {
    Account,
    AccountAddress,
    ChainId,
    Network,
    RawTransaction,
    SimpleTransaction,
    TransactionPayloadEntryFunction,
    EntryFunction,
} from "@aptos-labs/ts-sdk"

import { APTOS } from "@/multichain/core/aptos"
import { ChainIdMismatchError } from "@/multichain/core/chainErrors"

/** A transfer-shaped transaction as the SDK builds it when the RPC reports `chainId`. */
function transactionOn(chainId: number, sender: AccountAddress): SimpleTransaction {
    const payload = new TransactionPayloadEntryFunction(
        EntryFunction.build("0x1::aptos_account", "transfer", [], [AccountAddress.ONE]),
    )
    const raw = new RawTransaction(sender, 0n, payload, 2000n, 100n, 4_000_000_000n, new ChainId(chainId))
    return new SimpleTransaction(raw)
}

function chainOn(network: Network, expectedChainId?: number) {
    const chain = new APTOS("", network, expectedChainId)
    chain.account = Account.generate()
    return chain
}

describe("Aptos signing chain id", () => {
    it("signs on devnet for the devnet id the RPC reports", async () => {
        const chain = chainOn(Network.DEVNET)
        await expect(chain.signTransaction(transactionOn(206, chain.account!.accountAddress))).resolves.toMatch(/^0x?[0-9a-f]+$/)
    })

    it.each([1, 2])("refuses on devnet when the RPC reports the public chain id %i", async chainId => {
        const chain = chainOn(Network.DEVNET)
        await expect(chain.signTransaction(transactionOn(chainId, chain.account!.accountAddress))).rejects.toThrow(ChainIdMismatchError)
    })

    it("refuses on a custom network when the RPC reports mainnet's id", async () => {
        const chain = chainOn(Network.CUSTOM)
        await expect(chain.signTransaction(transactionOn(1, chain.account!.accountAddress))).rejects.toThrow(ChainIdMismatchError)
    })

    it("signs only for the id the caller named", async () => {
        const chain = chainOn(Network.DEVNET, 206)
        const sender = chain.account!.accountAddress
        await expect(chain.signTransaction(transactionOn(206, sender))).resolves.toBeDefined()
        await expect(chain.signTransaction(transactionOn(207, sender))).rejects.toThrow(ChainIdMismatchError)
    })

    it("signs on testnet only for testnet's fixed id", async () => {
        const chain = chainOn(Network.TESTNET)
        const sender = chain.account!.accountAddress
        await expect(chain.signTransaction(transactionOn(2, sender))).resolves.toBeDefined()
        await expect(chain.signTransaction(transactionOn(1, sender))).rejects.toThrow(ChainIdMismatchError)
    })

    it("signs on mainnet for mainnet's id", async () => {
        const chain = chainOn(Network.MAINNET)
        await expect(chain.signTransaction(transactionOn(1, chain.account!.accountAddress))).resolves.toBeDefined()
    })

    it("refuses a batch with one transaction for a public chain", async () => {
        const chain = chainOn(Network.DEVNET)
        const sender = chain.account!.accountAddress
        await expect(chain.signTransactions([transactionOn(206, sender), transactionOn(1, sender)])).rejects.toThrow(ChainIdMismatchError)
    })

    it("drops the named id when the network changes", async () => {
        const chain = chainOn(Network.DEVNET, 206)
        const sender = chain.account!.accountAddress
        chain.setNetwork(Network.TESTNET)
        await expect(chain.signTransaction(transactionOn(2, sender))).resolves.toBeDefined()
        await expect(chain.signTransaction(transactionOn(206, sender))).rejects.toThrow(ChainIdMismatchError)
        chain.setNetwork(Network.CUSTOM, 207)
        await expect(chain.signTransaction(transactionOn(207, sender))).resolves.toBeDefined()
    })
})
