import {
    Address,
    AnchorProvider,
    Idl,
    Program,
    Wallet,
} from "@project-serum/anchor"
import {
    Connection,
    Keypair,
    LAMPORTS_PER_SOL,
    PublicKey,
    SystemProgram,
    Transaction,
    TransactionInstruction,
    TransactionMessage,
    VersionedTransaction,
} from "@solana/web3.js"

// nacl is needed for signing and verifying messages
import nacl from "tweetnacl"
import naclUtil from "tweetnacl-util"

import BigNumber from "bignumber.js"
import base58 from "bs58"
import * as bip39 from "bip39"
import { HDKey } from "micro-ed25519-hdkey"

import { ns64, struct, u32 } from "@solana/buffer-layout"
import { DefaultChain, SolanaDefaultChain } from "./types/defaultChain"
import {
    IPayParams,
    SolanaReadAccountDataOptions,
    SolanaRunRawProgramParams,
    SolanarunProgramParams,
} from "./types/interfaces"
import { required } from "./utils"
import { sign } from "@ton/crypto"
import { InvalidAmountError, InvalidChainAddressError, InvalidChainKeyError } from "./chainErrors"
import { assertNonEmptySecret, assertRpcReady, rethrowChainGuard, verifyInputWithinBounds } from "./chainGuards"
import { createBoundedFetch } from "./rpcLimits"

const { decodeBase64, decodeUTF8, encodeBase64 } = naclUtil
const MAX_TRANSFER_LAMPORTS = ((1n << 64n) - 1n).toString()
const solanaRpcFetch = createBoundedFetch("solana")

function assertSolanaAddress(address: string | PublicKey): PublicKey {
    if (address instanceof PublicKey) {
        if (address.equals(PublicKey.default)) {
            throw new InvalidChainAddressError(
                "solana",
                "Solana address is the zero address",
            )
        }
        return address
    }
    if (typeof address !== "string" || address.trim() === "") {
        throw new InvalidChainAddressError("solana", "Solana address is empty")
    }
    let key: PublicKey
    try {
        key = new PublicKey(address.trim())
    } catch {
        throw new InvalidChainAddressError("solana", "Solana address is invalid")
    }
    if (key.equals(PublicKey.default)) {
        throw new InvalidChainAddressError(
            "solana",
            "Solana address is the zero address",
        )
    }
    return key
}

function assertSolanaLamports(amount: number | string): bigint {
    const lamports = new BigNumber(amount).times(LAMPORTS_PER_SOL)
    if (
        !lamports.isFinite() ||
        !lamports.isInteger() ||
        lamports.lte(0) ||
        lamports.gt(MAX_TRANSFER_LAMPORTS)
    ) {
        throw new InvalidAmountError(
            "solana",
            "SOL payment amount must be a positive whole number of lamports in the u64 range",
        )
    }
    return BigInt(lamports.toFixed())
}

function keypairFromBase58(secret: string): Keypair {
    try {
        return Keypair.fromSecretKey(base58.decode(secret))
    } catch (error) {
        rethrowChainGuard(error)
        throw new InvalidChainKeyError("solana", "Solana private key is invalid")
    }
}

/* LICENSE

© 2023 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/

// LINK https://docs.solana.com/developing/clients/javascript-api

// INTERFACES (TO BE MOVED)
interface SignTxOptions {
    /**
     * The private key to sign the transaction with, instead of the connected wallet.
     */
    privateKey?: string
}

export class SOLANA extends DefaultChain implements SolanaDefaultChain {
    private static instance: SOLANA

    declare wallet: Keypair
    declare provider: Connection

    constructor(rpc_url: string) {
        super(rpc_url)
        this.name = "solana"
    }

    override setRpc(rpc_url: string): void {
        this.rpc_url = rpc_url
        this.provider = new Connection(this.rpc_url, {
            confirmTransactionInitialTimeout: 15000,
            fetch: solanaRpcFetch,
        })
    }

    async connect() {
        if (!this.rpc_url || !this.provider) {
            this.connected = false
            return false
        }
        try {
            const version = await this.provider.getVersion()
            this.connected = Number.isInteger(version["feature-set"])
        } catch (error) {
            this.connected = false
        }

        return this.connected
    }

    // async disconnect() {
    //     this.resetInstance()
    //     return true
    // }

    async createWallet() {
        const keypair = Keypair.generate()

        return {
            address: keypair.publicKey.toBase58(),
            secretKey: base58.encode(keypair.secretKey),
            keypair: keypair,
        }
    }
    // ANCHOR Public methods
    async connectWallet(privateKey: string, accountIndex: number = 0) {
        const secret = assertNonEmptySecret(
            "solana",
            privateKey,
            "Solana private key",
        )

        try {
            // INFO: Check if the input is a mnemonic phrase (contains spaces)
            const isMnemonic = secret.includes(" ")

            // INFO: Derive as BIP44 format
            if (isMnemonic) {
                // INFO: Convert mnemonic to seed using BIP39
                const seed = bip39.mnemonicToSeedSync(secret, "")
                // INFO: Create HD key from master seed
                const hd = HDKey.fromMasterSeed(seed.toString("hex"))
                // INFO: Derive keypair using Solana BIP44 path: m/44'/501'/{accountIndex}'/0'
                const path = `m/44'/501'/${accountIndex}'/0'`
                this.wallet = Keypair.fromSeed(hd.derive(path).privateKey)
                return this.wallet
            }

            // INFO: Treat as base58 encoded private key
            this.wallet = keypairFromBase58(secret)
            return this.wallet
        } catch (error) {
            rethrowChainGuard(error)
            throw new InvalidChainKeyError("solana", "Solana private key is invalid")
        }
    }

    async getBalance(address: string) {
        const publicKey = assertSolanaAddress(address)
        assertRpcReady("solana", this.rpc_url, this.provider)
        const balance = await this.provider.getBalance(publicKey)
        return balance.toString()
    }

    // Signing messages using tweetnacl and a keypair
    override async signMessage(
        message: string,
        options?: { privateKey?: string },
    ): Promise<string> {
        if (options?.privateKey !== undefined) {
            assertNonEmptySecret("solana", options.privateKey, "Solana private key")
        }
        required(this.wallet || options?.privateKey, "Wallet not connected")
        // Encoding the message
        const messageBytes = decodeUTF8(message)
        let signers = [this.wallet]
        if (options?.privateKey) {
            signers = [keypairFromBase58(options.privateKey.trim())]
        }
        // Signing the message
        const signedBytes = nacl.sign.detached(
            messageBytes,
            signers[0].secretKey,
        )
        return encodeBase64(signedBytes)
    }

    // Verifying messages using tweetnacl and a keypair
    override async verifyMessage(
        message: string,
        signature: string,
        publicKey: string,
    ): Promise<boolean> {
        if (!verifyInputWithinBounds(message, signature, publicKey)) return false
        // converting base58 to bytes
        const messageBytes = decodeUTF8(message)
        const publicKeyBytes = base58.decode(publicKey)
        const signatureBytes = decodeBase64(signature)

        // verifying the message
        return nacl.sign.detached.verify(
            messageBytes,
            signatureBytes,
            publicKeyBytes,
        )
    }

    override async signTransaction(
        tx: VersionedTransaction,
        options?: SignTxOptions,
    ) {
        required(this.wallet, "Wallet not connected")
        // LINK https://docs.shyft.to/tutorials/how-to-sign-transactions-on-solana
        // NOTE Due to the above, the transaction is signed and sent at the same time.
        // tx.addSignature()
        const txs = await this.signTransactions([tx], options)
        return txs[0]
    }

    async signTransactions(
        transactions: VersionedTransaction[],
        options?: SignTxOptions,
    ) {
        if (options?.privateKey !== undefined) {
            assertNonEmptySecret("solana", options.privateKey, "Solana private key")
        }
        required(
            this.wallet || (options && options.privateKey),
            "Wallet not connected",
        )
        let signers = [this.wallet]

        if (options && options.privateKey) {
            signers = [keypairFromBase58(options.privateKey.trim())]
        }

        return transactions.map(tx => {
            tx.sign(signers)
            return tx.serialize()
        })
    }

    getAddress() {
        required(this.wallet, "Wallet not connected")
        return this.wallet.publicKey.toBase58()
    }

    getEmptyTransaction() {
        const vmsg = new TransactionMessage({
            payerKey: this.wallet.publicKey,
            recentBlockhash: "",
            instructions: [],
        }).compileToV0Message()

        return new VersionedTransaction(vmsg)
    }

    async preparePay(
        receiver: string,
        amount: string,
        options?: SignTxOptions,
    ) {
        const tx = await this.preparePays(
            [{ address: receiver, amount }],
            options,
        )
        return tx[0]
    }

    async preparePays(payments: IPayParams[], options?: SignTxOptions) {
        const destinations = payments.map(payment => ({
            toPubkey: assertSolanaAddress(payment.address),
            lamports: assertSolanaLamports(payment.amount),
        }))
        if (options?.privateKey !== undefined) {
            assertNonEmptySecret("solana", options.privateKey, "Solana private key")
        }
        assertRpcReady("solana", this.rpc_url, this.provider)
        required(
            this.wallet || options?.privateKey,
            "Wallet not connected",
        )

        const blockInfo = await this.provider.getLatestBlockhash()

        const transactions = destinations.map(payment => {
            // create a transfer instruction
            const transferIx = SystemProgram.transfer({
                fromPubkey: this.wallet.publicKey,
                toPubkey: payment.toPubkey,
                lamports: payment.lamports,
            })

            // compile the instruction into a message
            const vmsg = new TransactionMessage({
                instructions: [transferIx],
                payerKey: this.wallet.publicKey,
                recentBlockhash: blockInfo.blockhash,
            }).compileToV0Message()

            // create a versioned transaction
            return new VersionedTransaction(vmsg)
        })

        // sign the transactions
        return this.signTransactions(transactions, options)
    }

    // SECTION: Programs
    async getProgramIdl(programId: Address) {
        assertRpcReady("solana", this.rpc_url, this.provider)
        const provider = {
            connection: this.provider,
        }

        // @ts-ignore
        return await Program.fetchIdl(programId, provider)
    }

    async fetchAccount(
        address: Address,
        options: SolanaReadAccountDataOptions,
    ) {
        assertRpcReady("solana", this.rpc_url, this.provider)
        let programId = options.programId
        let idl = options.idl as Idl

        if (!programId) {
            // INFO: Fetch the program ID from the account
            const accInfo = await this.provider.getAccountInfo(
                new PublicKey(address),
            )

            programId = accInfo.owner
        }

        if (!idl) {
            // INFO: Fetch the IDL from the network
            idl = await this.getProgramIdl(programId)
        }

        const program = new Program(idl, programId, {
            // @ts-ignore
            connection: this.provider,
        })

        return await program.account[options.name].fetch(address)
    }

    async runAnchorProgram(programId: string, params: SolanarunProgramParams) {
        assertRpcReady("solana", this.rpc_url, this.provider)
        // REVIEW: Do we need to connect our wallet with the anchor provider?
        const pid = new PublicKey(programId)
        // @ts-ignore
        const anchorProvider = new AnchorProvider(this.provider, null, {})

        let idl = params.idl as Idl

        if (!idl) {
            // The IDL lays out the instruction that gets signed, so one
            // served by the RPC lets the RPC choose that layout.
            if (!params.allowRpcIdl) {
                throw new Error(
                    "runAnchorProgram: pass the program's idl, or set allowRpcIdl to sign an instruction laid out by an IDL the RPC serves",
                )
            }
            idl = await this.getProgramIdl(programId)
        }

        if (!idl) {
            // INFO: If no IDL is found, throw an error
            throw new Error("No IDL found for this program")
        }

        // INFO: Get the IDL and create program interface
        const program = new Program(idl, pid, anchorProvider)

        // INFO: construct the transaction
        const ix = program.methods[params.instruction]
        // calling the method with undefined throws an error, so prevent it
        const _ix = params.args ? ix(params.args) : ix()
        const tx = await _ix.accounts(params.accounts).transaction()

        // INFO: Add fee payer and validity data
        tx.feePayer = params.feePayer
        const block = await this.provider.getLatestBlockhash()
        tx.recentBlockhash = block.blockhash
        tx.lastValidBlockHeight = block.lastValidBlockHeight

        // INFO: Sign and return the tx
        tx.sign(...params.signers)
        return tx.serialize()
    }

    async runRawProgram(programId: Address, params: SolanaRunRawProgramParams) {
        assertRpcReady("solana", this.rpc_url, this.provider)
        // INFO: Set fee payer
        const tx = new Transaction({
            feePayer: params.feePayer,
        })

        // INFO: Locate the instruction
        const ix = {
            index: params.instructionIndex,
            // @ts-expect-error
            layout: struct([u32("instruction"), ns64(params.instructionName)]),
        }

        // INFO: Encode the instruction and its parameters
        // Create an empty buffer
        let data = Buffer.alloc(ix.layout.span)
        let layoutFields = Object.assign(
            {
                instruction: ix.index,
            },
            params.params,
        )
        // Write the data to the buffer
        ix.layout.encode(layoutFields, data)

        // INFO: Add the instruction to the transaction
        tx.add(
            new TransactionInstruction({
                keys: params.keys,
                programId: new PublicKey(programId),
                data: data,
            }),
        )

        // INFO: Add validity information
        const block = await this.provider.getLatestBlockhash()
        tx.recentBlockhash = block.blockhash
        tx.lastValidBlockHeight = block.lastValidBlockHeight

        // INFO: Sign and return the transaction
        tx.sign(...params.signers)
        return tx.serialize()
    }

    // SECTION: Singleton methods

    static getInstance(): SOLANA | null {
        if (!SOLANA.instance) {
            return null
        }

        return SOLANA.instance
    }

    static createInstance(rpc_url: string): SOLANA {
        if (!SOLANA.instance) {
            SOLANA.instance = new SOLANA(rpc_url)
        }

        return SOLANA.instance
    }
}
