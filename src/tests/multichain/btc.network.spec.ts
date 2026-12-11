/**
 * A Bitcoin wallet from a mnemonic holds a key of its own network's coin type,
 * and signs an input only once the transaction the endpoint names as its
 * source is shown to pay this wallet the listed value. Offline: the endpoint
 * is a stand-in.
 */
import { afterEach, describe, expect, it, jest } from "@jest/globals"
import ecc from "@bitcoinerlab/secp256k1"
import axios from "axios"
import { BIP32Factory } from "bip32"
import * as bip39 from "bip39"
import * as bitcoin from "bitcoinjs-lib"
import { ECPairFactory } from "ecpair"

import { BTC } from "@/multichain/core/btc"
import { ChainRpcError } from "@/multichain/core/chainErrors"

const bip32 = BIP32Factory(ecc)
const ECPair = ECPairFactory(ecc)
const { bitcoin: mainnet, testnet, regtest } = bitcoin.networks
// BIP39 test vector
const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
const keyAt = (path: string, network: bitcoin.Network) =>
    bip32.fromSeed(bip39.mnemonicToSeedSync(MNEMONIC), network).derivePath(path)
const program = (pubkey: Uint8Array) => bitcoin.payments.p2wpkh({ pubkey: Buffer.from(pubkey) }).hash!.toString("hex")

afterEach(() => {
    jest.restoreAllMocks()
})

describe("Bitcoin mnemonic key", () => {
    it("keeps the BIP84 mainnet key on mainnet", async () => {
        const chain = new BTC("", mainnet)
        await chain.connectWallet(MNEMONIC)
        expect(chain.getAddress()).toBe("bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu")
    })

    it.each([
        ["testnet", testnet],
        ["regtest", regtest],
    ])("uses coin type 1' on %s, never the mainnet key", async (_name, network) => {
        const chain = new BTC("", network)
        await chain.connectWallet(MNEMONIC)
        const wallet = chain.wallet as unknown as { publicKey: Uint8Array }

        expect(Buffer.from(wallet.publicKey)).toEqual(Buffer.from(keyAt("m/84'/1'/0'/0/0", network).publicKey))
        expect(program(wallet.publicKey)).not.toBe(program(keyAt("m/84'/0'/0'/0/0", mainnet).publicKey))
    })

    it("derives generatePrivateKey's seed key on the same coin type", () => {
        const seed = bip39.mnemonicToSeedSync(MNEMONIC)
        const chain = new BTC("", testnet)
        const key = ECPair.fromWIF(chain.generatePrivateKey(seed), testnet)
        expect(Buffer.from(key.publicKey)).toEqual(Buffer.from(keyAt("m/84'/1'/0'/0/0", testnet).publicKey))
    })
})

describe("Bitcoin inputs the endpoint lists", () => {
    const key = ECPair.fromPrivateKey(Buffer.alloc(32, 0x11), { network: testnet })
    const ours = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(key.publicKey), network: testnet }).output!
    const other = bitcoin.payments.p2wpkh({
        pubkey: Buffer.from(ECPair.fromPrivateKey(Buffer.alloc(32, 0x44)).publicKey),
        network: testnet,
    }).output!
    const TO = bitcoin.payments.p2wpkh({
        pubkey: Buffer.from(ECPair.fromPrivateKey(Buffer.alloc(32, 0x22)).publicKey),
        network: testnet,
    }).address!

    const funding = (script: Buffer, value: number) => {
        const tx = new bitcoin.Transaction()
        tx.addInput(Buffer.alloc(32, 0xab), 0)
        tx.addOutput(script, value)
        return tx
    }

    /** A wallet whose endpoint lists `listed` and serves `served` as its source transaction. */
    async function walletListing(listed: { txid: string; vout: number; value: number }, served: string) {
        const chain = new BTC("http://btc.invalid", testnet)
        await chain.connectWallet(key.toWIF())
        jest.spyOn(axios, "get").mockResolvedValue({ data: { "2": 5 } })
        jest.spyOn(chain, "fetchAllUTXOs").mockResolvedValue([listed])
        const getTxHex = jest.spyOn(chain, "getTxHex").mockResolvedValue(served)
        jest.spyOn(chain as unknown as { generateChangeAddress: () => Promise<string> }, "generateChangeAddress").mockResolvedValue(TO)
        const sign = jest.spyOn(chain, "signTransactions")
        return { chain, getTxHex, sign }
    }

    it("signs an input its source transaction shows paying this wallet the listed value", async () => {
        const source = funding(ours, 100_000)
        const { chain, getTxHex } = await walletListing({ txid: source.getId(), vout: 0, value: 100_000 }, source.toHex())
        const [hex] = await chain.preparePays([{ address: TO, amount: "10000" }])
        expect(bitcoin.Transaction.fromHex(hex).ins[0].hash.reverse().toString("hex")).toBe(source.getId())
        expect(getTxHex).toHaveBeenCalledWith(source.getId())
    })

    const refusals: [string, () => [{ txid: string; vout: number; value: number }, string]][] = [
        ["another value than its source pays", () => {
            const source = funding(ours, 100_000)
            return [{ txid: source.getId(), vout: 0, value: 200_000 }, source.toHex()]
        }],
        ["a source paying another script", () => {
            const source = funding(other, 100_000)
            return [{ txid: source.getId(), vout: 0, value: 100_000 }, source.toHex()]
        }],
        ["a source transaction with another id", () => {
            const source = funding(ours, 100_000)
            return [{ txid: "cd".repeat(32), vout: 0, value: 100_000 }, source.toHex()]
        }],
        ["an output index its source does not have", () => {
            const source = funding(ours, 100_000)
            return [{ txid: source.getId(), vout: 1, value: 100_000 }, source.toHex()]
        }],
        ["a malformed entry", () => {
            const source = funding(ours, 100_000)
            return [{ txid: source.getId(), vout: -1, value: 100_000 }, source.toHex()]
        }],
        ["an unreadable source", () => [{ txid: "ef".repeat(32), vout: 0, value: 100_000 }, "zz"]],
    ]

    it.each(refusals)("refuses %s, signing nothing", async (_label, make) => {
        const [listed, served] = make()
        const { chain, sign } = await walletListing(listed, served)
        await expect(chain.preparePays([{ address: TO, amount: "10000" }])).rejects.toThrow(ChainRpcError)
        expect(sign).not.toHaveBeenCalled()
    })
})
