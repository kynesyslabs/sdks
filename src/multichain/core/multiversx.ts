import {
    Account,
    Address,
    GasEstimator,
    IPlainTransactionObject,
    TokenTransfer,
    Transaction,
    TransferTransactionsFactory,
    UserVerifier,
} from "@multiversx/sdk-core"
import { ExtensionProvider } from "@multiversx/sdk-extension-provider"
import { ApiNetworkProvider } from "@multiversx/sdk-network-providers"
import { INetworkProvider } from "@multiversx/sdk-network-providers/out/interface"
import { UserSigner, UserSecretKey } from "@multiversx/sdk-wallet"
import bech32 from 'bech32';

import {
    DefaultChain,
    EGLDSignTxOptions,
    IPayOptions,
    required,
} from "@/multichain/core"
import BigNumber from "bignumber.js"
import {
    ChainDisconnectedError,
    ChainIdMismatchError,
    InvalidAmountError,
    InvalidChainAddressError,
    InvalidChainKeyError,
} from "./chainErrors"
import { assertNonEmptySecret, assertRpcReady, rethrowChainGuard, verifyInputWithinBounds } from "./chainGuards"
import { axiosRpcConfig } from "./rpcLimits"

function assertEgldAddress(address: string): Address {
    if (typeof address !== "string" || address.trim() === "") {
        throw new InvalidChainAddressError("egld", "MultiversX address is empty")
    }
    let parsed: Address
    try {
        parsed = new Address(address.trim())
    } catch {
        throw new InvalidChainAddressError("egld", "MultiversX address is invalid")
    }
    if (parsed.isEmpty() || parsed.equals(Address.Zero())) {
        throw new InvalidChainAddressError("egld", "MultiversX address is the zero address")
    }
    return parsed
}

function assertEgldAmount(amount: number | string): string {
    const raw = typeof amount === "number" ? String(amount) : String(amount ?? "").trim()
    const value = new BigNumber(raw)
    if (!value.isFinite() || value.lte(0)) {
        throw new InvalidAmountError("egld", "EGLD amount must be greater than zero")
    }
    const rawUnits = value.shiftedBy(18)
    if (!rawUnits.isInteger()) {
        throw new InvalidAmountError(
            "egld",
            "EGLD amount has more than 18 decimal places",
        )
    }
    return raw
}

export class MULTIVERSX extends DefaultChain {
    declare provider: INetworkProvider
    declare wallet: UserSigner | ExtensionProvider
    chainId: string = ""

    /** The chain the caller named; the RPC's report must match it. */
    private expectedChainId: string | undefined
    /** What the RPC reported when it disagreed with expectedChainId. */
    private mismatchedChainId: string | undefined
    /** Whether signing without a named chain has been warned about. */
    private warnedUnpinned = false

    constructor(rpc_url: string, chainId?: string) {
        super(rpc_url)
        this.name = "egld"
        this.expectedChainId = chainId || undefined
        if (chainId) this.chainId = chainId

        if (rpc_url) {
            this.setRPC(rpc_url)
        }
    }

    /**
     * Like `MULTIVERSX.create`, but for the chain the caller names ("1" for
     * mainnet, "D" for devnet, "T" for testnet): the RPC must report
     * `chainId`, or the instance is not connected and signs nothing.
     */
    static async createForChain<T extends MULTIVERSX>(
        this: new (rpc_url: string, chainId?: string) => T,
        rpc_url: string,
        chainId: string,
    ): Promise<T> {
        const instance = new this(rpc_url, chainId)
        await instance.connect()
        return instance
    }

    setRPC(rpc_url: string) {
        this.rpc_url = rpc_url
        this.provider = new ApiNetworkProvider(this.rpc_url, {
            ...axiosRpcConfig(),
            clientName: "demosdk",
        })
        // The new endpoint's chain is unchecked until connect() reads it
        this.connected = false
        this.mismatchedChainId = undefined
    }

    async connect() {
        if (!this.rpc_url || !this.provider) {
            this.connected = false
            return false
        }
        try {
            const networkConfig = await this.provider.getNetworkConfig()
            const reported = networkConfig.ChainID
            this.mismatchedChainId = undefined
            if (this.expectedChainId !== undefined && reported !== this.expectedChainId) {
                this.mismatchedChainId = reported
                this.chainId = this.expectedChainId
                this.connected = false
                console.error(new ChainIdMismatchError(this.name, this.expectedChainId, reported).message)
                return false
            }
            this.chainId = reported

            this.connected = Boolean(this.chainId)
            return this.connected
        } catch (error) {
            this.connected = false
        }

        return false
    }

    async connectKeyFileWallet(keyFile: string, password: string) {
        const file = assertNonEmptySecret("egld", keyFile, "MultiversX wallet key")
        let parsed: any
        try {
            // INFO: Parse the keyFile JSON string
            parsed = JSON.parse(file)
        } catch (error) {
            rethrowChainGuard(error)
            throw new InvalidChainKeyError(
                "egld",
                "Failed to load the wallet. Invalid KeyFile!",
            )
        }

        try {
            return UserSigner.fromWallet(parsed, password)
        } catch (error) {
            rethrowChainGuard(error)
            throw new InvalidChainKeyError(
                "egld",
                "Failed to load the wallet. Invalid KeyFile!",
            )
        }
    }

    async connectWallet(
        privateKey: string,
        options?: { password?: string },
    ): Promise<this["wallet"]> {
        // INFO: This method is overriden in the web sdk
        // to connect with the extension wallet
        const secret = assertNonEmptySecret("egld", privateKey, "MultiversX private key")

        // Check if privateKey is a raw hex string (64 hex characters)
        const isRawHexKey = /^[0-9a-fA-F]{64}$/.test(secret);

        if (isRawHexKey) {
            try {
                const secretKey = UserSecretKey.fromString(secret);
                this.wallet = new UserSigner(secretKey);
            } catch (error) {
                rethrowChainGuard(error)
                throw new InvalidChainKeyError("egld", "MultiversX private key is invalid")
            }
        } else {
            this.wallet = await this.connectKeyFileWallet(
                secret,
                options?.password ?? '',
            )
        }
        return this.wallet
    }

    getAddress() {
        // INFO: method is overriden in the web sdk
        required(this.wallet, "Wallet not connected")
        return (this.wallet as UserSigner).getAddress().bech32()
    }

    // SECTION: ReadsIntegrated 

    async getBalance(address: string): Promise<string> {
        const Iaddress = assertEgldAddress(address)
        assertRpcReady("egld", this.rpc_url, this.provider)
        const account = await this.provider.getAccount(Iaddress)

        return account.balance.toString()
    }

    async getTokenBalance(token_id: string) {
        if (typeof token_id !== "string" || token_id.trim() === "") {
            throw new InvalidChainAddressError("egld", "MultiversX token id is empty")
        }
        assertRpcReady("egld", this.rpc_url, this.provider)
        required(this.wallet, "Wallet not connected")

        const walletAddress = this.getAddress()
        const address = new Address(walletAddress)
        const token = await this.provider.getFungibleTokenOfAccount(
            address,
            token_id,
        )

        return token.balance.toNumber()
    }

    async getNFTs() {
        assertRpcReady("egld", this.rpc_url, this.provider)
        required(this.wallet, "Wallet not connected")

        const address = this.getAddress()
        const account = new Address(address)
        return this.provider.getNonFungibleTokensOfAccount(account)
    }

    override async signMessage(message: string, options?: { privateKey?: string }): Promise<string> {
        if (options?.privateKey !== undefined) {
            assertNonEmptySecret("egld", options.privateKey, "MultiversX private key")
        }
        required(this.wallet || options?.privateKey, "Wallet not connected")
        let wallet = this.wallet as UserSigner;
        const signedMessage = wallet.sign(Buffer.from(message))
        const signedMessageString = (await signedMessage).toString('hex');

        return signedMessageString;
    }

    override async verifyMessage(message: string, signature: string, publicKey: string): Promise<boolean> {
        if (!verifyInputWithinBounds(message, signature, publicKey)) return false
        const decodedAddress = bech32.decode(publicKey);
        const publicKeyBuffer = Buffer.from(bech32.fromWords(decodedAddress.words));
        const address = new Address(publicKeyBuffer);
        const userVerifier = UserVerifier.fromAddress(address);
        const isVerified = userVerifier.verify(Buffer.from(message), Buffer.from(signature, 'hex'));

        return isVerified
    }

    // SECTION: Writes
    /**
     * Signs a single transaction. Calls `signTransactions` with a single transaction and returns the first element of the result.
     * @returns The signed transaction as a plain object
     */
    async signTransaction(
        transaction: Transaction,
        options: EGLDSignTxOptions,
    ) {
        const txs = await this.signTransactions([transaction], options)
        return txs[0]
    }

    /**
     * Throws unless every transaction is for the named chain and the RPC
     * agreed with it. Without a named chain it signs for the RPC's, and
     * warns once. Every signing path calls it before signing.
     */
    protected assertSigningChain(transactions: Transaction[]) {
        if (this.expectedChainId === undefined) {
            if (!this.warnedUnpinned) {
                this.warnedUnpinned = true
                console.warn(
                    `[${this.name}] signing for whatever chain the RPC reports (${this.chainId}): ` +
                        "no chain id was named. Use MULTIVERSX.createForChain() for a wallet that holds funds.",
                )
            }
            return
        }
        if (this.mismatchedChainId !== undefined) {
            throw new ChainIdMismatchError(this.name, this.expectedChainId, this.mismatchedChainId)
        }
        if (!this.connected) {
            throw new ChainDisconnectedError(
                this.name,
                "MultiversX has not confirmed the named chain with the RPC. Call connect() before signing.",
            )
        }
        for (const tx of transactions) {
            const txChainId = tx.getChainID().valueOf()
            if (txChainId !== this.expectedChainId) {
                throw new ChainIdMismatchError(this.name, this.expectedChainId, txChainId)
            }
        }
    }

    protected async addTxNonces(transactions: Transaction[]) {
        assertRpcReady("egld", this.rpc_url, this.provider)

        // INFO: Retrieve account on network to get nonce
        const senderBech32 = this.getAddress()
        const senderAddress = new Address(senderBech32)

        const account = new Account(senderAddress)
        const senderOnNetwork = await this.provider.getAccount(senderAddress)
        account.update(senderOnNetwork)

        // INFO: Local nonce management
        // LINK: https://docs.multiversx.com/integrators/creating-transactions/#nonce-management
        let currentNonce = account.nonce.valueOf()

        transactions.forEach(tx => {
            tx.setNonce(currentNonce)
            // INFO: Increment the nonce for the next tx
            currentNonce++
        })

        return transactions
    }

    /**
     * Signs multiple transactions
     * @returns The signed transactions as an array of plain objects
     */
    async signTransactions(
        transactions: Transaction[],
        options?: EGLDSignTxOptions,
    ): Promise<IPlainTransactionObject[]> {
        if (options?.privateKey !== undefined) {
            assertNonEmptySecret("egld", options.privateKey, "MultiversX private key")
        }
        required(this.wallet || options?.privateKey, "Wallet not connected")

        // INFO: Override wallet connection
        if (options?.privateKey) {
            await this.connectWallet(options.privateKey, {
                password: options.password,
            })
        }

        this.assertSigningChain(transactions)
        transactions = await this.addTxNonces(transactions)
        for (const tx of transactions) {
            const serializedTx = tx.serializeForSigning()
            const txSign = await (this.wallet as UserSigner).sign(serializedTx)

            tx.applySignature(txSign)
        }

        return transactions.map(tx => {
            // INFO: Return plain objects
            return tx.toSendable()
        })
    }

    async preparePay(address: string, amount: string) {
        const txs = await this.preparePays([{ address, amount }])
        return txs[0]
    }

    async preparePays(payments: IPayOptions[]) {
        const transfers = payments.map(payment => ({
            receiver: assertEgldAddress(payment.address),
            amount: assertEgldAmount(payment.amount),
        }))
        assertRpcReady("egld", this.rpc_url, this.provider)
        if (!this.chainId) {
            throw new ChainDisconnectedError(
                "egld",
                "MultiversX is not connected. Call connect() before preparing a transfer.",
            )
        }
        required(this.wallet, "Wallet not connected")

        const sender = this.getAddress()
        const senderAddress = new Address(sender)

        const transactions = transfers.map(payment => {
            const transfer = TokenTransfer.egldFromAmount(payment.amount)
            const receiverAddress = payment.receiver
            const factory = new TransferTransactionsFactory(new GasEstimator())

            return factory.createEGLDTransfer({
                value: transfer,
                sender: senderAddress,
                receiver: receiverAddress,
                chainID: this.chainId,
            })
        })

        return this.signTransactions(transactions)
    }

    // SECTION Unimplemented methods
    getEmptyTransaction() {
        throw new Error("Method not implemented.")
    }
}
