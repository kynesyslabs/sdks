/**
 * Bitcoin transfers are built from one fee quote and signed only under the
 * fee caps, whatever rate the RPC quotes. Offline: the RPC is a stand-in.
 */
import { afterEach, describe, expect, it, jest } from "@jest/globals"
import ecc from "@bitcoinerlab/secp256k1"
import axios from "axios"
import * as bitcoin from "bitcoinjs-lib"
import { ECPairFactory } from "ecpair"

import { BTC, BTC_DEFAULT_MAX_FEE_RATE } from "@/multichain/core/btc"
import { FeeCapError } from "@/multichain/core/chainErrors"

const ECPair = ECPairFactory(ecc)
const testnet = bitcoin.networks.testnet
const key = ECPair.fromPrivateKey(Buffer.alloc(32, 0x11), { network: testnet })
const address = (pubkey: Uint8Array) =>
    bitcoin.payments.p2wpkh({ pubkey: Buffer.from(pubkey), network: testnet }).address as string
const TO = address(ECPair.fromPrivateKey(Buffer.alloc(32, 0x22)).publicKey)

afterEach(() => {
    jest.restoreAllMocks()
})

/** A wallet holding one 1 BTC output, whose RPC quotes `quotes` in turn. */
async function walletQuoting(...quotes: number[]) {
    const chain = new BTC("http://btc.invalid", testnet)
    await chain.connectWallet(key.toWIF())
    const get = jest.spyOn(axios, "get")
    for (const quote of quotes) get.mockResolvedValueOnce({ data: { "2": quote } })
    // The endpoint's previous transaction does pay the wallet the listed value
    const funding = new bitcoin.Transaction()
    funding.addInput(Buffer.alloc(32, 0xab), 0)
    funding.addOutput(bitcoin.payments.p2wpkh({ pubkey: Buffer.from(key.publicKey), network: testnet }).output!, 100_000_000)
    jest.spyOn(chain, "getTxHex").mockResolvedValue(funding.toHex())
    jest.spyOn(chain, "fetchAllUTXOs").mockResolvedValue([
        { txid: funding.getId(), vout: 0, value: 100_000_000 },
    ])
    jest.spyOn(chain as unknown as { generateChangeAddress: () => Promise<string> }, "generateChangeAddress").mockResolvedValue(
        address(ECPair.fromPrivateKey(Buffer.alloc(32, 0x33)).publicKey),
    )
    return { chain, get }
}

const feeOf = (hex: string) => {
    const tx = bitcoin.Transaction.fromHex(hex)
    return 100_000_000 - tx.outs.reduce((sum, out) => sum + Number(out.value), 0)
}

describe("Bitcoin fee caps", () => {
    it("refuse a quoted fee rate over the cap", async () => {
        const { chain } = await walletQuoting(BTC_DEFAULT_MAX_FEE_RATE + 1)
        await expect(chain.preparePay(TO, "10000")).rejects.toThrow(/fee rate/)
    })

    it("refuse an override rate over the cap too", async () => {
        const { chain } = await walletQuoting()
        await expect(chain.preparePay(TO, "10000", BTC_DEFAULT_MAX_FEE_RATE + 1)).rejects.toBeInstanceOf(FeeCapError)
    })

    it("refuse a total fee over the cap the caller set", async () => {
        const { chain } = await walletQuoting(10)
        chain.setFeeCaps({ maxTotalFee: 1000 })
        await expect(chain.preparePay(TO, "10000")).rejects.toThrow(/fee of \d+ satoshi is over the cap/)
    })

    it("refuse a caller-built transaction whose fee is over the cap", async () => {
        const { chain } = await walletQuoting()
        const psbt = new bitcoin.Psbt({ network: testnet })
        psbt.addInput({
            hash: "ab".repeat(32),
            index: 0,
            witnessUtxo: { script: bitcoin.payments.p2wpkh({ pubkey: Buffer.from(key.publicKey) }).output!, value: 100_000_000 },
        })
        psbt.addOutput({ address: TO, value: 10_000 })
        await expect(chain.signTransactions([psbt])).rejects.toBeInstanceOf(FeeCapError)
    })

    it("refuse a caller-built transaction whose fee rate is over the cap though its total is under it", async () => {
        const { chain } = await walletQuoting()
        const psbt = new bitcoin.Psbt({ network: testnet })
        psbt.addInput({
            hash: "ab".repeat(32),
            index: 0,
            witnessUtxo: { script: bitcoin.payments.p2wpkh({ pubkey: Buffer.from(key.publicKey) }).output!, value: 100_000 },
        })
        // 60 000 satoshi on a one-in, one-out transaction: far over 500 sat/vbyte, under the total cap
        psbt.addOutput({ address: TO, value: 40_000 })
        await expect(chain.signTransactions([psbt])).rejects.toThrow(/fee rate .* is over the cap/)
    })

    it("read the fee rate once per transfer, so a later quote cannot change it", async () => {
        const { chain, get } = await walletQuoting(10, BTC_DEFAULT_MAX_FEE_RATE * 100, BTC_DEFAULT_MAX_FEE_RATE * 100)
        const fee = feeOf(await chain.preparePay(TO, "10000"))
        expect(get).toHaveBeenCalledTimes(1)
        expect(fee).toBeLessThan(10 * 1000)
    })

    it("sign an ordinary fee, and any fee once the caller lifts the caps", async () => {
        const { chain } = await walletQuoting(10)
        expect(feeOf(await chain.preparePay(TO, "10000"))).toBeGreaterThan(0)

        const high = await walletQuoting(2000)
        high.chain.setFeeCaps({ maxFeeRate: null, maxTotalFee: null })
        expect(feeOf(await high.chain.preparePay(TO, "10000"))).toBeGreaterThan(BTC_DEFAULT_MAX_FEE_RATE * 100)
    })
})
