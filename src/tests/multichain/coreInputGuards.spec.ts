import http from "http"
import type { AddressInfo } from "net"
import { randomBytes } from "crypto"

import axios from "axios"
import { Keypair, PublicKey } from "@solana/web3.js"
import * as bitcoin from "bitcoinjs-lib"
import { ECPairFactory } from "ecpair"
import ecc from "@bitcoinerlab/secp256k1"
import { KeyPair } from "near-api-js"
import { generateMnemonic } from "@scure/bip39"
import { wordlist } from "@scure/bip39/wordlists/english.js"
import { Address as TonAddress } from "@ton/ton"
import { mnemonicNew } from "@ton/crypto"
import { AccountAddress, Ed25519PrivateKey, Account } from "@aptos-labs/ts-sdk"
import { Address as EgldAddress } from "@multiversx/sdk-core"
import { UserSecretKey, UserSigner } from "@multiversx/sdk-wallet"
import bs58 from "bs58"

import { APTOS, BTC, MULTIVERSX, NEAR, SOLANA, TON } from "@/multichain/core"
import {
    ChainDisconnectedError,
    ChainRpcError,
    InvalidAmountError,
    InvalidChainAddressError,
    InvalidChainKeyError,
} from "@/multichain/core/chainErrors"
import { chainRpcLimits, createBoundedFetch } from "@/multichain/core/rpcLimits"

const ECPair = ECPairFactory(ecc)
const testnet = bitcoin.networks.testnet

const savedLimits = {
    timeoutMs: chainRpcLimits.timeoutMs,
    maxResponseBytes: chainRpcLimits.maxResponseBytes,
}

afterEach(() => {
    chainRpcLimits.timeoutMs = savedLimits.timeoutMs
    chainRpcLimits.maxResponseBytes = savedLimits.maxResponseBytes
    jest.restoreAllMocks()
})

function zeroBtcAddress(): string {
    const address = bitcoin.payments.p2wpkh({
        hash: Buffer.alloc(20, 0),
        network: testnet,
    }).address
    if (!address) throw new Error("failed to build a zero bitcoin address")
    return address
}

function hangServer(): Promise<{
    url: string
    hits: () => number
    close: () => Promise<void>
}> {
    let hits = 0
    const server = http.createServer(() => {
        hits += 1
    })
    return new Promise(resolve => {
        server.listen(0, "127.0.0.1", () => {
            const { port } = server.address() as AddressInfo
            resolve({
                url: `http://127.0.0.1:${port}`,
                hits: () => hits,
                close: () =>
                    new Promise(done => {
                        server.closeAllConnections()
                        server.close(() => done())
                    }),
            })
        })
    })
}

describe("multichain input guards", () => {
    describe("solana", () => {
        const receiver = Keypair.generate().publicKey.toBase58()
        const zero = PublicKey.default.toBase58()

        async function wallet() {
            const chain = new SOLANA("")
            const key = bs58.encode(Keypair.generate().secretKey)
            await chain.connectWallet(key)
            return { chain, address: chain.getAddress() }
        }

        test("rejects empty, blank, and zero destinations before any RPC", async () => {
            const chain = new SOLANA("http://127.0.0.1:9")
            const blockhash = jest.spyOn(chain.provider, "getLatestBlockhash")
            chain.wallet = Keypair.generate()

            await expect(chain.preparePay("", "0.1")).rejects.toBeInstanceOf(
                InvalidChainAddressError,
            )
            await expect(chain.preparePay("   ", "0.1")).rejects.toBeInstanceOf(
                InvalidChainAddressError,
            )
            await expect(chain.preparePay(zero, "0.1")).rejects.toBeInstanceOf(
                InvalidChainAddressError,
            )
            await expect(chain.getBalance(zero)).rejects.toBeInstanceOf(
                InvalidChainAddressError,
            )
            expect(blockhash).not.toHaveBeenCalled()
        })

        test("rejects negative, NaN, and zero amounts before any RPC", async () => {
            const chain = new SOLANA("http://127.0.0.1:9")
            const blockhash = jest.spyOn(chain.provider, "getLatestBlockhash")
            chain.wallet = Keypair.generate()

            for (const amount of ["0", "-1", "NaN", "0.0000000001"]) {
                await expect(chain.preparePay(receiver, amount)).rejects.toBeInstanceOf(
                    InvalidAmountError,
                )
            }
            await expect(chain.preparePay(receiver, NaN as any)).rejects.toBeInstanceOf(
                InvalidAmountError,
            )
            expect(blockhash).not.toHaveBeenCalled()
        })

        test("rejects an empty private key and still signs offline", async () => {
            const chain = new SOLANA("")
            await expect(chain.connectWallet("")).rejects.toBeInstanceOf(
                InvalidChainKeyError,
            )
            await expect(chain.connectWallet("   ")).rejects.toBeInstanceOf(
                InvalidChainKeyError,
            )

            const { chain: funded, address } = await wallet()
            const signature = await funded.signMessage("offline")
            expect(typeof signature).toBe("string")
            expect(signature.length).toBeGreaterThan(0)
            await expect(
                funded.verifyMessage("offline", signature, address),
            ).resolves.toBe(true)
            await expect(funded.getBalance(address)).rejects.toBeInstanceOf(
                ChainDisconnectedError,
            )
        })
    })

    describe("bitcoin", () => {
        function keypair() {
            return ECPair.makeRandom({ network: testnet })
        }

        function p2wpkh(key: ReturnType<typeof keypair>): string {
            const address = bitcoin.payments.p2wpkh({
                pubkey: Buffer.from(key.publicKey),
                network: testnet,
            }).address
            if (!address) throw new Error("failed to derive a bitcoin address")
            return address
        }

        test("rejects empty, zero, and wrong-network addresses", async () => {
            const chain = new BTC("http://127.0.0.1:9", testnet)
            const mainnet = bitcoin.payments.p2wpkh({
                pubkey: Buffer.from(keypair().publicKey),
                network: bitcoin.networks.bitcoin,
            }).address as string

            await expect(chain.preparePay("", "1000", 2)).rejects.toBeInstanceOf(
                InvalidChainAddressError,
            )
            await expect(
                chain.preparePay(zeroBtcAddress(), "1000", 2),
            ).rejects.toBeInstanceOf(InvalidChainAddressError)
            await expect(chain.preparePay(mainnet, "1000", 2)).rejects.toBeInstanceOf(
                InvalidChainAddressError,
            )
            await expect(chain.fetchUTXOs("")).rejects.toBeInstanceOf(
                InvalidChainAddressError,
            )
        })

        test("rejects negative, NaN, fractional, and zero satoshi amounts", async () => {
            const chain = new BTC("http://127.0.0.1:9", testnet)
            const address = p2wpkh(keypair())
            for (const amount of ["0", "-1", "NaN", "1.5", ""]) {
                await expect(
                    chain.preparePay(address, amount, 2),
                ).rejects.toBeInstanceOf(InvalidAmountError)
            }
            await expect(chain.getFeeRate(0)).rejects.toBeInstanceOf(InvalidAmountError)
            await expect(chain.getFeeRate(Number.NaN)).rejects.toBeInstanceOf(
                InvalidAmountError,
            )
        })

        test("rejects an empty key, signs offline, and refuses a missing RPC", async () => {
            const offline = new BTC("", testnet)
            await expect(offline.connectWallet("")).rejects.toBeInstanceOf(
                InvalidChainKeyError,
            )
            await expect(offline.connectWallet("   ")).rejects.toBeInstanceOf(
                InvalidChainKeyError,
            )

            const key = keypair()
            await offline.connectWallet(key.toWIF())
            const signature = await offline.signMessage("offline")
            expect(signature.length).toBeGreaterThan(0)
            await expect(
                offline.verifyMessage("offline", signature, p2wpkh(key)),
            ).resolves.toBe(true)

            await expect(offline.getBalance()).rejects.toBeInstanceOf(
                ChainDisconnectedError,
            )
            await expect(
                offline.preparePay(p2wpkh(key), "1000", 2),
            ).rejects.toBeInstanceOf(ChainDisconnectedError)
        })

        test("does not sign at 1 sat/vbyte when the fee quote fails", async () => {
            const chain = new BTC("http://127.0.0.1:9", testnet)
            const get = jest.spyOn(axios, "get").mockRejectedValueOnce(new Error("down"))
            await expect(chain.getFeeRate()).rejects.toBeInstanceOf(ChainRpcError)
            expect(get).toHaveBeenCalledWith(
                expect.any(String),
                expect.objectContaining({
                    timeout: chainRpcLimits.timeoutMs,
                    maxContentLength: chainRpcLimits.maxResponseBytes,
                }),
            )
            get.mockClear()
            await expect(chain.getFeeRate(3)).resolves.toBe(3)
            expect(get).not.toHaveBeenCalled()
        })
    })

    describe("near", () => {
        const accountId = "alice.testnet"

        test("rejects empty and zero account ids and bad amounts before RPC", async () => {
            const chain = new NEAR("http://127.0.0.1:9")
            chain.wallet = KeyPair.fromRandom("ed25519")
            chain.accountId = accountId
            const sign = jest.spyOn(chain, "signTransactions")

            await expect(chain.preparePay("", "1")).rejects.toBeInstanceOf(
                InvalidChainAddressError,
            )
            await expect(
                chain.preparePay("0".repeat(64), "1"),
            ).rejects.toBeInstanceOf(InvalidChainAddressError)
            await expect(chain.preparePay("not an account", "1")).rejects.toBeInstanceOf(
                InvalidChainAddressError,
            )
            for (const amount of ["0", "-1", "NaN", ""]) {
                await expect(
                    chain.preparePay("bob.testnet", amount),
                ).rejects.toBeInstanceOf(InvalidAmountError)
            }
            expect(sign).not.toHaveBeenCalled()
        })

        test("rejects an empty secret and still signs from a mnemonic or ed25519 key offline", async () => {
            const chain = new NEAR("")
            await expect(
                chain.connectWallet("", { accountId, networkId: "testnet" }),
            ).rejects.toBeInstanceOf(InvalidChainKeyError)
            await expect(
                chain.connectWallet("   ", { accountId, networkId: "testnet" }),
            ).rejects.toBeInstanceOf(InvalidChainKeyError)
            await expect(
                chain.connectWallet("not-a-key", { accountId, networkId: "testnet" }),
            ).rejects.toBeInstanceOf(InvalidChainKeyError)

            const mnemonic = generateMnemonic(wordlist)
            await chain.connectWallet(mnemonic, { accountId, networkId: "testnet" })
            const signature = await chain.signMessage("offline")
            expect(signature.length).toBeGreaterThan(0)
            await expect(
                chain.verifyMessage("offline", signature, chain.getAddress()),
            ).resolves.toBe(true)

            const secret = KeyPair.fromRandom("ed25519")
            const other = new NEAR("")
            await other.connectWallet(secret.toString(), {
                accountId,
                networkId: "testnet",
            })
            expect(other.getAddress()).toBe(secret.getPublicKey().toString())
            await expect(other.preparePay("bob.testnet", "1")).rejects.toBeInstanceOf(
                ChainDisconnectedError,
            )
        })
    })

    describe("ton", () => {
        const zero = TonAddress.parse(`0:${"0".repeat(64)}`).toString()

        test("rejects empty and zero addresses and non-positive amounts", async () => {
            const words = (await mnemonicNew(24)).join(" ")
            const chain = new TON("", "testnet")
            await chain.connectWallet(words)
            const good = chain.getAddress()

            await expect(chain.preparePay("", "1")).rejects.toBeInstanceOf(
                InvalidChainAddressError,
            )
            await expect(chain.preparePay(zero, "1")).rejects.toBeInstanceOf(
                InvalidChainAddressError,
            )
            for (const amount of ["0", "-1", "NaN", ""]) {
                await expect(chain.preparePay(good, amount)).rejects.toBeInstanceOf(
                    InvalidAmountError,
                )
            }
        })

        test("rejects an empty mnemonic and signs offline", async () => {
            const chain = new TON("", "testnet")
            await expect(chain.connectWallet("")).rejects.toBeInstanceOf(
                InvalidChainKeyError,
            )
            await expect(chain.connectWallet("one two")).rejects.toBeInstanceOf(
                InvalidChainKeyError,
            )

            const words = (await mnemonicNew(24)).join(" ")
            await chain.connectWallet(words)
            const signature = await chain.signMessage("offline")
            expect(signature.length).toBeGreaterThan(0)
            await expect(
                chain.verifyMessage("offline", signature, chain.getPublicKey() as string),
            ).resolves.toBe(true)
            await expect(chain.getBalance(chain.getAddress())).rejects.toBeInstanceOf(
                ChainDisconnectedError,
            )
        })
    })

    describe("multiversx", () => {
        function hexKey(): string {
            return randomBytes(32).toString("hex")
        }

        test("rejects empty and zero addresses and non-positive amounts", async () => {
            const chain = new MULTIVERSX("")
            await chain.connectWallet(hexKey())
            const self = chain.getAddress()
            const zero = EgldAddress.Zero().toBech32()

            await expect(chain.preparePay("", "1")).rejects.toBeInstanceOf(
                InvalidChainAddressError,
            )
            await expect(chain.preparePay(zero, "1")).rejects.toBeInstanceOf(
                InvalidChainAddressError,
            )
            await expect(chain.getBalance("")).rejects.toBeInstanceOf(
                InvalidChainAddressError,
            )
            for (const amount of ["0", "-1", "NaN", ""]) {
                await expect(chain.preparePay(self, amount)).rejects.toBeInstanceOf(
                    InvalidAmountError,
                )
            }
        })

        test("rejects an empty key and signs offline", async () => {
            const chain = new MULTIVERSX("")
            await expect(chain.connectWallet("")).rejects.toBeInstanceOf(
                InvalidChainKeyError,
            )
            await expect(chain.connectWallet("   ")).rejects.toBeInstanceOf(
                InvalidChainKeyError,
            )
            await expect(chain.connectWallet("{")).rejects.toBeInstanceOf(
                InvalidChainKeyError,
            )

            const hex = hexKey()
            await chain.connectWallet(hex)
            const signature = await chain.signMessage("offline")
            expect(signature.length).toBeGreaterThan(0)
            const signer = new UserSigner(UserSecretKey.fromString(hex))
            expect(chain.getAddress()).toBe(signer.getAddress().bech32())
            await expect(chain.getBalance(chain.getAddress())).rejects.toBeInstanceOf(
                ChainDisconnectedError,
            )
        })
    })

    describe("aptos", () => {
        function privateKey(): string {
            return Ed25519PrivateKey.generate().toAIP80String()
        }

        test("rejects empty and zero addresses and non-positive octas before RPC", async () => {
            const chain = new APTOS("http://127.0.0.1:9")
            await chain.connectWallet(privateKey())
            const self = chain.getAddress()
            const build = jest.spyOn(chain.aptos.transaction.build, "simple")

            await expect(chain.preparePay("", "1000")).rejects.toBeInstanceOf(
                InvalidChainAddressError,
            )
            await expect(chain.preparePay("0x0", "1000")).rejects.toBeInstanceOf(
                InvalidChainAddressError,
            )
            await expect(
                chain.preparePay(AccountAddress.ZERO.toString(), "1000"),
            ).rejects.toBeInstanceOf(InvalidChainAddressError)
            for (const amount of ["0", "-1", "NaN", "1.5", ""]) {
                await expect(chain.preparePay(self, amount)).rejects.toBeInstanceOf(
                    InvalidAmountError,
                )
            }
            expect(build).not.toHaveBeenCalled()
        })

        test("rejects an empty key, signs offline, and fails closed after disconnect", async () => {
            const chain = new APTOS("http://127.0.0.1:9")
            await expect(chain.connectWallet("")).rejects.toBeInstanceOf(
                InvalidChainKeyError,
            )
            await expect(chain.connectWallet("   ")).rejects.toBeInstanceOf(
                InvalidChainKeyError,
            )

            const secret = privateKey()
            const account = await chain.connectWallet(secret)
            expect(account.accountAddress.toString()).toBe(
                Account.fromPrivateKey({
                    privateKey: new Ed25519PrivateKey(secret),
                }).accountAddress.toString(),
            )
            const signature = await chain.signMessage("offline")
            expect(signature.length).toBeGreaterThan(0)

            const balance = jest.spyOn(chain.aptos, "getAccountAPTAmount")
            await chain.disconnect()
            await expect(
                chain.getBalance(account.accountAddress.toString()),
            ).rejects.toBeInstanceOf(ChainDisconnectedError)
            expect(balance).not.toHaveBeenCalled()
        })
    })
})

describe("multichain RPC limits", () => {
    test("a bounded fetch rejects an oversized body", async () => {
        chainRpcLimits.maxResponseBytes = 1024
        chainRpcLimits.timeoutMs = 2_000
        const server = http.createServer((_req, res) => {
            res.end("x".repeat(8 * 1024))
        })
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()))
        try {
            const { port } = server.address() as AddressInfo
            const error = await createBoundedFetch("solana")(
                `http://127.0.0.1:${port}`,
            ).catch(caught => caught)
            expect(error).toBeInstanceOf(ChainRpcError)
            expect(error.reason).toBe("too_large")
        } finally {
            server.closeAllConnections()
            await new Promise<void>(resolve => server.close(() => resolve()))
        }
    })

    test("providers stop waiting on a silent RPC", async () => {
        chainRpcLimits.timeoutMs = 400
        const node = await hangServer()
        try {
            const started = Date.now()
            const results = await Promise.all([
                new SOLANA(node.url).connect(),
                new BTC(node.url, testnet).connect(),
                new NEAR(node.url).connect(),
                new TON(node.url).connect(),
                new MULTIVERSX(node.url).connect(),
                new APTOS(node.url).connect(),
            ])
            const elapsed = Date.now() - started
            expect(results).toEqual([false, false, false, false, false, false])
            expect(node.hits()).toBeGreaterThan(0)
            expect(elapsed).toBeGreaterThanOrEqual(300)
            expect(elapsed).toBeLessThan(3_000)
        } finally {
            await node.close()
        }
    }, 10_000)
})
