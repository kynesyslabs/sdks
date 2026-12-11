import {
    Address,
    Cell,
    SendMode,
    TonClient,
    WalletContractV5R1,
    beginCell,
    external,
    internal,
    storeMessage,
    toNano,
} from "@ton/ton"
import BigNumber from "bignumber.js"
import { KeyPair, mnemonicToPrivateKey, mnemonicValidate, sign, signVerify } from "@ton/crypto"

import { IPayOptions, required } from "."
import { DefaultChain } from "./types/defaultChain"
import { InvalidAmountError, InvalidChainAddressError, InvalidChainKeyError, UnnamedNetworkError } from "./chainErrors"
import { assertNonEmptySecret, assertRpcReady, rethrowChainGuard, verifyInputWithinBounds } from "./chainGuards"
import { chainRpcLimits, limitingAxiosAdapter } from "./rpcLimits"

async function tonKeyPair(mnemonics: string): Promise<KeyPair> {
    const secret = assertNonEmptySecret("ton", mnemonics, "TON mnemonic")
    const mnemonicArray = secret.split(/\s+/)
    if (mnemonicArray.length !== 24) {
        throw new InvalidChainKeyError(
            "ton",
            `Invalid mnemonic: expected 24 words, got ${mnemonicArray.length}`,
        )
    }
    const isValid = await mnemonicValidate(mnemonicArray)
    if (!isValid) {
        throw new InvalidChainKeyError("ton", "Invalid TON mnemonic: validation failed")
    }
    try {
        return await mnemonicToPrivateKey(mnemonicArray)
    } catch (error) {
        rethrowChainGuard(error)
        throw new InvalidChainKeyError("ton", "Invalid TON mnemonic: validation failed")
    }
}

function assertTonAddress(address: string): Address {
    if (typeof address !== "string" || address.trim() === "") {
        throw new InvalidChainAddressError("ton", "TON address is empty")
    }
    let parsed: Address
    try {
        parsed = Address.parse(address.trim())
    } catch {
        throw new InvalidChainAddressError("ton", "TON address is invalid")
    }
    const hash = parsed.hash
    let zero = true
    for (const byte of hash) {
        if (byte !== 0) {
            zero = false
            break
        }
    }
    if (zero) {
        throw new InvalidChainAddressError("ton", "TON address is the zero address")
    }
    return parsed
}

function assertTonAmount(amount: number | string): bigint {
    const raw = typeof amount === "number" ? amount : String(amount ?? "").trim()
    let nano: bigint
    try {
        nano = toNano(raw as string)
    } catch {
        throw new InvalidAmountError("ton", "TON amount is invalid")
    }
    if (nano <= 0n) {
        throw new InvalidAmountError("ton", "TON amount must be greater than zero")
    }
    return nano
}

export type TonNetwork = "mainnet" | "testnet"

/**
 * The global id of each TON network. A v5 wallet binds it into its address
 * and every transfer it signs, so a transfer signed for one network is not
 * valid on the other.
 */
export const TON_NETWORK_GLOBAL_ID: Readonly<Record<TonNetwork, number>> = Object.freeze({
    mainnet: -239,
    testnet: -3,
})

function assertTonNetwork(network: unknown): TonNetwork {
    if (network !== "mainnet" && network !== "testnet") {
        throw new UnnamedNetworkError("ton", `Unknown TON network ${String(network)}: use "mainnet" or "testnet"`)
    }
    return network
}

export class TON extends DefaultChain {
    declare provider: TonClient
    declare signer: KeyPair
    declare wallet: WalletContractV5R1
    /** The network the wallet signs for; a wallet needs it named. */
    network: TonNetwork | undefined

    constructor(rpc_url: string, network?: TonNetwork) {
        super(rpc_url)
        this.name = "ton"
        this.network = network === undefined ? undefined : assertTonNetwork(network)
    }

    /** Like `TON.create`, for the named network ("mainnet" or "testnet"). */
    static async createForNetwork<T extends TON>(
        this: new (rpc_url: string, network?: TonNetwork) => T,
        rpc_url: string,
        network: TonNetwork,
    ): Promise<T> {
        const instance = new this(rpc_url, network)
        if (rpc_url) {
            await instance.connect()
        }
        return instance
    }

    /** Names the network; a connected wallet moves to its address on that network. */
    setNetwork(network: TonNetwork): void {
        this.network = assertTonNetwork(network)
        if (this.signer) {
            this.wallet = this.walletFor(this.signer.publicKey)
        }
    }

    private walletFor(publicKey: Buffer): WalletContractV5R1 {
        if (this.network === undefined) {
            throw new UnnamedNetworkError(
                "ton",
                "Name the TON network (\"mainnet\" or \"testnet\") before connecting a wallet: " +
                    "its address and every transfer it signs are bound to one network. " +
                    "Use TON.createForNetwork(), new TON(rpc, network) or setNetwork().",
            )
        }
        return WalletContractV5R1.create({
            publicKey,
            workchain: 0,
            walletId: { networkGlobalId: TON_NETWORK_GLOBAL_ID[this.network] },
        })
    }

    private _apiKey?: string

    override setRpc(rpc_url: string): void {
        this.rpc_url = rpc_url

        this.provider = new TonClient({
            endpoint: this.rpc_url,
            timeout: chainRpcLimits.timeoutMs,
            httpAdapter: limitingAxiosAdapter("ton"),
            ...(this._apiKey && { apiKey: this._apiKey }),
        })
    }

    setApiKey(apiKey: string): void {
        this._apiKey = apiKey
        // Recreate provider with the API key
        if (this.rpc_url) {
            this.setRpc(this.rpc_url)
        }
    }

    async connect() {
        if (!this.rpc_url || !this.provider) {
            this.connected = false
            return false
        }
        try {
            const info = await this.provider.getMasterchainInfo()
            this.connected = !!info
        } catch (error) {
            this.connected = false
        }

        return this.connected
    }

    async connectWallet(mnemonics: string) {
        const signer = await tonKeyPair(mnemonics)
        this.wallet = this.walletFor(signer.publicKey)
        this.signer = signer
        return this.wallet
    }

    // SECTION: Information
    getAddress() {
        return this.wallet.address.toString({ urlSafe: true, bounceable: false })
    }

    override getPublicKey(): string | undefined {
        if (!this.signer?.publicKey) {
            return undefined
        }

        return this.signer.publicKey.toString('hex')
    }

    async getBalance(address: string) {
        const addr = assertTonAddress(address)
        assertRpcReady("ton", this.rpc_url, this.provider)
        const bal = await this.provider.getBalance(addr)
        return new BigNumber(bal as any).toString()
    }

    override async signMessage(message: string, options?: { privateKey?: string }): Promise<string> {
        if (options?.privateKey !== undefined) {
            assertNonEmptySecret("ton", options.privateKey, "TON mnemonic")
        }
        required(this.signer || options?.privateKey, "Wallet not connected")

        const messageBuffer = Buffer.from(message, 'utf-8');
        const secretKey = this.signer.secretKey;
        const signatureBuffer = sign(messageBuffer, secretKey);
        const signedMessage = signatureBuffer.toString('base64');

        return signedMessage;
    }

    override async verifyMessage(message: string, signature: string, publicKey: string): Promise<boolean> {
        if (!verifyInputWithinBounds(message, signature, publicKey)) return false
        const messageBuffer = Buffer.from(message, 'utf-8');
        const signatureBuffer = Buffer.from(signature, 'base64');
        const publicKeyBuffer = Buffer.from(publicKey, 'hex');
        const isVerified = signVerify(messageBuffer, signatureBuffer, publicKeyBuffer);

        return isVerified;
    }

    // SECTION: Transactions
    async signTransaction(tx: Cell) {
        const txs = await this.signTransactions([tx])
        return txs[0]
    }

    async signTransactions(txs: Cell[]) {
        // TODO: Test this method
        // NOTE: preparePay signs the tx so this method is not used
        return txs.map(tx => {
            const signature = sign(txs[0].hash(), this.signer.secretKey)

            return beginCell()
                .storeBuffer(signature)
                .storeBuilder(tx.asBuilder())
                .endCell()
        })
    }

    async preparePay(
        receiver: string,
        amount: string,
        options?: {
            /**
             * A private key mnemonic to use for signing the transaction(s) instead of the connected wallet
             */
            privateKey: string
        },
    ) {
        const txs = await this.preparePays(
            [{ address: receiver, amount }],
            options,
        )
        return txs[0]
    }

    async preparePays(
        payments: IPayOptions[],
        options?: {
            /**
             * A private key mnemonic to use for signing the transaction(s) instead of the connected wallet
             */
            privateKey: string
        },
    ) {
        const transfers = []
        for (const payment of payments) {
            transfers.push({
                to: assertTonAddress(payment.address),
                value: assertTonAmount(payment.amount),
            })
        }
        if (options?.privateKey !== undefined) {
            assertNonEmptySecret("ton", options.privateKey, "TON mnemonic")
        }
        required(this.signer || options?.privateKey, "Wallet not connected")
        assertRpcReady("ton", this.rpc_url, this.provider)

        let signer = this.signer

        if (options?.privateKey) {
            signer = await tonKeyPair(options.privateKey)
        }

        // One wallet for the whole preparation, even if setNetwork() runs meanwhile
        const wallet = this.wallet
        const contract = this.provider.open(wallet)
        let seqNo = await contract.getSeqno()

        const txs = transfers.map(payment => {
            const cell = contract.createTransfer({
                seqno: seqNo,
                secretKey: signer.secretKey,
                sendMode: SendMode.PAY_GAS_SEPARATELY,
                messages: [
                    internal({
                        value: payment.value,
                        to: payment.to,
                        bounce: true,
                    }),
                ],
            })

            seqNo++

            return cell
        })

        return await this.cellsToSendableFile(txs, wallet)
    }

    /**
     * Prepare a cell to be sent to the network.
     *
     * @param cell The cell to convert to a sendable file
     * @returns The cell as a sendable file
     */
    async cellsToSendableFile(cells: Cell[], wallet: WalletContractV5R1 = this.wallet) {
        assertRpcReady("ton", this.rpc_url, this.provider)
        // NOTE: All this is done to retrieve the the final tx hash
        const contract = this.provider.open(wallet)
        let neededInit = null

        const address = wallet.address
        const isContractDeployed = await this.provider.isContractDeployed(
            address,
        )

        if (contract.init && !isContractDeployed) {
            neededInit = contract.init
        }

        return cells.map(cell => {
            // INFO: Create an external message
            const ext = external({
                to: address,
                init: neededInit,
                body: cell,
            })

            // INFO: Create a new cell with the external message
            let boc = beginCell().store(storeMessage(ext)).endCell()

            // INFO: Convert the cell to a buffer for network transmission
            return boc.toBoc()
        })
    }

    async getEmptyTransaction() {
        return beginCell()
    }

    /**
     * Estimate the transaction fee for a transfer
     * @param receiver The recipient address
     * @param amount The amount in TON (not nanotons)
     * @returns Fee estimate in nanotons as bigint
     */
    async estimateFee(receiver: string, amount: string): Promise<bigint> {
        const destination = assertTonAddress(receiver)
        const value = assertTonAmount(amount)
        required(this.signer, "Wallet not connected")
        assertRpcReady("ton", this.rpc_url, this.provider)

        const contract = this.provider.open(this.wallet)
        const seqNo = await contract.getSeqno()

        const transfer = contract.createTransfer({
            seqno: seqNo,
            secretKey: this.signer.secretKey,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            messages: [
                internal({
                    value,
                    to: destination,
                    bounce: true,
                }),
            ],
        })

        const estimate = await this.provider.estimateExternalMessageFee(
            this.wallet.address,
            { body: transfer, initCode: null, initData: null, ignoreSignature: true }
        )

        // Sum all fee components
        const totalFee = BigInt(estimate.source_fees.in_fwd_fee) +
            BigInt(estimate.source_fees.storage_fee) +
            BigInt(estimate.source_fees.gas_fee) +
            BigInt(estimate.source_fees.fwd_fee)

        // Add 10% buffer for safety margin
        return (totalFee * 110n) / 100n
    }
}
