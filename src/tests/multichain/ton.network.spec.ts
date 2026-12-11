/**
 * A TON wallet signs for the network the caller named: its address and every
 * transfer carry that network's global id, so a testnet transfer is not valid
 * on mainnet. Without a named network no wallet is connected. Offline.
 */
import { SendMode, internal, toNano } from "@ton/ton"
import { mnemonicNew } from "@ton/crypto"

import { TON, TON_NETWORK_GLOBAL_ID } from "@/multichain/core/ton"
import { UnnamedNetworkError } from "@/multichain/core/chainErrors"

const transfer = (chain: TON) =>
    chain.wallet.createTransfer({
        seqno: 0,
        secretKey: chain.signer.secretKey,
        sendMode: SendMode.PAY_GAS_SEPARATELY,
        messages: [internal({ value: toNano("1"), to: chain.wallet.address, bounce: false })],
        timeout: 1_900_000_000,
    })

describe("TON wallet network", () => {
    let words: string

    beforeAll(async () => {
        words = (await mnemonicNew(24)).join(" ")
    })

    it("connects no wallet until the network is named", async () => {
        const chain = new TON("")
        await expect(chain.connectWallet(words)).rejects.toThrow(UnnamedNetworkError)
        expect(chain.wallet).toBeFalsy()
        expect(chain.signer).toBeFalsy()
    })

    it("refuses an unknown network name", () => {
        expect(() => new TON("", "devnet" as any)).toThrow(UnnamedNetworkError)
    })

    it("binds a testnet wallet and its transfers to testnet's global id", async () => {
        const testnet = new TON("", "testnet")
        const mainnet = new TON("", "mainnet")
        await testnet.connectWallet(words)
        await mainnet.connectWallet(words)

        expect(testnet.wallet.walletId.networkGlobalId).toBe(TON_NETWORK_GLOBAL_ID.testnet)
        expect(mainnet.wallet.walletId.networkGlobalId).toBe(TON_NETWORK_GLOBAL_ID.mainnet)
        expect(testnet.getAddress()).not.toBe(mainnet.getAddress())
        expect(transfer(testnet).hash().equals(transfer(mainnet).hash())).toBe(false)
    })

    it("moves a connected wallet when the network is renamed", async () => {
        const chain = new TON("", "mainnet")
        await chain.connectWallet(words)
        const onMainnet = chain.getAddress()
        chain.setNetwork("testnet")
        expect(chain.wallet.walletId.networkGlobalId).toBe(TON_NETWORK_GLOBAL_ID.testnet)
        expect(chain.getAddress()).not.toBe(onMainnet)
    })

    it("names the network through createForNetwork", async () => {
        const chain = await TON.createForNetwork("", "testnet")
        await chain.connectWallet(words)
        expect(chain.wallet.walletId.networkGlobalId).toBe(TON_NETWORK_GLOBAL_ID.testnet)
    })

    it("prepares a payment for one wallet even if the network changes meanwhile", async () => {
        const chain = new TON("http://ton.invalid", "testnet")
        await chain.connectWallet(words)
        const testnetAddress = chain.wallet.address
        let release!: () => void
        const seqnoAsked = new Promise<void>(resolve => {
            ;(chain as any).provider = {
                open: (wallet: any) => ({
                    init: wallet.init,
                    createTransfer: (args: any) => wallet.createTransfer(args),
                    getSeqno: () => {
                        resolve()
                        return new Promise<number>(r => (release = () => r(0)))
                    },
                }),
                isContractDeployed: async () => true,
            }
        })
        const pending = chain.preparePays([{ address: testnetAddress.toString(), amount: "1" }])
        await seqnoAsked
        chain.setNetwork("mainnet")
        release()
        const [boc] = await pending
        const { loadMessage, Cell } = await import("@ton/core")
        const message = loadMessage(Cell.fromBoc(Buffer.from(boc))[0].beginParse())
        expect((message.info.dest as any).equals(testnetAddress)).toBe(true)
    })
})
