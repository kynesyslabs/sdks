import {
    Contract,
    HDNodeWallet,
    Interface,
    InterfaceAbi,
    JsonRpcProvider,
    TransactionRequest,
    Wallet,
    formatEther,
    isAddress,
    parseEther,
    toNumber,
    verifyMessage,
} from "ethers"
import * as bip39 from "bip39"
import {
    DefaultChain,
    EvmBaseTransaction,
    IEVMDefaultChain,
} from "./types/defaultChain"
import { IPayParams } from "./types/interfaces"
import { assertTimerDelay } from "@/utils"
import { required } from "./utils"
import { verifyInputWithinBounds } from "./chainGuards"
import { ChainIdMismatchError, FeeCapError } from "./chainErrors"

/**
 * Fee ceilings the adapter applies when the caller sets none: the fee data
 * comes from the RPC, so without them one reply could spend the balance.
 */
export const EVM_DEFAULT_MAX_FEE_PER_GAS = 5_000n * 10n ** 9n // 5000 gwei
export const EVM_DEFAULT_MAX_TOTAL_FEE = 5n * 10n ** 17n // 0.5 of the native coin
/**
 * The RPC also picks the tip, and a tip equal to maxFeePerGas makes the whole
 * maximum payable, the part above the base fee going to the block proposer.
 */
export const EVM_DEFAULT_MAX_PRIORITY_FEE_PER_GAS = 500n * 10n ** 9n // 500 gwei
/** Blob gas one EIP-4844 blob uses. */
const GAS_PER_BLOB = 131_072n

export interface EvmFeeCaps {
    /** Highest maxFeePerGas or gasPrice to sign, in wei; null for none. */
    maxFeePerGas: bigint | null
    /** Highest gasLimit × fee per gas to sign, in wei; null for none. */
    maxTotalFee: bigint | null
    /** Highest maxPriorityFeePerGas to sign, in wei; null for none. */
    maxPriorityFeePerGas: bigint | null
}

const ERC20_ABI = [
    {
        constant: true,
        inputs: [],
        name: "name",
        outputs: [{ name: "", type: "string" }],
        payable: false,
        stateMutability: "view",
        type: "function",
    },
    {
        constant: false,
        inputs: [
            { name: "src", type: "address" },
            { name: "dst", type: "address" },
            { name: "wad", type: "uint256" },
        ],
        name: "transferFrom",
        outputs: [{ name: "", type: "bool" }],
        payable: false,
        stateMutability: "nonpayable",
        type: "function",
    },
    {
        constant: false,
        inputs: [{ name: "wad", type: "uint256" }],
        name: "withdraw",
        outputs: [],
        payable: false,
        stateMutability: "nonpayable",
        type: "function",
    },
    {
        constant: true,
        inputs: [],
        name: "decimals",
        outputs: [{ name: "", type: "uint8" }],
        payable: false,
        stateMutability: "view",
        type: "function",
    },
    {
        constant: true,
        inputs: [{ name: "", type: "address" }],
        name: "balanceOf",
        outputs: [{ name: "", type: "uint256" }],
        payable: false,
        stateMutability: "view",
        type: "function",
    },
    {
        constant: true,
        inputs: [],
        name: "symbol",
        outputs: [{ name: "", type: "string" }],
        payable: false,
        stateMutability: "view",
        type: "function",
    },
    {
        constant: false,
        inputs: [
            { name: "dst", type: "address" },
            { name: "wad", type: "uint256" },
        ],
        name: "transfer",
        outputs: [{ name: "", type: "bool" }],
        payable: false,
        stateMutability: "nonpayable",
        type: "function",
    },
    {
        constant: false,
        inputs: [],
        name: "deposit",
        outputs: [],
        payable: true,
        stateMutability: "payable",
        type: "function",
    },
    {
        constant: true,
        inputs: [
            { name: "", type: "address" },
            { name: "", type: "address" },
        ],
        name: "allowance",
        outputs: [{ name: "", type: "uint256" }],
        payable: false,
        stateMutability: "view",
        type: "function",
    },
    { payable: true, stateMutability: "payable", type: "fallback" },
]

/** The fields of a transaction checked before it is signed. */
interface SignableFields {
    chainId?: unknown
    gasLimit?: unknown
    gasPrice?: unknown
    maxFeePerGas?: unknown
    maxPriorityFeePerGas?: unknown
    maxFeePerBlobGas?: unknown
    blobVersionedHashes?: ArrayLike<unknown> | null
    blobs?: ArrayLike<unknown> | null
}

function optionalBigInt(value: unknown): bigint | undefined {
    if (value === null || value === undefined) return undefined
    return BigInt(value as bigint)
}

export class EVM extends DefaultChain implements IEVMDefaultChain {
    declare provider: JsonRpcProvider
    declare wallet: Wallet

    contracts: Map<string, Contract> = new Map()
    isEIP1559: boolean
    chainId: number
    feeCaps: EvmFeeCaps = {
        maxFeePerGas: EVM_DEFAULT_MAX_FEE_PER_GAS,
        maxTotalFee: EVM_DEFAULT_MAX_TOTAL_FEE,
        maxPriorityFeePerGas: EVM_DEFAULT_MAX_PRIORITY_FEE_PER_GAS,
    }

    /** The chain the caller named; the RPC's report must match it. */
    private expectedChainId: number | undefined
    /** What the RPC reported when it disagreed with expectedChainId. */
    private mismatchedChainId: number | undefined
    /** Whether signing without a named chain has been warned about. */
    private warnedUnpinned = false

    constructor(rpc_url: string, chainId?: number, isEIP1559?: boolean) {
        super(rpc_url)
        this.name = "evm"

        this.chainId = chainId
        this.expectedChainId = chainId || undefined
        this.isEIP1559 = isEIP1559
    }

    /**
     * Like `EVM.create`, but for the chain the caller names: the RPC must
     * report `chainId`, or the instance is not connected and signs nothing.
     */
    static async createForChain<T extends EVM>(
        this: new (rpc_url: string, chainId?: number) => T,
        rpc_url: string,
        chainId: number,
    ): Promise<T> {
        const instance = new this(rpc_url, chainId)
        instance.setRpc(rpc_url)
        await instance.connect(chainId)
        return instance
    }

    /** Sets the fee ceilings checked before every signature; null lifts one. */
    setFeeCaps(caps: Partial<EvmFeeCaps>) {
        this.feeCaps = { ...this.feeCaps, ...caps }
    }

    override setRpc(rpc_url: string): void {
        // NOTE: We override here because we need to create a new provider
        this.rpc_url = rpc_url
        this.provider = new JsonRpcProvider(this.rpc_url)
    }

    /**
     * Connects to the EVM network
     *
     * @param chainId (Optional) The chainId of this network
     * @param isEIP1559 (Optional) Whether this network uses EIP-1559
     * @returns A boolean indicating whether the connection was successful
     *
     * When no chain id is given here or to the constructor, it is taken from
     * the network. When one is given, the network must report the same id:
     * otherwise the instance is not connected and refuses to sign, so a
     * transaction meant for one chain is never signed for another.
     */
    async connect(chainId?: number, isEIP1559?: boolean) {
        if (chainId) {
            this.chainId = chainId
            this.expectedChainId = chainId
        }

        if (isEIP1559) {
            this.isEIP1559 = isEIP1559
        }

        try {
            const network = await this.provider.getNetwork()
            const reported = toNumber(network.chainId)
            this.mismatchedChainId = undefined
            if (this.expectedChainId !== undefined && reported !== this.expectedChainId) {
                this.mismatchedChainId = reported
                this.chainId = this.expectedChainId
                this.connected = false
                console.error(new ChainIdMismatchError(this.name, this.expectedChainId, reported).message)
                return this.connected
            }
            this.chainId = reported
            this.connected = this.chainId > 0
        } catch (error) {
            console.error(error)
            this.connected = false
        }

        return this.connected
    }

    // INFO Connecting a wallet through a private key (string) or mnemonic phrase
    // REVIEW should private key be a string or a Buffer?
    async connectWallet(privateKey: string, accountIndex: number = 0) {
        if (!this.rpc_url) {
            console.warn(
                "WARNING: No RPC URL set. Connecting wallet without provider",
            )
        }

        privateKey = privateKey.trim()

        // INFO: Check if the input is a mnemonic phrase (contains spaces)
        const isMnemonic = privateKey.includes(" ")

        if (isMnemonic) {
            // INFO: Validate mnemonic
            if (!bip39.validateMnemonic(privateKey)) {
                throw new Error("Invalid mnemonic phrase")
            }

            // INFO: Create HD wallet from mnemonic using BIP44 path for Ethereum: m/44'/60'/0'/0/{accountIndex}
            const hdNode = HDNodeWallet.fromPhrase(
                privateKey,
                "",
                `m/44'/60'/0'/0/${accountIndex}`,
            )
            this.wallet = new Wallet(
                hdNode.privateKey,
                this.rpc_url ? this.provider : null,
            )
        } else {
            // INFO: Treat as private key hex
            this.wallet = new Wallet(
                privateKey,
                this.rpc_url ? this.provider : null,
            )
        }

        return this.wallet
    }

    // INFO Signing a message
    async signMessage(
        message: string,
        options?: { privateKey?: string },
    ): Promise<string> {
        required(this.wallet || options?.privateKey, "Wallet not connected")
        let wallet = this.wallet
        if (options?.privateKey) {
            wallet = new Wallet(options.privateKey, this.provider)
        }

        return wallet.signMessage(message)
    }

    // INFO Verifying a message
    override async verifyMessage(
        message: string,
        signature: string,
        publicKey: string,
    ): Promise<boolean> {
        if (!verifyInputWithinBounds(message, signature, publicKey)) return false
        let recoveredAddress = verifyMessage(message, signature)
        return recoveredAddress === publicKey
    }

    // INFO Signing a transaction
    // with a private key or by using our stored wallet
    // REVIEW should private key be a string or a Buffer?
    async signTransaction(
        transaction: TransactionRequest,
        options?: {
            privateKey?: string
        },
    ) {
        const txs = await this.signTransactions([transaction], options)

        return txs[0]
    }

    async signTransactions(
        transactions: TransactionRequest[],
        options?: {
            privateKey?: string
        },
    ) {
        required(this.wallet || options?.privateKey, "Wallet not connected")

        if (options?.privateKey) {
            this.wallet = new Wallet(options.privateKey, this.provider)
        }

        // INFO: Get the current nonce
        const this_address = this.getAddress()
        let currentNonce = await this.provider.getTransactionCount(this_address)

        for (const tx of transactions) this.assertSignable(tx)

        // INFO: Return a list of signed transactions
        return Promise.all(
            transactions.map(async tx => {
                tx.nonce = currentNonce

                // INFO: Increment the nonce for the next transaction
                currentNonce++
                return this.wallet.signTransaction(tx)
            }),
        )
    }

    // SECTION Specific methods

    // REVIEW Should prepare methods be like:
    // prepare = { pay(), send(), ...}

    async preparePay(
        address: string,
        amount: string,
        options?: { gasLimit?: number },
    ) {
        const tx = await this.preparePays([{ address, amount }], options)
        return tx[0]
    }

    async preparePays(payments: IPayParams[], options?: { gasLimit?: number }) {
        required(this.wallet, "Wallet not connected")

        const baseTx = await this.prepareBaseTxWithType()

        const txs = payments.map(payment => {
            const tx = {
                ...baseTx,
                ...(options?.gasLimit && { gasLimit: options.gasLimit }),
                to: payment.address,
                value: parseEther(payment.amount as string),
            }

            // INFO: wallet.checkTransaction was removed in ethers v6
            // const checkedTx = this.wallet.checkTransaction(tx);
            // console.log('checked', checkedTx);

            return tx
        })

        return this.signTransactions(txs)
    }

    // SECTION EVM Specific methods
    // INFO Generic transaction skeleton for both EIP-1559 and legacy chains
    async prepareBaseTxWithType(): Promise<EvmBaseTransaction> {
        this.assertChainAgreed()
        const feeData = await this.provider.getFeeData()
        // INFO: Check if the chain uses EIP-1559
        // If the user has set the isEIP1559 flag, use it
        const isEIP1559 = this.isEIP1559 || feeData.maxFeePerGas !== null

        const baseTx = {
            gasLimit: 21000,
            chainId: this.chainId,
        }

        if (isEIP1559) {
            return {
                ...baseTx,
                type: 2,
                maxFeePerGas: feeData.maxFeePerGas,
                maxPriorityFeePerGas: feeData.maxPriorityFeePerGas,
            }
        }

        // INFO: Legacy chains use a gasPrice
        return {
            ...baseTx,
            gasPrice: feeData.gasPrice,
        }
    }

    /**
     * Throws unless `tx` may be signed: the RPC agreed with the named chain,
     * the transaction is for that chain (one with no chain id gets it), and
     * its fee is within the caps. Every path that signs goes through here.
     */
    protected assertSignable(tx: SignableFields) {
        this.assertChainAgreed()
        if (this.expectedChainId === undefined && !this.warnedUnpinned) {
            this.warnedUnpinned = true
            console.warn(
                `[${this.name}] signing for whatever chain the RPC reports (${this.chainId}): ` +
                    "no chain id was named. Use EVM.createForChain() or connect(chainId) for a wallet that holds funds.",
            )
        }
        if (this.expectedChainId !== undefined) {
            if (tx.chainId === null || tx.chainId === undefined) {
                tx.chainId = this.expectedChainId
            } else if (toNumber(tx.chainId as bigint) !== this.expectedChainId) {
                throw new ChainIdMismatchError(this.name, this.expectedChainId, toNumber(tx.chainId as bigint))
            }
        }
        this.assertFeeWithinCaps(tx)
    }

    /** Throws when the RPC reported another chain than the caller named. */
    private assertChainAgreed() {
        if (this.mismatchedChainId !== undefined && this.expectedChainId !== undefined) {
            throw new ChainIdMismatchError(this.name, this.expectedChainId, this.mismatchedChainId)
        }
    }

    /**
     * Throws when `tx` pays more per gas (execution or blob gas), or in all,
     * than the fee caps allow. The total counts the blob fee of an EIP-4844
     * transaction as well as its execution fee.
     */
    private assertFeeWithinCaps(tx: SignableFields) {
        const { maxFeePerGas, maxTotalFee, maxPriorityFeePerGas } = this.feeCaps
        const perGas = optionalBigInt(tx.maxFeePerGas ?? tx.gasPrice)
        const tip = optionalBigInt(tx.maxPriorityFeePerGas)
        if (tip !== undefined) {
            if (maxPriorityFeePerGas !== null && tip > maxPriorityFeePerGas) {
                throw new FeeCapError(
                    this.name,
                    `priority fee per gas ${tip} wei is over the cap of ${maxPriorityFeePerGas} wei. Nothing was signed.`,
                )
            }
            if (perGas !== undefined && tip > perGas) {
                throw new FeeCapError(
                    this.name,
                    `priority fee per gas ${tip} wei is over the fee per gas ${perGas} wei. Nothing was signed.`,
                )
            }
        }
        const perBlobGas = optionalBigInt(tx.maxFeePerBlobGas)
        for (const [label, price] of [["fee per gas", perGas], ["fee per blob gas", perBlobGas]] as const) {
            if (maxFeePerGas !== null && price !== undefined && price > maxFeePerGas) {
                throw new FeeCapError(
                    this.name,
                    `${label} ${price} wei is over the cap of ${maxFeePerGas} wei. Nothing was signed.`,
                )
            }
        }
        if (maxTotalFee === null) return
        const gasLimit = optionalBigInt(tx.gasLimit)
        const blobs = BigInt(tx.blobVersionedHashes?.length ?? tx.blobs?.length ?? 0)
        let total = 0n
        if (perGas !== undefined && gasLimit !== undefined) total += perGas * gasLimit
        if (perBlobGas !== undefined) total += perBlobGas * GAS_PER_BLOB * blobs
        if (total > maxTotalFee) {
            throw new FeeCapError(
                this.name,
                `fee of up to ${total} wei is over the cap of ${maxTotalFee} wei. Nothing was signed.`,
            )
        }
    }

    // INFO Generic empty tx skeleton for this chain
    async getEmptyTransaction() {
        // NOTE This is a redirection to the prepareBaseTxWithType method as in a evm chain is like that
        return await this.prepareBaseTxWithType()
    }

    // megabudino was here – return the address of the wallet
    getAddress() {
        return this.wallet.address
    }

    /**
     * Check if an address is valid
     *
     * @param address The address to check
     * @returns A boolean indicating whether the address is valid
     */
    isAddress(address: string): boolean {
        return isAddress(address)
    }

    async getBalance(address: string): Promise<string> {
        let balance_raw = await this.provider.getBalance(address)
        return formatEther(balance_raw)
    }

    /**
     * Get the balance of a token
     *
     * @param contract_address The address of the token contract
     * @param address The address of the wallet
     * @returns The balance of the token
     */
    async getTokenBalance(
        contract_address: string,
        address: string,
    ): Promise<{
        name: string
        symbol: string
        decimals: number
        balance: string
    }> {
        let contract = await this.getContractInstance(
            contract_address,
            JSON.stringify(ERC20_ABI),
        )

        const fields = ["name", "symbol", "decimals"] as const
        const [name, symbol, decimals, balance] = await Promise.all([
            this.readFromContract(contract, fields[0], []),
            this.readFromContract(contract, fields[1], []),
            this.readFromContract(contract, fields[2], []),
            contract.balanceOf(address),
        ])
        return {
            name: name as string,
            symbol: symbol as string,
            decimals: decimals as number,
            balance: balance as string,
        }
    }

    // SECTION EVM Exclusive methods
    async createRawTransaction(tx_data: unknown): Promise<unknown> {
        throw new Error("Not implemented")
    }

    async waitForReceipt(tx_hash: string): Promise<any> {
        return await this.provider.getTransactionReceipt(tx_hash)
    }
    // SECTION Not implemented methods

    async getContractInstance(address: string, abi: string): Promise<Contract> {
        if (!this.provider) {
            throw new Error("Provider not connected")
        }
        let contract = new Contract(address, abi, this.provider)
        return contract
    }

    // REVIEW Reader for contracts
    // ANCHOR MVP
    async readFromContract(
        contract_instance: Contract,
        function_name: string,
        args: readonly unknown[],
    ): Promise<unknown> {
        const method = contract_instance[function_name] as (
            ...methodArgs: unknown[]
        ) => Promise<unknown>
        return await method(...args)
    }

    // REVIEW Writer for contracts
    // REVIEW: Updated to properly prepare and sign transactions for node execution
    async writeToContract(
        contract_instance: Contract,
        function_name: string,
        args: readonly unknown[],
        options?: { gasLimit?: number; value?: string },
    ): Promise<string> {
        required(this.wallet, "Wallet not connected")

        // Connect wallet to contract for signing capability
        const contractWithSigner = contract_instance.connect(this.wallet)

        // Prepare transaction options
        const txOptions: { gasLimit?: number; value?: bigint } = {}
        if (options?.gasLimit) {
            txOptions.gasLimit = options.gasLimit
        }
        if (options?.value) {
            txOptions.value = parseEther(options.value)
        }

        // Get nonce
        const nonce = await this.provider.getTransactionCount(
            this.wallet.address,
        )

        // Get populated transaction without executing
        const populate = contractWithSigner[function_name]
            .populateTransaction as (
            ...methodArgs: unknown[]
        ) => Promise<TransactionRequest>
        const populatedTx = await populate(...args, txOptions)

        // Ensure transaction has required fields
        if (!populatedTx.chainId) {
            populatedTx.chainId = this.chainId
        } else if (
            this.expectedChainId !== undefined &&
            toNumber(populatedTx.chainId) !== this.expectedChainId
        ) {
            throw new ChainIdMismatchError(this.name, this.expectedChainId, toNumber(populatedTx.chainId))
        }

        // Get base transaction data (gas pricing, etc.)
        const baseTx = await this.prepareBaseTxWithType()

        // Merge base transaction data with populated transaction
        const finalTx = {
            nonce,
            ...baseTx,
            ...populatedTx,
            // Override gasLimit if provided in options
            ...(options?.gasLimit && { gasLimit: options.gasLimit }),
        }
        this.assertSignable(finalTx)

        // Sign the transaction for node execution
        return await this.wallet.signTransaction(finalTx)
    }

    // SECTION Event listener
    /**
     * Listen for a specific event from a contract
     *
     * @param contract The address of the contract to listen to
     * @param abi The ABI of the contract to listen to
     * @param event The event to listen to
     * @param timeout The timeout in milliseconds before the listener is removed
     *
     * @returns A promise that resolves to the event data or rejects if the timeout is reached
     */
    async listenForEvent(
        contract: string,
        abi: Interface | InterfaceAbi,
        event: string,
        timeout: number = 5000,
    ): Promise<unknown> {
        const delay = assertTimerDelay(timeout, "timeout")
        if (!this.provider) {
            throw new Error("Provider not connected")
        }

        const contractInstance = new Contract(contract, abi, this.provider)

        return new Promise<unknown>((resolve, reject) => {
            let settled = false

            const listener = (...args: unknown[]) => {
                if (settled) {
                    return
                }

                settled = true
                clearTimeout(timer)

                const payload = args.length === 1 ? args[0] : args
                contractInstance.off(event, listener)
                resolve(payload)
            }

            const timer = setTimeout(() => {
                if (settled) {
                    return
                }

                settled = true
                contractInstance.off(event, listener)
                reject(new Error("Event listener timed out"))
            }, delay)

            contractInstance.on(event, listener)
        })
    }

    /**
     * Listen for all events from a contract
     *
     * @param contract The address of the contract to listen to
     * @param abi The ABI of the contract to listen to
     * @param callback The callback to call when an event is emitted
     *
     * @returns A function to remove the listener
     */
    listenForAllEvents(
        contract: string,
        abi: Interface | InterfaceAbi,
        callback: (...args: unknown[]) => void,
    ): () => void {
        if (!this.provider) {
            throw new Error("Provider not connected")
        }

        const contractInstance = new Contract(contract, abi, this.provider)

        const listener = (...args: unknown[]) => {
            callback(...args)
        }

        contractInstance.on("*", listener)

        return () => {
            contractInstance.off("*", listener)
        }
    }
}
