import {
    DirectSecp256k1HdWallet,
    DirectSecp256k1Wallet,
} from '@cosmjs/proto-signing'
import {
    SigningStargateClient,
    StargateClient,
    calculateFee,
} from '@cosmjs/stargate'
import { fromBase64, toBase64 } from '@cosmjs/encoding';
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx.js'

import { DefaultChain, IBCDefaultChain } from './types/defaultChain'
import {
    IBCConnectWalletOptions,
    IBCGetBalanceOptions,
    IBCPreparePayOptions,
    IBCSignTxOptions,
    IBCTransaction,
    IPayParams,
} from './types/interfaces'
import { required } from './utils'
import { createHash } from 'crypto';
import { Secp256k1, Secp256k1Signature } from '@cosmjs/crypto';
import * as bip39 from "@scure/bip39"
import * as bip32 from "@scure/bip32"
import { verifyInputWithinBounds } from "./chainGuards"
import { ChainDisconnectedError, ChainIdMismatchError, FeeCapError } from "./chainErrors"
import type { StdFee } from '@cosmjs/stargate'

/**
 * Highest gas limit signed by default. The gas comes from the RPC's
 * simulation, so this bounds the fee at this many gas units times the gas
 * price the caller set. A bank send simulates at about 100k gas.
 */
export const IBC_DEFAULT_MAX_GAS_LIMIT = 2_000_000

export interface IbcFeeCaps {
    /** Highest gas limit to sign; null for none. */
    maxGasLimit: number | null
    /**
     * Highest amount of any one fee coin to sign, in that coin's smallest
     * unit (e.g. uatom); null for none. Without it the fee is bounded by
     * `maxGasLimit` times the gas price.
     */
    maxTotalFee: bigint | null
}

export class IBC extends DefaultChain implements IBCDefaultChain {
    address: string = ''
    chainId: string = ''
    declare provider: StargateClient
    declare wallet: SigningStargateClient
    declare signer: DirectSecp256k1Wallet | DirectSecp256k1HdWallet

    // IBC options
    gasPrice: string = ''
    multiplier: number = 2.0
    feeCaps: IbcFeeCaps = {
        maxGasLimit: IBC_DEFAULT_MAX_GAS_LIMIT,
        maxTotalFee: null,
    }

    /** The chain the caller named; the RPC's report must match it. */
    private expectedChainId: string | undefined
    /** What the RPC or the signing client reported when it disagreed. */
    private mismatchedChainId: string | undefined
    /** Whether signing without a named chain has been warned about. */
    private warnedUnpinned = false
    /** Bumped by every connection change; a slower, older one is dropped. */
    private connectionGeneration = 0
    /** The endpoint the signing client was built on. */
    private walletRpcUrl: string | undefined

    constructor(rpc_url: string, chainId?: string) {
        super(rpc_url)
        this.name = 'ibc';
        this.expectedChainId = chainId || undefined
        if (chainId) this.chainId = chainId
    }

    /**
     * Like `IBC.create`, but for the chain the caller names: the RPC must
     * report `chainId`, or the instance is not connected and signs nothing.
     */
    static async createForChain<T extends IBC>(
        this: new (rpc_url: string, chainId?: string) => T,
        rpc_url: string,
        chainId: string,
    ): Promise<T> {
        const instance = new this(rpc_url, chainId)
        await instance.connect(rpc_url)
        return instance
    }

    /** Sets the fee ceilings checked before every signature; null lifts one. */
    setFeeCaps(caps: Partial<IbcFeeCaps>) {
        this.feeCaps = { ...this.feeCaps, ...caps }
    }

    /**
     * Points the instance at another RPC. The provider, url and chain id are
     * replaced together by the next `connect`, so a signature never pairs one
     * endpoint's chain id with another's provider.
     */
    override setRpc(rpc_url: string) {
        this.connectionGeneration++
        this.rpc_url = rpc_url;
        this.provider = null
        this.connected = false
    }

    /**
     * Connects to the RPC and reads its chain id. When a chain id was named
     * (constructor or `createForChain`), the RPC must report the same one:
     * otherwise the instance is not connected and refuses to sign.
     */
    // INFO: rpc_url used to avoid overwriting this.provider for test mocking
    async connect(rpc_url?: string) {
        const generation = ++this.connectionGeneration
        const url = rpc_url || this.rpc_url
        let provider = this.provider
        try {
            if (!provider || (rpc_url && rpc_url !== this.rpc_url)) {
                provider = await StargateClient.connect(url);
            }
            const chain_id = await provider.getChainId()
            // A later connect or setRpc owns the instance now
            if (generation !== this.connectionGeneration) return this.connected

            this.rpc_url = url
            this.provider = provider
            this.mismatchedChainId = undefined
            if (this.expectedChainId !== undefined && chain_id !== this.expectedChainId) {
                this.mismatchedChainId = chain_id
                this.chainId = this.expectedChainId
                this.connected = false
                console.error(new ChainIdMismatchError(this.name, this.expectedChainId, chain_id).message)
                return this.connected
            }
            this.chainId = chain_id
            this.connected = Boolean(chain_id)
        } catch (error) {
            if (generation === this.connectionGeneration) this.connected = false
        }

        return this.connected
    }

    /**
     * The signing client on the current endpoint: one built on an endpoint
     * that setRpc or connect has since replaced is rebuilt, so it never
     * signs with the old chain's account data.
     */
    private async signingClient(): Promise<SigningStargateClient> {
        if (this.wallet && this.signer && this.walletRpcUrl !== this.rpc_url) {
            this.wallet = await SigningStargateClient.connectWithSigner(this.rpc_url, this.signer)
            this.walletRpcUrl = this.rpc_url
        }
        return this.wallet
    }

    /**
     * Throws unless a signature now would be for the named chain: the RPC
     * and the signing client agreed with it. Without a named chain it signs
     * for the RPC's, and warns once.
     */
    protected async assertSigningChain(): Promise<string> {
        const signingChainId = await (await this.signingClient()).getChainId()
        if (this.expectedChainId === undefined) {
            // The signing client and the RPC must still name one chain
            if (this.connected && this.chainId && signingChainId !== this.chainId) {
                throw new ChainIdMismatchError(this.name, this.chainId, signingChainId)
            }
            if (!this.warnedUnpinned) {
                this.warnedUnpinned = true
                console.warn(
                    `[${this.name}] signing for whatever chain the RPC reports (${signingChainId}): ` +
                        "no chain id was named. Use IBC.createForChain() for a wallet that holds funds.",
                )
            }
            return signingChainId
        }
        if (this.mismatchedChainId !== undefined) {
            throw new ChainIdMismatchError(this.name, this.expectedChainId, this.mismatchedChainId)
        }
        if (!this.connected) {
            throw new ChainDisconnectedError(
                this.name,
                "IBC has not confirmed the named chain with the RPC. Call connect() before signing.",
            )
        }
        if (signingChainId !== this.expectedChainId) {
            throw new ChainIdMismatchError(this.name, this.expectedChainId, signingChainId)
        }
        return this.expectedChainId
    }

    async connectWallet(privateKey: string, options: IBCConnectWalletOptions, rpc_url?: string) {
        required(options.prefix, 'Address prefix not provided')
        required(options.gasPrice, 'Gas price not provided')

        // INFO: Store the gasPrice for preparePays and other methods
        this.gasPrice = options.gasPrice

        // INFO: Check if privateKey is a mnemonic or a private key
        const isPrivateKey = privateKey.split(' ').length === 1

        // INFO: Create a signer using the appropriate wallet
        if (isPrivateKey) {
            // TODO: Test this block!
            const buffer = Buffer.from(privateKey, 'hex')
            this.signer = await DirectSecp256k1Wallet.fromKey(
                buffer,
                options.prefix
            )
        } else {
            this.signer = await DirectSecp256k1HdWallet.fromMnemonic(
                privateKey,
                {
                    prefix: options.prefix,
                }
            )
        }

        // INFO: Store the address as .getAddress can't be async
        const wallet_accounts = await this.signer.getAccounts()
        const this_account = wallet_accounts.find((account) =>
            account.address.startsWith(options.prefix)
        )

        if (this_account) {
            this.address = this_account.address
        } else {
            throw new Error(`No account found for prefix: ${options.prefix}`)
        }

        if (rpc_url && rpc_url !== this.rpc_url) {
            this.setRpc(rpc_url);
            await this.connect(rpc_url)
        } else if (!this.provider) {
            await this.connect()
        }

        const wallet = await SigningStargateClient.connectWithSigner(
            this.rpc_url,
            this.signer
        )
        const walletChainId = await wallet.getChainId()
        if (this.expectedChainId !== undefined && walletChainId !== this.expectedChainId) {
            throw new ChainIdMismatchError(this.name, this.expectedChainId, walletChainId)
        }
        this.wallet = wallet
        this.walletRpcUrl = this.rpc_url
        this.chainId = walletChainId

        return this.wallet
    }

    getAddress() {
        return this.address
    }

    /**
     * Get the balance of the address
     * @param address The address
     * @param options Specify the denomination of the token
     * @returns The balance of the address in the specified denomination
     */
    async getBalance(address: string, options: IBCGetBalanceOptions) {
        required(this.provider, 'Provider not connected')

        const coins = await this.provider.getBalance(address, options.denom)
        return coins.amount
    }

    getEmptyTransaction(): IBCTransaction {
        return {
            signerAddress: this.getAddress(),
            messages: [
                {
                    typeUrl: '/cosmos.bank.v1beta1.MsgSend',
                    value: {
                        fromAddress: this.getAddress(),
                        toAddress: '',
                        amount: [{ denom: '', amount: '' }],
                    },
                },
            ],
            // INFO: Fees are to be estimated when filling the tx
            fee: null,
            memo: '',
        }
    }

    async preparePay(
        receiver: string,
        amount: string,
        options: IBCPreparePayOptions
    ) {
        // INFO: Call preparePays with a single payment
        const tx = await this.preparePays(
            [{ address: receiver, amount }],
            options
        )
        return tx[0]
    }

    /**
     * Prepare multiple payments
     * @param payments An array of payments
     * @param options Specifies the denomination of the token
     * @returns An array of signed transactions
     */
    async preparePays(payments: IPayParams[], options: IBCPreparePayOptions) {
        // INFO: Create an array of transactions
        const txs = payments.map((payment) => {
            const tx = this.getEmptyTransaction()

            // INFO: Fill the tx
            tx.messages[0].value.toAddress = payment.address

            tx.messages[0].value.amount = [
                {
                    denom: options.denom,
                    amount: payment.amount as string,
                },
            ]
            return tx
        })

        // Each tx is simulated on its own: one estimate reused for the batch
        // would be another transaction's gas.
        for (const tx of txs) {
            tx.fee = await this.estimateTxFee(tx)
        }

        // INFO: Sign and return the txs
        return await this.signTransactions(txs)
    }

    override async signMessage(message: string, options?: { privateKey?: string }): Promise<string> {
        required(options && options?.privateKey, "Wallet not connected")

        // Check if privateKey is a mnemonic or raw private key
        const isMnemonic = options.privateKey.includes(' ')

        let privateKey: Uint8Array
        let publicKey: Uint8Array

        if (isMnemonic) {
            const seed = bip39.mnemonicToSeedSync(options.privateKey)
            const hdkey = bip32.HDKey.fromMasterSeed(seed)
            const derivedKey = hdkey.derive("m/44'/118'/0'/0/0")
            privateKey = derivedKey.privateKey!
            publicKey = derivedKey.publicKey!
        } else {
            const privateKeyBytes = Buffer.from(options.privateKey, 'hex')
            const keypair = await Secp256k1.makeKeypair(privateKeyBytes)
            privateKey = privateKeyBytes
            publicKey = Secp256k1.compressPubkey(keypair.pubkey)
        }

        const messageHash = createHash('sha256').update(message).digest()
        const signObj = await Secp256k1.createSignature(messageHash, privateKey)
        const fixedLengthData = signObj.toFixedLength()
        const base64Signature = toBase64(fixedLengthData)
        const base64PublicKey = toBase64(publicKey)

        // Return signature|publicKey so both can be extracted
        return `${base64Signature}|${base64PublicKey}`
    }

    override async verifyMessage(message: string, signature: string, publicKey: string): Promise<boolean> {
        if (!verifyInputWithinBounds(message, signature, publicKey)) return false
        const signatureBytes = fromBase64(signature.split("|")[0]);
        const rAndSBytes = signatureBytes.slice(0, 64);
        const publicKeyBytes = fromBase64(publicKey);
        const signatureObj = Secp256k1Signature.fromFixedLength(rAndSBytes);
        const messageHash = createHash('sha256').update(message).digest();
        const isVerified = await Secp256k1.verifySignature(signatureObj, messageHash, publicKeyBytes);

        return isVerified;
    }

    async signTransaction(tx: IBCTransaction, options?: IBCSignTxOptions) {
        // INFO: Call signTransactions with a single tx
        const signed_txs = await this.signTransactions([tx], options)
        return signed_txs[0]
    }

    /**
     * Estimate the fee for a transaction: the RPC's simulated gas times the
     * multiplier, at the caller's gas price. Throws `FeeCapError` when the
     * RPC reports gas that is not a positive number or a fee over the caps.
     * @param tx The transaction
     * @returns The estimate fee for the transaction
     */
    private async estimateTxFee(tx: IBCTransaction) {
        const signerAddress = this.getAddress()
        const gasEstimate: unknown = await (await this.signingClient()).simulate(
            signerAddress,
            tx.messages,
            tx.memo
        )
        if (typeof gasEstimate !== 'number' || !Number.isFinite(gasEstimate) || gasEstimate <= 0) {
            throw new FeeCapError(
                this.name,
                `the RPC simulated ${String(gasEstimate)} gas, which is not a positive number. Nothing was signed.`,
            )
        }

        const gasLimit = Math.ceil(gasEstimate * this.multiplier)
        const fee = calculateFee(gasLimit, this.gasPrice)
        this.assertFeeWithinCaps(fee)
        return fee
    }

    /**
     * Throws when `fee` asks for more gas, or any coin of it more, than the
     * fee caps allow.
     */
    private assertFeeWithinCaps(fee: StdFee) {
        const { maxGasLimit, maxTotalFee } = this.feeCaps
        if (maxGasLimit !== null) {
            const gas = /^\d+$/.test(String(fee.gas)) ? BigInt(fee.gas) : null
            if (gas === null || gas > BigInt(maxGasLimit)) {
                throw new FeeCapError(
                    this.name,
                    `gas limit ${fee.gas} is over the cap of ${maxGasLimit}. Nothing was signed.`,
                )
            }
        }
        if (maxTotalFee === null) return
        for (const coin of fee.amount) {
            const amount = /^\d+$/.test(String(coin.amount)) ? BigInt(coin.amount) : null
            if (amount === null || amount > maxTotalFee) {
                throw new FeeCapError(
                    this.name,
                    `fee of ${coin.amount}${coin.denom} is over the cap of ${maxTotalFee}. Nothing was signed.`,
                )
            }
        }
    }

    async signTransactions(
        transactions: IBCTransaction[],
        options?: IBCSignTxOptions
    ) {
        required(this.wallet, 'Wallet not connected')

        if (options?.privateKey) {
            const { privateKey, ...connectOptions } = options
            await this.connectWallet(privateKey, connectOptions)
        }

        // Every fee is checked before any transaction is signed
        for (const tx of transactions) {
            if (tx.fee) this.assertFeeWithinCaps(tx.fee)
        }

        const chainId = await this.assertSigningChain()

        // NOTE: Sequence management happens here
        // INFO: Get account on network
        const address = this.getAddress()
        const account = await this.wallet.getAccount(address)

        if (!account) {
            throw new Error(`Account ${address} not found`)
        }

        // INFO: Store the current sequence
        let current_sequence = account.sequence

        const signed_txs = transactions.map(async (tx) => {
            const signerInfo = {
                sequence: current_sequence,
                accountNumber: account.accountNumber,
                chainId,
            }

            if (tx.fee === null) {
                // INFO: Throw an error if fee is not set
                console.error('Fee not set for tx: ', tx)
                throw new Error('Fee not set for tx')
            }

            // INFO: Increment the sequence for next round
            current_sequence++

            // INFO: Sign the tx
            const signed_tx = await this.wallet.sign(
                tx.signerAddress,
                tx.messages,
                tx.fee,
                tx.memo,
                signerInfo
            )

            // INFO: Convert raw tx to bytes array (Ready for broadcast)
            const tx_bytes = TxRaw.encode(signed_tx).finish()
            return tx_bytes
        })

        // INFO: Return the signed transactions
        return await Promise.all(signed_txs)
    }

    override async disconnect() {
        this.resetInstance()
        this.address = ''
        this.gasPrice = ''
        return !this.connected
    }

    // SECTION: Unimplemented methods
    async ibcSend() {
        // TODO: Implement IBC send
        // REFERENCE: https://github.com/cosmos/cosmjs/blob/33271bc51c/packages/stargate/src/signingstargateclient.ts#L246
        throw new Error('Method not implemented')
    }
}
