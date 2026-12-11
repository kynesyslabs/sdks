/**
 * Offline edge cases for the multichain core SDKs.
 *
 * Keys are generated in this process. The guard fails the file if a test
 * reaches http, https, or fetch. Live RPC coverage stays in
 * src/tests/multichain.
 */
import http from "http"
import https from "https"
import { randomBytes } from "crypto"

import { Ed25519PrivateKey, Network } from "@aptos-labs/ts-sdk"
import { mnemonicNew } from "@ton/crypto"
import { VersionedTransaction } from "@solana/web3.js"
import { Wallet as XrplWallet } from "xrpl"
import * as bip39 from "bip39"

import { APTOS } from "@/multichain/core/aptos"
import { BTC } from "@/multichain/core/btc"
import { EVM } from "@/multichain/core/evm"
import { IBC } from "@/multichain/core/ibc"
import { MULTIVERSX } from "@/multichain/core/multiversx"
import { NEAR } from "@/multichain/core/near"
import { SOLANA } from "@/multichain/core/solana"
import { TON } from "@/multichain/core/ton"
import { TRON } from "@/multichain/core/tron"
import { XRPL } from "@/multichain/core/xrp"
import { required } from "@/multichain/core/utils"

const MESSAGE = "offline multichain edge"
const MNEMONIC = bip39.generateMnemonic()
// TronWeb rejects an empty host. This URL is only parsed, never dialed.
const UNROUTED_RPC = "http://127.0.0.1:9"

function block(kind: string): () => never {
    return () => {
        throw new Error(`offline suite blocked a ${kind} call`)
    }
}

beforeAll(() => {
    ;(jest.spyOn(http, "request") as jest.SpyInstance).mockImplementation(block("http.request"))
    ;(jest.spyOn(https, "request") as jest.SpyInstance).mockImplementation(block("https.request"))
    ;(jest.spyOn(http, "get") as jest.SpyInstance).mockImplementation(block("http.get"))
    ;(jest.spyOn(https, "get") as jest.SpyInstance).mockImplementation(block("https.get"))
    jest.spyOn(globalThis, "fetch").mockImplementation(block("fetch"))
})

afterAll(() => {
    jest.restoreAllMocks()
})

let consoleSpies: jest.SpyInstance[] = []

beforeEach(() => {
    consoleSpies = (["error", "warn"] as const).map(method =>
        jest.spyOn(console, method).mockImplementation(() => undefined),
    )
})

afterEach(() => {
    for (const spy of consoleSpies) spy.mockRestore()
})

function flipChecksum(address: string): string {
    for (let i = 2; i < address.length; i++) {
        const char = address[i]
        if (/[a-f]/.test(char)) {
            return address.slice(0, i) + char.toUpperCase() + address.slice(i + 1)
        }
        if (/[A-F]/.test(char)) {
            return address.slice(0, i) + char.toLowerCase() + address.slice(i + 1)
        }
    }
    throw new Error("address had no letter to flip")
}

describe("offline network guard", () => {
    test("rejects an http request from this file", () => {
        expect(() => http.request(UNROUTED_RPC)).toThrow(
            "offline suite blocked a http.request call",
        )
    })
})

describe("required", () => {
    test("accepts a present value and rejects every falsy one", () => {
        expect(required("ok")).toBe(true)
        expect(required(1)).toBe(true)
        expect(required("", "missing", false)).toBe(false)
        // 0 is treated as missing, same as "" and null.
        expect(required(0, "zero", false)).toBe(false)
        expect(() => required(undefined)).toThrow("[REQUIRED] Missing required element")
        expect(() => required(null, "nope")).toThrow("[REQUIRED] nope")
    })
})

describe("EVM", () => {
    async function wallet(accountIndex = 0, secret = MNEMONIC) {
        const evm = new EVM("")
        await evm.connectWallet(secret, accountIndex)
        return evm
    }

    test("derives a stable checksummed address per BIP44 account index", async () => {
        const first = await wallet(0)
        const again = await wallet(0)
        const second = await wallet(1)
        const padded = await wallet(0, `  ${MNEMONIC}  `)
        const fromKey = await wallet(0, first.wallet.privateKey)
        const trimmedKey = await wallet(0, `\n${first.wallet.privateKey}\n`)

        expect(first.getAddress()).toMatch(/^0x[0-9a-fA-F]{40}$/)
        expect(again.getAddress()).toBe(first.getAddress())
        expect(padded.getAddress()).toBe(first.getAddress())
        expect(fromKey.getAddress()).toBe(first.getAddress())
        expect(trimmedKey.getAddress()).toBe(first.getAddress())
        expect(second.getAddress()).not.toBe(first.getAddress())
        expect(first.toJSON()).toEqual({
            name: "evm",
            connected: false,
            walletConnected: true,
        })
        expect(JSON.stringify(first)).not.toContain(first.wallet.privateKey.slice(2))
    })

    test("checks checksums separately from signature recovery", async () => {
        const evm = await wallet()
        const checksummed = evm.getAddress()
        const lowercase = checksummed.toLowerCase()
        const badChecksum = flipChecksum(checksummed)
        const signature = await evm.signMessage(MESSAGE)
        const other = await wallet(1)

        expect(evm.isAddress(checksummed)).toBe(true)
        expect(evm.isAddress(lowercase)).toBe(true)
        expect(evm.isAddress(badChecksum)).toBe(false)
        expect(evm.isAddress("")).toBe(false)
        expect(evm.isAddress("0x1234")).toBe(false)
        expect(evm.isAddress("not an address")).toBe(false)

        expect(await evm.verifyMessage(MESSAGE, signature, checksummed)).toBe(true)
        // verifyMessage compares the checksummed recovery with ===.
        expect(await evm.verifyMessage(MESSAGE, signature, lowercase)).toBe(false)
        expect(await evm.verifyMessage(MESSAGE, signature, badChecksum)).toBe(false)
        expect(await evm.verifyMessage("other", signature, checksummed)).toBe(false)
        expect(await evm.verifyMessage(MESSAGE, signature, other.getAddress())).toBe(false)
    })

    test("signs with an override key while the instance has no wallet", async () => {
        const source = await wallet()
        const bare = new EVM("")
        const signature = await bare.signMessage(MESSAGE, {
            privateKey: source.wallet.privateKey,
        })

        expect(await bare.verifyMessage(MESSAGE, signature, source.getAddress())).toBe(true)
        expect(bare.wallet).toBeNull()
    })

    test("rejects a bad mnemonic, a bad key, and a missing wallet", async () => {
        await expect(new EVM("").connectWallet("one two three four")).rejects.toThrow(
            "Invalid mnemonic phrase",
        )
        await expect(new EVM("").connectWallet("0x1234")).rejects.toThrow()
        await expect(new EVM("").signMessage(MESSAGE)).rejects.toThrow(
            "[REQUIRED] Wallet not connected",
        )
        expect(() => new EVM("").getAddress()).toThrow(TypeError)
        await expect(
            new EVM("").preparePays([{ address: "0x" + "11".repeat(20), amount: "1" }]),
        ).rejects.toThrow("[REQUIRED] Wallet not connected")
    })

    test("stays disconnected, and cannot price or nonce a transaction", async () => {
        const evm = await wallet()

        expect(await new EVM("").connect()).toBe(false)
        await expect(evm.getEmptyTransaction()).rejects.toThrow(TypeError)
        await expect(
            evm.signTransactions([{ to: evm.getAddress(), value: 1n }]),
        ).rejects.toThrow(/getTransactionCount/)
        await expect(
            evm.preparePays([{ address: evm.getAddress(), amount: "1" }]),
        ).rejects.toThrow(/getFeeData/)

        expect(await evm.disconnect()).toBe(true)
        expect(evm.toJSON()).toEqual({
            name: "evm",
            connected: false,
            walletConnected: false,
        })
        expect(() => evm.getAddress()).toThrow(TypeError)
    })
})

describe("Solana", () => {
    test("round-trips a generated secret and splits mnemonic accounts", async () => {
        const sol = new SOLANA("")
        const created = await sol.createWallet()
        expect(sol.wallet).toBeNull()

        await sol.connectWallet(created.secretKey)
        expect(sol.getAddress()).toBe(created.address)
        expect(created.address).toMatch(/^[1-9A-HJ-NP-Za-km-z]+$/)

        const indexZero = new SOLANA("")
        await indexZero.connectWallet(MNEMONIC, 0)
        const indexZeroAgain = new SOLANA("")
        await indexZeroAgain.connectWallet(` ${MNEMONIC} `, 0)
        const indexOne = new SOLANA("")
        await indexOne.connectWallet(MNEMONIC, 1)

        expect(indexZero.getAddress()).toBe(indexZeroAgain.getAddress())
        expect(indexOne.getAddress()).not.toBe(indexZero.getAddress())

        // Any secret that contains a space is derived as a mnemonic.
        const phrase = "alpha beta"
        const loose = new SOLANA("")
        await loose.connectWallet(phrase)
        const looseAgain = new SOLANA("")
        await looseAgain.connectWallet(phrase)
        expect(loose.getAddress()).toBe(looseAgain.getAddress())
    })

    test("signs and verifies messages, including an override key", async () => {
        const sol = new SOLANA("")
        const created = await sol.createWallet()
        await sol.connectWallet(created.secretKey)
        const signature = await sol.signMessage(MESSAGE)

        expect(await sol.verifyMessage(MESSAGE, signature, sol.getAddress())).toBe(true)
        expect(await sol.verifyMessage("other", signature, sol.getAddress())).toBe(false)

        const bare = new SOLANA("")
        const override = await bare.signMessage(MESSAGE, { privateKey: created.secretKey })
        expect(await sol.verifyMessage(MESSAGE, override, created.address)).toBe(true)
        expect(bare.wallet).toBeNull()
    })

    test("rejects a non-base58 key and a missing wallet", async () => {
        await expect(new SOLANA("").connectWallet("%%%")).rejects.toThrow("Solana private key is invalid")
        expect(() => new SOLANA("").getAddress()).toThrow("[REQUIRED] Wallet not connected")
        await expect(new SOLANA("").signMessage(MESSAGE)).rejects.toThrow(
            "[REQUIRED] Wallet not connected",
        )
        await expect(new SOLANA("").signTransactions([])).rejects.toThrow(
            "[REQUIRED] Wallet not connected",
        )
    })

    test("builds an empty transaction that cannot be serialized, and does not connect", async () => {
        const sol = new SOLANA("")
        const created = await sol.createWallet()
        await sol.connectWallet(created.secretKey)

        expect(sol.getEmptyTransaction()).toBeInstanceOf(VersionedTransaction)
        await expect(sol.signTransactions([sol.getEmptyTransaction()])).rejects.toThrow(
            /recentBlockhash/,
        )
        // Refused before any RPC call when no RPC is connected.
        await expect(sol.preparePays([{ address: created.address, amount: "1" }])).rejects.toThrow(
            "solana RPC is not connected",
        )
        expect(await new SOLANA("").connect()).toBe(false)
    })
})

describe("Bitcoin", () => {
    test("classifies networks from URL and address prefixes", () => {
        const mainnet = BTC.networks.bitcoin
        const testnet = BTC.networks.testnet

        expect(BTC.inferNetworkFromUrl(null)).toBe(mainnet)
        expect(BTC.inferNetworkFromUrl(undefined)).toBe(mainnet)
        expect(BTC.inferNetworkFromUrl("")).toBe(mainnet)
        expect(BTC.inferNetworkFromUrl("https://blockstream.info/api")).toBe(mainnet)
        expect(BTC.inferNetworkFromUrl("https://example.com/api")).toBe(mainnet)
        expect(BTC.inferNetworkFromUrl("https://blockstream.info/testnet/api")).toBe(testnet)
        expect(BTC.inferNetworkFromUrl("https://example.com/TESTNET")).toBe(testnet)
        // includes("test") also matches "latest" and "contest".
        expect(BTC.inferNetworkFromUrl("https://example.com/latest")).toBe(testnet)
        expect(BTC.inferNetworkFromUrl("https://example.com/contest")).toBe(testnet)

        expect(BTC.inferNetworkFromAddress("")).toBe(mainnet)
        expect(BTC.inferNetworkFromAddress("1abc")).toBe(mainnet)
        expect(BTC.inferNetworkFromAddress("3abc")).toBe(mainnet)
        expect(BTC.inferNetworkFromAddress("bc1qexample")).toBe(mainnet)
        expect(BTC.inferNetworkFromAddress("BC1QEXAMPLE")).toBe(mainnet)
        expect(BTC.inferNetworkFromAddress("mabc")).toBe(testnet)
        expect(BTC.inferNetworkFromAddress("nabc")).toBe(testnet)
        expect(BTC.inferNetworkFromAddress("2abc")).toBe(testnet)
        expect(BTC.inferNetworkFromAddress("tb1qexample")).toBe(testnet)
        expect(BTC.inferNetworkFromAddress("rExample")).toBe(mainnet)
    })

    test("derives WIF, segwit, and legacy addresses per network", async () => {
        const seed = randomBytes(64)
        const testnet = new BTC("")
        const wif = testnet.generatePrivateKey(seed)
        expect(testnet.generatePrivateKey(seed)).toBe(wif)
        expect(wif.startsWith("c")).toBe(true)
        expect(testnet.generatePrivateKey().startsWith("c")).toBe(true)

        await testnet.connectWallet(wif)
        expect(testnet.getAddress()).toMatch(/^tb1q/)
        expect(testnet.getLegacyAddress()).toMatch(/^[mn]/)
        expect(testnet.getPublicKey()).toMatch(/^[0-9a-f]{66}$/)
        expect(BTC.inferNetworkFromAddress(testnet.getAddress())).toBe(BTC.networks.testnet)
        expect(JSON.stringify(testnet)).not.toContain(wif)

        const mainnet = new BTC("", BTC.networks.bitcoin)
        const mainWif = mainnet.generatePrivateKey(seed)
        expect(mainWif).not.toBe(wif)
        expect(mainWif).toMatch(/^[KL]/)
        await mainnet.connectWallet(mainWif)
        expect(mainnet.getAddress()).toMatch(/^bc1q/)
        expect(mainnet.getLegacyAddress()).toMatch(/^1/)

        await expect(new BTC("", BTC.networks.bitcoin).connectWallet(wif)).rejects.toThrow(
            "Failed to connect wallet",
        )

        const bare = new BTC("")
        const override = await bare.signMessage(MESSAGE, { privateKey: wif })
        expect(await testnet.verifyMessage(MESSAGE, override, testnet.getLegacyAddress())).toBe(
            true,
        )
    })

    test("imports a mnemonic and verifies both address forms", async () => {
        const btc = new BTC("")
        await btc.connectWallet(MNEMONIC)
        const again = new BTC("")
        await again.connectWallet(`  ${MNEMONIC}  `)
        expect(again.getAddress()).toBe(btc.getAddress())
        expect(btc.getAddress()).toMatch(/^tb1q/)

        const signature = await btc.signMessage(MESSAGE)
        expect(Buffer.from(signature, "base64")).toHaveLength(65)
        expect(await btc.verifyMessage(MESSAGE, signature, btc.getAddress())).toBe(true)
        expect(await btc.verifyMessage(MESSAGE, signature, btc.getLegacyAddress())).toBe(true)
        expect(await btc.verifyMessage("other", signature, btc.getLegacyAddress())).toBe(false)
        expect(await btc.verifyMessage(MESSAGE, "@@@", btc.getAddress())).toBe(false)

        // The same mnemonic gives mainnet its own key (BIP84 coin type 0'), so
        // the testnet key's signature does not verify for the mainnet address.
        const mainnet = new BTC("", BTC.networks.bitcoin)
        await mainnet.connectWallet(MNEMONIC)
        expect(await btc.verifyMessage(MESSAGE, signature, mainnet.getAddress())).toBe(false)
        expect(await mainnet.verifyMessage(MESSAGE, await mainnet.signMessage(MESSAGE), mainnet.getAddress())).toBe(true)

        const stranger = new BTC("")
        await stranger.connectWallet(stranger.generatePrivateKey())
        expect(await btc.verifyMessage(MESSAGE, signature, stranger.getAddress())).toBe(false)
    })

    test("rejects a non-mnemonic phrase and a disconnected wallet", async () => {
        const phrase = Array(12).fill("abandon").join(" ")
        await expect(new BTC("").connectWallet(phrase)).rejects.toThrow(/Failed to connect wallet/)
        await expect(new BTC("").connectWallet("not-a-wif")).rejects.toThrow(
            /Failed to connect wallet/,
        )

        const btc = new BTC("")
        expect(() => btc.getAddress()).toThrow("[REQUIRED] Wallet not connected")
        expect(() => btc.getLegacyAddress()).toThrow("[REQUIRED] Wallet not connected")
        expect(() => btc.getPublicKey()).toThrow("[REQUIRED] Wallet not connected")
        await expect(btc.signMessage(MESSAGE)).rejects.toThrow("[REQUIRED] Wallet not connected")
        await expect(btc.getEmptyTransaction()).resolves.toEqual({
            version: 2,
            locktime: 0,
            ins: [],
            outs: [],
        })
        await expect(btc.getFeeRate(0)).rejects.toThrow(
            "Bitcoin fee rate must be a positive finite number of sat/vbyte",
        )
        expect(await btc.getFeeRate(7)).toBe(7)
        expect(await btc.connect()).toBe(false)
        expect(await btc.disconnect()).toBe(true)
    })
})

describe("NEAR", () => {
    const account = { accountId: "alice.testnet", networkId: "testnet" }

    test("derives one key for every account id and ignores a signing override", async () => {
        const near = new NEAR("", "testnet")
        await near.connectWallet(MNEMONIC, account)
        const otherAccount = new NEAR("", "mainnet")
        await otherAccount.connectWallet(MNEMONIC, {
            accountId: "bob.testnet",
            networkId: "mainnet",
        })

        expect(near.getAddress()).toMatch(/^ed25519:/)
        expect(otherAccount.getAddress()).toBe(near.getAddress())
        expect(near.getAddress().includes("alice")).toBe(false)

        const signature = await near.signMessage(MESSAGE)
        const ignored = await near.signMessage(MESSAGE, { privateKey: "ed25519:ignored" })
        expect(ignored).toBe(signature)
        expect(await near.verifyMessage(MESSAGE, signature, near.getAddress())).toBe(true)
        expect(await near.verifyMessage("other", signature, near.getAddress())).toBe(false)

        const empty = near.getEmptyTransaction()
        expect(empty.signerId).toBe("alice.testnet")
        expect(empty.receiverId).toBe("")
        expect(empty.actions).toEqual([])
        expect(near.toJSON()).toEqual({
            name: "near",
            connected: false,
            walletConnected: true,
        })
    })

    test("rejects a missing account, a bad amount, and a disconnected signer", async () => {
        const near = new NEAR("")
        await expect(near.connectWallet(MNEMONIC, undefined as never)).rejects.toThrow(
            "NEAR account id is empty",
        )
        await expect(
            near.connectWallet(MNEMONIC, { accountId: "", networkId: "testnet" }),
        ).rejects.toThrow("NEAR account id is empty")
        expect(() => near.getAddress()).toThrow(TypeError)
        expect(() => near.getEmptyTransaction()).toThrow("[REQUIRED] AccountId is required")
        await expect(near.signMessage(MESSAGE)).rejects.toThrow("[REQUIRED] Wallet not connected")
        // A privateKey option satisfies the guard, then the unset wallet is used anyway.
        await expect(
            near.signMessage(MESSAGE, { privateKey: "ed25519:not-used" }),
        ).rejects.toThrow(TypeError)
        await expect(near.preparePays([{ address: "bob.testnet", amount: "1" }])).rejects.toThrow(
            "[REQUIRED] Wallet not connected",
        )

        await near.connectWallet(MNEMONIC, account)
        await expect(
            near.preparePays([{ address: "bob.testnet", amount: "" }]),
        ).rejects.toThrow("NEAR transfer amount is required")
        await expect(
            near.preparePays([{ address: "bob.testnet", amount: "1.2.3" }]),
        ).rejects.toThrow("NEAR transfer amount is invalid")
        await expect(
            near.preparePays([{ address: "bob.testnet", amount: "0." + "1".repeat(25) }]),
        ).rejects.toThrow("NEAR transfer amount is invalid")
    })
})

describe("TON", () => {
    let words: string[]

    beforeAll(async () => {
        words = await mnemonicNew(24)
    })

    test("requires a valid 24-word mnemonic and formats a non-bounceable address", async () => {
        const ton = new TON("", "mainnet")
        await expect(ton.connectWallet(words.slice(0, 12).join(" "))).rejects.toThrow(
            "Invalid mnemonic: expected 24 words, got 12",
        )
        await expect(ton.connectWallet("")).rejects.toThrow("TON mnemonic is empty")
        await expect(ton.connectWallet(Array(24).fill("abandon").join(" "))).rejects.toThrow(
            "Invalid TON mnemonic: validation failed",
        )

        await ton.connectWallet(words.join("  "))
        const friendly = ton.getAddress()
        expect(friendly).toBe(
            ton.wallet.address.toString({ urlSafe: true, bounceable: false }),
        )
        expect(friendly.startsWith("UQ")).toBe(true)
        expect(friendly).not.toBe(
            ton.wallet.address.toString({ urlSafe: true, bounceable: true }),
        )
        expect(ton.wallet.address.toRawString().startsWith("0:")).toBe(true)
        expect(ton.getPublicKey()).toMatch(/^[0-9a-f]{64}$/)
        expect(ton.toJSON()).toEqual({
            name: "ton",
            connected: false,
            walletConnected: true,
        })
    })

    test("signs with the connected key and refuses a disconnected one", async () => {
        const ton = new TON("", "mainnet")
        await ton.connectWallet(words.join(" "))
        const publicKey = ton.getPublicKey()!
        const signature = await ton.signMessage(MESSAGE)

        expect(await ton.verifyMessage(MESSAGE, signature, publicKey)).toBe(true)
        expect(await ton.verifyMessage("other", signature, publicKey)).toBe(false)
        expect(typeof (await ton.getEmptyTransaction()).endCell).toBe("function")
        expect(await new TON("").connect()).toBe(false)

        const bare = new TON("")
        expect(bare.getPublicKey()).toBeUndefined()
        expect(() => bare.getAddress()).toThrow(TypeError)
        await expect(bare.signMessage(MESSAGE)).rejects.toThrow("[REQUIRED] Wallet not connected")
        // The receiver is checked before the wallet.
        await expect(bare.preparePay("anywhere", "1")).rejects.toThrow("TON address is invalid")
        await expect(bare.estimateFee("anywhere", "1")).rejects.toThrow("TON address is invalid")
    })
})

describe("MultiversX", () => {
    function secret(): string {
        return randomBytes(32).toString("hex")
    }

    test("derives an erd1 address and verifies against that address", async () => {
        const key = secret()
        const mx = new MULTIVERSX("")
        await mx.connectWallet(key)
        const upper = new MULTIVERSX("")
        await upper.connectWallet(key.toUpperCase())

        expect(mx.getAddress()).toMatch(/^erd1[02-9ac-hj-np-z]+$/)
        expect(upper.getAddress()).toBe(mx.getAddress())

        const signature = await mx.signMessage(MESSAGE)
        expect(signature).toMatch(/^[0-9a-f]+$/)
        expect(await mx.verifyMessage(MESSAGE, signature, mx.getAddress())).toBe(true)
        expect(await mx.verifyMessage("other", signature, mx.getAddress())).toBe(false)
        expect(await mx.verifyMessage(MESSAGE, "00".repeat(64), mx.getAddress())).toBe(false)
        await expect(mx.verifyMessage(MESSAGE, signature, key)).rejects.toThrow()
    })

    test("rejects a key file, a missing provider, and a bad receiver before any RPC", async () => {
        await expect(new MULTIVERSX("").connectWallet("{")).rejects.toThrow(
            "Failed to load the wallet. Invalid KeyFile!",
        )
        await expect(new MULTIVERSX("").connectWallet("g".repeat(64))).rejects.toThrow(
            "Failed to load the wallet. Invalid KeyFile!",
        )
        await expect(new MULTIVERSX("").connectKeyFileWallet("not-json", "pw")).rejects.toThrow(
            "Failed to load the wallet. Invalid KeyFile!",
        )
        expect(() => new MULTIVERSX("").getEmptyTransaction()).toThrow("Method not implemented.")
        expect(await new MULTIVERSX("").connect()).toBe(false)
        await expect(new MULTIVERSX("").getBalance("")).rejects.toThrow("MultiversX address is empty")
        // The receiver is checked before the wallet.
        await expect(new MULTIVERSX("").preparePays([{ address: "x", amount: "1" }])).rejects.toThrow(
            "MultiversX address is invalid",
        )

        const mx = new MULTIVERSX("")
        await mx.connectWallet(secret())
        await expect(
            mx.preparePays([{ address: "not-bech32", amount: "1" }]),
        ).rejects.toThrow()
        await expect(
            mx.preparePays([{ address: mx.getAddress(), amount: "1" }]),
        ).rejects.toThrow("egld RPC is not connected")
        await expect(mx.getBalance("not-an-address")).rejects.toThrow()
    })

    test("disconnect drops the signer", async () => {
        const mx = new MULTIVERSX("")
        await mx.connectWallet(secret())
        expect(await mx.disconnect()).toBe(true)
        expect(mx.toJSON()).toEqual({
            name: "egld",
            connected: false,
            walletConnected: false,
        })
        expect(() => mx.getAddress()).toThrow("[REQUIRED] Wallet not connected")
        await expect(mx.signMessage(MESSAGE)).rejects.toThrow("[REQUIRED] Wallet not connected")
    })
})

describe("Aptos", () => {
    test("accepts AIP-40 addresses and rejects the shapes that are not addresses", () => {
        const aptos = new APTOS("")
        const longSpecial = "0x" + "0".repeat(63) + "1"

        expect(aptos.isAddress("0x1")).toBe(true)
        expect(aptos.isAddress("0x0")).toBe(true)
        expect(aptos.isAddress("0x00")).toBe(true)
        expect(aptos.isAddress(longSpecial)).toBe(true)
        expect(aptos.isAddress("0x" + "0".repeat(62) + "10")).toBe(true)
        expect(aptos.isAddress("0x123")).toBe(false)
        expect(aptos.isAddress("")).toBe(false)
        expect(aptos.isAddress("invalid")).toBe(false)
        expect(aptos.isAddress("0x1::aptos_coin::AptosCoin")).toBe(false)
    })

    test("signs with a generated key and reports a different error for the public key", async () => {
        const aptos = new APTOS("")
        expect(aptos.network).toBe(Network.DEVNET)
        aptos.setNetwork(Network.TESTNET)
        expect(aptos.network).toBe(Network.TESTNET)
        expect(aptos.connected).toBe(false)

        const privateKey = Ed25519PrivateKey.generate().toString()
        await aptos.connectWallet(privateKey)
        const address = aptos.getAddress()
        const publicKey = aptos.getPublicKey()
        const signature = await aptos.signMessage(MESSAGE)

        expect(address).toMatch(/^0x[0-9a-f]{64}$/)
        expect(aptos.isAddress(address)).toBe(true)
        expect(publicKey).toMatch(/^0x[0-9a-f]{64}$/)
        expect(signature).toMatch(/^0x[0-9a-f]{128}$/)
        expect(await aptos.verifyMessage(MESSAGE, signature, publicKey)).toBe(true)
        expect(await aptos.verifyMessage("other", signature, publicKey)).toBe(false)
        expect(await aptos.verifyMessage(MESSAGE, "0xaa", publicKey)).toBe(false)
        expect(await aptos.verifyMessage(MESSAGE, signature, "0xabcd")).toBe(false)
        expect(await aptos.verifyMessage(MESSAGE, "zz", publicKey)).toBe(false)

        const bare = new APTOS("")
        await expect(bare.connectWallet("")).rejects.toThrow("Aptos private key is empty")
        await expect(bare.connectWallet("zzzz")).rejects.toThrow("Aptos private key is invalid")
        expect(() => bare.getAddress()).toThrow("[REQUIRED] Wallet not connected")
        expect(() => bare.getPublicKey()).toThrow("No wallet connected")
        await expect(bare.signMessage(MESSAGE)).rejects.toThrow("[REQUIRED] Wallet not connected")
        await expect(bare.getEmptyTransaction()).rejects.toThrow("[REQUIRED] Wallet not connected")
    })

    test("disconnect clears the chain wallet flag while the account still signs", async () => {
        const aptos = new APTOS("")
        await aptos.connectWallet(Ed25519PrivateKey.generate().toString())
        const address = aptos.getAddress()
        const publicKey = aptos.getPublicKey()

        expect(await aptos.disconnect()).toBe(true)
        expect(aptos.toJSON()).toEqual({
            name: "aptos",
            connected: false,
            walletConnected: false,
        })
        expect(aptos.getAddress()).toBe(address)
        const signature = await aptos.signMessage(MESSAGE)
        expect(await aptos.verifyMessage(MESSAGE, signature, publicKey)).toBe(true)
    })
})

describe("XRPL", () => {
    test("imports a generated family seed and verifies the classic address", async () => {
        const generated = XrplWallet.generate()
        const xrpl = new XRPL("")
        await xrpl.connectWallet(generated.seed!)

        expect(xrpl.getAddress()).toBe(generated.classicAddress)
        expect(xrpl.getAddress()).toMatch(/^r/)
        const signature = await xrpl.signMessage(MESSAGE)
        expect(await xrpl.verifyMessage(MESSAGE, signature, xrpl.wallet.publicKey)).toBe(true)
        expect(await xrpl.verifyMessage("other", signature, xrpl.wallet.publicKey)).toBe(false)
        expect(xrpl.toJSON()).toEqual({
            name: "xrpl",
            connected: false,
            walletConnected: true,
        })
        expect(JSON.stringify(xrpl)).not.toContain(generated.seed)
    })

    test("rejects a bad seed and has no client until setRpc", async () => {
        await expect(new XRPL("").connectWallet("not-a-seed")).rejects.toThrow()
        expect(() => new XRPL("").getAddress()).toThrow(TypeError)
        await expect(new XRPL("").signMessage(MESSAGE)).rejects.toThrow(
            "[REQUIRED] Wallet not connected",
        )
        await expect(new XRPL("").connect()).rejects.toThrow(TypeError)

        const xrpl = new XRPL("")
        await xrpl.connectWallet(XrplWallet.generate().seed!)
        await expect(xrpl.getEmptyTransaction()).rejects.toThrow(TypeError)
        const address = xrpl.getAddress()
        // disconnect asks the client first, so a missing client leaves the wallet in place.
        await expect(xrpl.disconnect()).rejects.toThrow(TypeError)
        expect(xrpl.getAddress()).toBe(address)
    })
})

describe("IBC", () => {
    function splitSigned(signed: string): { signature: string; publicKey: string } {
        const pipe = signed.indexOf("|")
        return {
            signature: signed.slice(0, pipe),
            publicKey: signed.slice(pipe + 1),
        }
    }

    test("exposes an empty signer and refuses to connect a wallet without options", async () => {
        const ibc = new IBC("")
        expect(ibc.getAddress()).toBe("")

        const empty = ibc.getEmptyTransaction()
        expect(empty.signerAddress).toBe("")
        expect(empty.messages[0].typeUrl).toBe("/cosmos.bank.v1beta1.MsgSend")
        expect(empty.messages[0].value.fromAddress).toBe("")
        expect(empty.messages[0].value.toAddress).toBe("")
        expect(empty.messages[0].value.amount).toEqual([{ denom: "", amount: "" }])
        expect(empty.fee).toBeNull()
        expect(empty.memo).toBe("")

        await expect(ibc.getBalance("not-an-address", { denom: "uatom" })).rejects.toThrow(
            "[REQUIRED] Provider not connected",
        )
        await expect(
            ibc.connectWallet("aa", { prefix: "", gasPrice: "0.025uatom" }),
        ).rejects.toThrow("[REQUIRED] Address prefix not provided")
        await expect(
            ibc.connectWallet("aa", { prefix: "cosmos", gasPrice: "" }),
        ).rejects.toThrow("[REQUIRED] Gas price not provided")
        await expect(ibc.signMessage(MESSAGE)).rejects.toThrow("[REQUIRED] Wallet not connected")
        await expect(ibc.signMessage(MESSAGE, { privateKey: "" })).rejects.toThrow(
            "[REQUIRED] Wallet not connected",
        )
    })

    test("signs a raw key and a mnemonic locally, and does not strip a 0x prefix", async () => {
        const ibc = new IBC("")
        const hex = randomBytes(32).toString("hex")
        const first = await ibc.signMessage(MESSAGE, { privateKey: hex })
        const second = await ibc.signMessage(MESSAGE, { privateKey: hex })
        expect(first).toBe(second)

        const { signature, publicKey } = splitSigned(first)
        expect(signature.length).toBeGreaterThan(0)
        expect(publicKey.length).toBeGreaterThan(0)
        expect(signature.includes("|")).toBe(false)
        expect(await ibc.verifyMessage(MESSAGE, signature, publicKey)).toBe(true)
        expect(await ibc.verifyMessage("other", signature, publicKey)).toBe(false)

        const fromMnemonic = await ibc.signMessage(MESSAGE, { privateKey: MNEMONIC })
        const mnemonicParts = splitSigned(fromMnemonic)
        expect(fromMnemonic).toBe(await ibc.signMessage(MESSAGE, { privateKey: MNEMONIC }))
        expect(
            await ibc.verifyMessage(MESSAGE, mnemonicParts.signature, mnemonicParts.publicKey),
        ).toBe(true)
        expect(mnemonicParts.publicKey).not.toBe(publicKey)

        const other = splitSigned(await ibc.signMessage(MESSAGE, { privateKey: randomBytes(32).toString("hex") }))
        expect(other.publicKey).not.toBe(publicKey)

        await expect(ibc.signMessage(MESSAGE, { privateKey: "0x" + hex })).rejects.toThrow()
    })
})

describe("TRON", () => {
    test("converts TRX and SUN at the boundary values", () => {
        expect(TRON.trxToSun("1")).toBe(1_000_000n)
        expect(TRON.trxToSun(1.5)).toBe(1_500_000n)
        expect(TRON.trxToSun("  2  ")).toBe(2_000_000n)
        expect(TRON.trxToSun("")).toBe(0n)
        expect(TRON.trxToSun("0.00000019")).toBe(0n)
        expect(TRON.trxToSun("-1.25")).toBe(-1_250_000n)
        expect(TRON.sunToTrx(1n)).toBe("0.000001")
        expect(TRON.sunToTrx(1_000_000n)).toBe("1")
        expect(TRON.sunToTrx(-1_500_000n)).toBe("-1.5")
        expect(TRON.sunToTrx(0n)).toBe("0")
        expect(TRON.sunToTrx(TRON.trxToSun("123.456789"))).toBe("123.456789")
        expect(() => TRON.trxToSun("nope")).toThrow("Invalid TRX amount: nope")
    })

    test("creates a local account and rejects a wallet that has no host", async () => {
        const tron = new TRON("")
        // A password is refused until encryption exists (#284).
        await expect(tron.createWallet("secret")).rejects.toThrow("Password encryption is not implemented")
        const first = await tron.createWallet("")
        const second = await tron.createWallet("")

        expect(first.address.startsWith("T")).toBe(true)
        expect(first.privateKey).toMatch(/^[0-9a-fA-F]{64}$/)
        expect(second.address).not.toBe(first.address)
        expect(tron.getEmptyTransaction()).toEqual({})
        expect(await tron.connect()).toBe(false)

        await expect(tron.connectWallet(first.privateKey)).rejects.toThrow(
            "[REQUIRED] Provider not initialized. Call setRpc first.",
        )
        expect(() => tron.getAddress()).toThrow("[REQUIRED] Wallet not connected")
        await expect(tron.signMessage(MESSAGE)).rejects.toThrow("[REQUIRED] Wallet not connected")
        // The override skips the provider guard, then TronWeb rejects the empty host.
        await expect(
            tron.signMessage(MESSAGE, { privateKey: first.privateKey }),
        ).rejects.toThrow(/Invalid URL/)
        expect(() => tron.setRpc("not a url")).toThrow(/Invalid URL/)
        await expect(
            tron.preparePays([{ address: first.address, amount: "1" }]),
        ).rejects.toThrow("[REQUIRED] Wallet not connected")
    })

    test("formats, trims, and signs once a host is set, without asking the node", async () => {
        const created = await new TRON("").createWallet("")
        const tron = new TRON("")
        tron.setRpc(UNROUTED_RPC)
        await tron.connectWallet("0x" + created.privateKey)
        expect(tron.getAddress()).toBe(created.address)
        await tron.connectWallet(`  ${created.privateKey}  `)
        expect(tron.getAddress()).toBe(created.address)

        const signature = await tron.signMessage(MESSAGE)
        expect(await tron.verifyMessage(MESSAGE, signature, tron.getAddress())).toBe(true)
        expect(await tron.verifyMessage("other", signature, tron.getAddress())).toBe(false)

        const bare = new TRON("")
        bare.setRpc(UNROUTED_RPC)
        const override = await bare.signMessage(MESSAGE, { privateKey: created.privateKey })
        expect(await tron.verifyMessage(MESSAGE, override, created.address)).toBe(true)

        await expect(tron.connectWallet("zzzz")).rejects.toThrow(/Invalid private key/)
        await expect(
            tron.preparePays([{ address: created.address, amount: "-1" }]),
        ).rejects.toThrow("Invalid payment amount: -1")
        await expect(
            tron.preparePays([{ address: created.address, amount: "nope" }]),
        ).rejects.toThrow("Invalid payment amount: nope")
        await expect(
            tron.preparePays([{ address: created.address, amount: "9007199254740992" }]),
        ).rejects.toThrow(/maximum safe integer/)
    })
})
