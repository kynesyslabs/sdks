import {
    InMemorySigner,
    KeyPair,
    Near,
    transactions as actions,
    Signer,
    utils,
} from "near-api-js"
import bigInt from "big-integer"
import { IPayOptions } from "."
import { _required as required } from "@/websdk"
import { DefaultChain } from "./types/defaultChain"
import { Transaction } from "near-api-js/lib/transaction.js"
import * as nearUtilsNamespace from "@near-js/utils"
import * as bip39 from "@scure/bip39"
import { wordlist as englishWordlist } from "@scure/bip39/wordlists/english.js"
import { bs58 } from "@project-serum/anchor/dist/cjs/utils/bytes/index.js"
import nacl from "tweetnacl"
import * as naclUtilNamespace from "tweetnacl-util"
import { derivePath } from "ed25519-hd-key"

import { InvalidAmountError, InvalidChainAddressError, InvalidChainKeyError } from "./chainErrors"
import { assertNonEmptySecret, assertRpcReady, rethrowChainGuard, verifyInputWithinBounds } from "./chainGuards"
import { installBoundedJsonRpc } from "./rpcLimits"

type NearUtils = typeof import("@near-js/utils")
type NaclUtil = typeof import("tweetnacl-util")

const nearUtilsDefault = (nearUtilsNamespace as unknown as { default?: NearUtils }).default
const nearUtils = "baseDecode" in nearUtilsNamespace ? nearUtilsNamespace : nearUtilsDefault
const naclUtilDefault = (naclUtilNamespace as unknown as { default?: NaclUtil }).default
const naclUtil = "decodeUTF8" in naclUtilNamespace ? naclUtilNamespace : naclUtilDefault
if (!nearUtils || !naclUtil) throw new TypeError("NEAR encoding dependencies are unavailable")
const { decodeUTF8 } = naclUtil
const { baseDecode, parseNearAmount } = nearUtils

// NEAR BIP44 derivation path (coin type 397)
const NEAR_DERIVATION_PATH = "m/44'/397'/0'"
const NEAR_NAMED_ACCOUNT =
    /^(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/

function assertNearAccountId(accountId: string): string {
    if (typeof accountId !== "string" || accountId.trim() === "") {
        throw new InvalidChainAddressError("near", "NEAR account id is empty")
    }
    const id = accountId.trim()
    if (/^0{64}$/.test(id)) {
        throw new InvalidChainAddressError("near", "NEAR account id is the zero address")
    }
    const implicit = /^[0-9a-f]{64}$/.test(id)
    if (!implicit && (id.length < 2 || id.length > 64 || !NEAR_NAMED_ACCOUNT.test(id))) {
        throw new InvalidChainAddressError("near", "NEAR account id is invalid")
    }
    return id
}

function nearYocto(amount: number | string): string {
    const raw = typeof amount === "number" ? String(amount) : String(amount ?? "").trim()
    let yocto: string | null
    try {
        yocto = parseNearAmount(raw)
    } catch {
        throw new InvalidAmountError("near", "NEAR transfer amount is invalid")
    }
    if (yocto == null) {
        throw new InvalidAmountError("near", "NEAR transfer amount is required")
    }
    let value: bigint
    try {
        value = BigInt(yocto)
    } catch {
        throw new InvalidAmountError("near", "NEAR transfer amount is invalid")
    }
    if (value <= 0n) {
        throw new InvalidAmountError("near", "NEAR transfer amount must be greater than zero")
    }
    return yocto
}

export class NEAR extends DefaultChain {
    networkId: string
    accountId: string
    override provider: Near
    override signer: Signer
    override wallet: KeyPair

    actions: typeof actions = actions

    constructor(rpc_url: string, networkId: string = "testnet") {
        super(rpc_url)

        this.name = "near"
        this.networkId = networkId
        this.setRpc(rpc_url, networkId)
    }

    static override async create<T extends DefaultChain>(
        this: new (rpc_url: string, networkId?: string) => T,
        rpc_url: string,
        networkId?: string,
    ): Promise<T> {
        const instance = new this(rpc_url, networkId)

        if (rpc_url) {
            await instance.connect()
        }

        return instance
    }

    override setRpc(rpc_url: string, networkId: string = "testnet"): void {
        this.rpc_url = rpc_url
        this.networkId = networkId
        this.provider = new Near({
            networkId: this.networkId,
            nodeUrl: this.rpc_url,
        })
        installBoundedJsonRpc(this.provider?.connection?.provider)
    }

    async connect() {
        if (!this.rpc_url || !this.provider) {
            this.connected = false
            return false
        }
        try {
            const status = await this.provider.connection.provider.status()
            this.connected = !!status
        } catch (error) {
            this.connected = false
        }

        return this.connected
    }

    getAddress(): string {
        return this.wallet.getPublicKey().toString()
    }

    async getBalance(address: string, options?: {}) {
        const accountId = assertNearAccountId(address)
        assertRpcReady("near", this.rpc_url, this.provider)
        const account = await this.provider.account(accountId)
        const balance = await account.getAccountBalance()
        return balance.total
    }

    async connectWallet(
        privateKey: string,
        options: {
            /**
             * The accountId to use with this private key
             */
            accountId: string,
            networkId?: string,
        },
    ) {
        const secret = assertNonEmptySecret("near", privateKey, "NEAR private key")
        const accountId = assertNearAccountId(options?.accountId ?? "")

        if (secret.startsWith("ed25519:")) {
            try {
                this.wallet = KeyPair.fromString(secret as any)
            } catch (error) {
                rethrowChainGuard(error)
                throw new InvalidChainKeyError("near", "NEAR private key is invalid")
            }
        } else {
            try {
                if (!bip39.validateMnemonic(secret, englishWordlist)) {
                    throw new InvalidChainKeyError("near", "NEAR mnemonic is invalid")
                }
                const seed = bip39.mnemonicToSeedSync(secret)
                const seedHex = Buffer.from(seed).toString("hex")
                const { key: derivedKey } = derivePath(NEAR_DERIVATION_PATH, seedHex)
                const base58PrivateKey = bs58.encode(derivedKey)
                this.wallet = KeyPair.fromString(`ed25519:${base58PrivateKey}` as any)
            } catch (error) {
                rethrowChainGuard(error)
                throw new InvalidChainKeyError("near", "NEAR mnemonic is invalid")
            }
        }
        this.accountId = accountId
        this.networkId = options?.networkId ?? this.networkId

        this.signer = await InMemorySigner.fromKeyPair(
            this.networkId,
            this.accountId,
            this.wallet,
        )
        return this.wallet
    }

    async preparePays(payments: IPayOptions[], options?: {}) {
        const transfers = payments.map(payment => ({
            receiverId: assertNearAccountId(payment.address),
            yocto: nearYocto(payment.amount),
        }))
        required(this.wallet, "Wallet not connected")
        required(this.accountId, "AccountId is required")
        assertRpcReady("near", this.rpc_url, this.provider)

        const txs = transfers.map(payment => {
            return new Transaction({
                receiverId: payment.receiverId,
                actions: [actions.transfer(BigInt(payment.yocto))],
                signerId: this.accountId,
                publicKey: this.wallet.getPublicKey(),
            })
        })

        return await this.signTransactions(txs)
    }

    async signTransactions(
        txs: Transaction[],
        options?: { privateKey?: string },
    ) {
        required(this.signer, "Wallet not connected")
        required(this.accountId, "AccountId is required")
        assertRpcReady("near", this.rpc_url, this.provider)

        const publicKey = this.wallet.getPublicKey().toString()
        const account = await this.provider.account(this.accountId)
        const info = await account.getAccessKeys()

        let currentNonce = info.find(key => key.public_key === publicKey)
            ?.access_key.nonce

        if (!currentNonce) {
            throw new Error(
                "Failed to get the account nonce for accountId: " +
                this.accountId,
            )
        }

        const block = await this.provider.connection.provider.block({
            finality: "final",
        })
        const lastBlockHash = block.header.hash

        return Promise.all(
            txs.map(async tx => {
                currentNonce = bigInt(currentNonce).add(1) as any
                tx.nonce = currentNonce
                tx.blockHash = baseDecode(lastBlockHash)

                const res = await actions.signTransaction(
                    tx,
                    this.signer,
                    this.accountId,
                    this.networkId,
                )

                // INFO: The `signTransaction` method returns an array with the hash and the signed tx
                // We return the signed tx
                return res[1].encode()
            }),
        )
    }

    async preparePay(receiver: string, amount: string, options?: any) {
        const txs = await this.preparePays(
            [{ address: receiver, amount }],
            options,
        )
        return txs[0]
    }

    async signTransaction(tx: Transaction, options?: any) {
        const txs = await this.signTransactions([tx], options)
        return txs[0]
    }

    getEmptyTransaction() {
        required(this.accountId, "AccountId is required")
        required(this.wallet, "Wallet not connected")

        return new Transaction({
            receiverId: "",
            actions: [],
            nonce: null,
            signerId: this.accountId,
            blockHash: "",
            publicKey: this.wallet.getPublicKey(),
        })
    }

    /**
     * Create a new account
     * @param accountId The new accountId
     * @param amount The amount of Ⓝ to deposit to the new account
     * @param options Specify the curve to use when generating the key pair for the new account
     * @returns The signed transaction for creating the new account on Near, and its key pair
     */
    async createAccount(
        accountId: string,
        amount: string,
        options?: {
            curve?: "ed25519" | "secp256k1"
        },
    ) {
        const receiverId = assertNearAccountId(accountId)
        const yocto = nearYocto(amount)
        const newAccountKey = KeyPair.fromRandom(options?.curve || "ed25519")

        const tx = this.getEmptyTransaction()
        tx.receiverId = receiverId
        tx.actions = [
            actions.createAccount(),
            actions.transfer(bigInt(yocto) as any),
            actions.addKey(
                newAccountKey.getPublicKey(),
                actions.fullAccessKey(),
            ),
        ]
        const signedTx = await this.signTransaction(tx)

        return {
            signedTx,
            keyPair: newAccountKey,
        }
    }

    async deleteAccount(beneficiallyId: string) {
        const receiverId = assertNearAccountId(beneficiallyId)
        const tx = this.getEmptyTransaction()
        tx.receiverId = receiverId
        tx.actions = [actions.deleteAccount(receiverId)]
        return await this.signTransaction(tx)
    }

    // INFO Signing a message
    async signMessage(
        message: string,
        options?: { privateKey?: string },
    ): Promise<string> {
        if (options?.privateKey !== undefined) {
            assertNonEmptySecret("near", options.privateKey, "NEAR private key")
        }
        required(this.wallet || options?.privateKey, "Wallet not connected")
        let wallet = this.wallet
        const messageBytes = decodeUTF8(message)
        const signature = wallet.sign(messageBytes);
        const signatureString = utils.serialize.base_encode(signature.signature);

        return signatureString;
    }

    // INFO Verifying a message
    override async verifyMessage(
        message: string,
        signature: string,
        publicKey: string,
    ): Promise<boolean> {
        if (!verifyInputWithinBounds(message, signature, publicKey)) return false
        const signatureDecoded = utils.serialize.base_decode(signature);
        const publicKeyObject = utils.key_pair.PublicKey.from(publicKey);
        const publicKeyDecoded = new Uint8Array(publicKeyObject.data);
        const messageBytes = decodeUTF8(message);

        const isValid = nacl.sign.detached.verify(
            messageBytes,
            signatureDecoded,
            publicKeyDecoded
        );

        return isValid;
    }
}
