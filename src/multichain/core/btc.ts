import * as bitcoin from "bitcoinjs-lib"
import { BIP32Factory } from "bip32"
import * as bip39 from "bip39"
import ecc from "@bitcoinerlab/secp256k1"
import * as bitcoinMessage from "bitcoinjs-message"
import { required } from "./utils"
import axios from "axios"
import { ECPairAPI, ECPairFactory, ECPairInterface } from "ecpair"
import { DefaultChain } from "@/multichain/core/types/defaultChain"
import { hideSecretFields } from "@/encryption/secretFields"
import { IPayParams } from "@/multichain/core/types/interfaces"
import { ChainRpcError, FeeCapError, InvalidAmountError, InvalidChainAddressError, InvalidChainKeyError } from "./chainErrors"
import { assertNonEmptySecret, assertPositiveIntegerAmount, assertRpcReady, rethrowChainGuard, verifyInputWithinBounds } from "./chainGuards"
import { axiosRpcConfig, toChainRpcError } from "./rpcLimits"

const ECPair: ECPairAPI = ECPairFactory(ecc)
const bip32 = BIP32Factory(ecc)
const MAX_SATS = 21_000_000n * 100_000_000n

function isAllZero(bytes: Buffer): boolean {
    for (const byte of bytes) {
        if (byte !== 0) return false
    }
    return bytes.length > 0
}

function assertBtcAddress(address: string, network: bitcoin.Network): string {
    if (typeof address !== "string" || address.trim() === "") {
        throw new InvalidChainAddressError("btc", "Bitcoin address is empty")
    }
    const trimmed = address.trim()
    try {
        const decoded = bitcoin.address.fromBase58Check(trimmed)
        const versionOk =
            decoded.version === network.pubKeyHash ||
            decoded.version === network.scriptHash
        if (!versionOk) {
            throw new InvalidChainAddressError(
                "btc",
                "Bitcoin address is for a different network",
            )
        }
        if (isAllZero(decoded.hash)) {
            throw new InvalidChainAddressError("btc", "Bitcoin address is the zero address")
        }
        return trimmed
    } catch (error) {
        if (error instanceof InvalidChainAddressError) throw error
    }
    try {
        const decoded = bitcoin.address.fromBech32(trimmed)
        if (decoded.prefix !== network.bech32) {
            throw new InvalidChainAddressError(
                "btc",
                "Bitcoin address is for a different network",
            )
        }
        if (isAllZero(decoded.data)) {
            throw new InvalidChainAddressError("btc", "Bitcoin address is the zero address")
        }
        return trimmed
    } catch (error) {
        if (error instanceof InvalidChainAddressError) throw error
        throw new InvalidChainAddressError("btc", "Bitcoin address is invalid")
    }
}

function assertBtcSatoshis(amount: number | string): number {
    const digits = assertPositiveIntegerAmount("btc", amount, "Bitcoin amount")
    const sats = BigInt(digits)
    if (sats > MAX_SATS) {
        throw new InvalidAmountError(
            "btc",
            "Bitcoin amount exceeds the 21 million BTC supply",
        )
    }
    return Number(sats)
}

function assertBtcFeeRate(rate: number): number {
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {
        throw new InvalidAmountError(
            "btc",
            "Bitcoin fee rate must be a positive finite number of sat/vbyte",
        )
    }
    return rate
}

/**
 * Fee caps applied before signing, whoever picked the rate: the fee-estimate
 * RPC is not trusted to quote a sane one.
 */
export const BTC_DEFAULT_MAX_FEE_RATE = 500 // sat/vbyte
export const BTC_DEFAULT_MAX_TOTAL_FEE = 1_000_000 // satoshi, 0.01 BTC

export interface BtcFeeCaps {
    /** Highest fee rate to build with, in sat/vbyte; null for none. */
    maxFeeRate: number | null
    /** Highest inputs − outputs to sign, in satoshi; null for none. */
    maxTotalFee: number | null
}

/** Inputs − outputs, or null when an input's value is not in the PSBT. */
function psbtFee(psbt: bitcoin.Psbt): number | null {
    let inputs = 0
    for (const [index, input] of psbt.data.inputs.entries()) {
        if (input.witnessUtxo) {
            inputs += Number(input.witnessUtxo.value)
        } else if (input.nonWitnessUtxo) {
            const vout = psbt.txInputs[index].index
            const out = bitcoin.Transaction.fromBuffer(input.nonWitnessUtxo).outs[vout]
            if (!out) return null
            inputs += Number(out.value)
        } else {
            return null
        }
    }
    const outputs = psbt.txOutputs.reduce((sum, out) => sum + Number(out.value), 0)
    return inputs - outputs
}

const BITCOIN_CONSTANTS = {
    DUST_LIMIT_P2WPKH: 294,
    BASE_TX_SIZE: 10,
    INPUT_SIZE: 68,
    OUTPUT_SIZE: 31,
    SAT_PER_VBYTE: 1,
    MAX_ATTEMPTS: 100,
    MAX_INDEX: 100,
    DEFAULT_NETWORK: bitcoin.networks.testnet,
    MAX_EMPTY: 5,
}

// @ts-expect-error
export class BTC extends DefaultChain {
    static networks = bitcoin.networks

    declare provider: string
    network: bitcoin.Network
    override wallet: ECPairInterface
    address?: string
    private changeIndex: number = 0
    private lastUsedUtxos: { txid: string; vout: number; derivedKey?: any }[] =
        []
    private usedChangeAddresses: Set<string> = new Set() // For storing used change addresses
    /** PSBTs preparePays built at a fee rate it already checked. */
    private readonly builtAtCheckedRate = new WeakSet<bitcoin.Psbt>()
    feeCaps: BtcFeeCaps = {
        maxFeeRate: BTC_DEFAULT_MAX_FEE_RATE,
        maxTotalFee: BTC_DEFAULT_MAX_TOTAL_FEE,
    }

    constructor(
        rpc_url: string,
        network: bitcoin.Network = BITCOIN_CONSTANTS.DEFAULT_NETWORK,
    ) {
        super(rpc_url)
        // Entries carry the derived HD child keys used to sign the last tx.
        hideSecretFields(this, ["lastUsedUtxos"])
        this.name = "btc"
        this.provider = rpc_url
        this.network = network
    }

    /**
     * Infer the Bitcoin network from the RPC URL
     * Returns mainnet by default if URL is null/undefined/empty
     */
    static inferNetworkFromUrl(rpc_url: string | null | undefined): bitcoin.Network {
        if (!rpc_url) {
            return bitcoin.networks.bitcoin // Default to mainnet for verification
        }

        const lowerUrl = rpc_url.toLowerCase()
        if (lowerUrl.includes("testnet") || lowerUrl.includes("test")) {
            return bitcoin.networks.testnet
        }

        return bitcoin.networks.bitcoin // mainnet
    }

    static override async create<T extends BTC>(
        this: new (rpc_url: string, network: bitcoin.Network) => T,
        rpc_url: string | null,
        network?: bitcoin.Network,
    ): Promise<T> {
        const resolvedNetwork = network ?? BTC.inferNetworkFromUrl(rpc_url)
        const instance = new this(rpc_url ?? "", resolvedNetwork)
        if (rpc_url) {
            await instance.connect()
        }

        return instance
    }

    async connect(): Promise<boolean> {
        if (!this.rpc_url || !this.provider) {
            this.connected = false
            return false
        }

        try {
            const url = this.getApiUrl("/blocks/tip/height")
            const response = await this.rpcGet(url)
            this.connected = response.data !== undefined && response.data !== null && response.data !== ""
            return this.connected
        } catch (error) {
            this.connected = false
            return false
        }
    }

    private async rpcGet(url: string) {
        assertRpcReady("btc", this.rpc_url, this.provider)
        try {
            return await axios.get(url, axiosRpcConfig())
        } catch (error) {
            rethrowChainGuard(error)
            throw toChainRpcError("btc", error)
        }
    }

    /**
     * Generate a private key for the BTC chain
     * @param seed - The seed to generate the private key from (optional)
     * @returns The private key as a WIF string
     */
    generatePrivateKey(seed?: Buffer): string {
        if (seed) {
            // BIP84 receive key 0 of the network's coin type
            const root = bip32.fromSeed(seed, this.network)
            const child = root.derivePath(this.receivePath())
            return child.toWIF()
        } else {
            // Generate random key if no seed provided
            const keyPair = ECPair.makeRandom({ network: this.network })
            return keyPair.toWIF()
        }
    }

    /**
     * BIP84 receive key 0: coin type 0' on mainnet, 1' on every test network.
     * A test-network wallet then never holds the mainnet key, so nothing it
     * signs can spend a mainnet output: a segwit signature names outputs and
     * values but no network.
     */
    private receivePath(): string {
        const coinType = this.network.bech32 === bitcoin.networks.bitcoin.bech32 ? 0 : 1
        return `m/84'/${coinType}'/0'/0/0`
    }

    /**
     * Fetches the transaction an endpoint says created `utxo` and refuses the
     * input unless that transaction has the claimed id and its output pays
     * `script` the claimed value. The endpoint's list alone proves nothing.
     */
    private async assertReportedOutput(
        utxo: { txid: unknown; vout: unknown; value: unknown },
        script: Buffer,
    ): Promise<void> {
        const { txid, vout, value } = utxo
        if (
            typeof txid !== "string" ||
            !/^[0-9a-f]{64}$/i.test(txid) ||
            typeof vout !== "number" ||
            !Number.isSafeInteger(vout) ||
            vout < 0 ||
            typeof value !== "number" ||
            !Number.isSafeInteger(value) ||
            value <= 0
        ) {
            throw new ChainRpcError("btc", "Bitcoin UTXO entry is malformed. Nothing was signed.", "failed")
        }
        let previous: bitcoin.Transaction
        try {
            previous = bitcoin.Transaction.fromHex((await this.getTxHex(txid)).trim())
        } catch (error) {
            rethrowChainGuard(error)
            throw new ChainRpcError("btc", `Bitcoin transaction ${txid} could not be read. Nothing was signed.`, "failed")
        }
        const output = previous.outs[vout]
        if (
            previous.getId() !== txid.toLowerCase() ||
            !output ||
            Number(output.value) !== value ||
            !Buffer.from(output.script).equals(script)
        ) {
            throw new ChainRpcError(
                "btc",
                `Bitcoin UTXO ${txid}:${vout} is not an output of ${value} satoshi to this wallet. Nothing was signed.`,
                "failed",
            )
        }
    }

    private async generateChangeAddress(): Promise<string> {
        const seed = this.wallet.privateKey!
        const root = bip32.fromSeed(seed, this.network)
        let address: string | undefined
        let attempts = 0

        // Check if the address has been used before
        while (attempts < BITCOIN_CONSTANTS.MAX_ATTEMPTS) {
            const child = root.derivePath(`m/84'/1'/0'/1/${this.changeIndex}`)
            const payment = bitcoin.payments.p2wpkh({
                pubkey: Buffer.from(child.publicKey),
                network: this.network,
            })
            address = payment.address!

            // Check if there is a UTXO at this address (i.e., if it was used)
            const utxos = await this.fetchUTXOs(address)
            if (utxos.length === 0 && !this.usedChangeAddresses.has(address)) {
                this.usedChangeAddresses.add(address) // Add to the list of used addresses
                this.changeIndex++
                return address
            }
            this.changeIndex++
            attempts++
        }

        throw new Error(
            "Failed to generate a unique change address after maximum attempts",
        )
    }

    /**
     * Connect wallet using either a WIF private key or a BIP39 mnemonic phrase
     * @param privateKeyOrMnemonic - WIF private key or 12/24 word mnemonic phrase
     */
    async connectWallet(privateKeyOrMnemonic: string): Promise<ECPairInterface> {
        const secret = assertNonEmptySecret("btc", privateKeyOrMnemonic, "Bitcoin private key")
        try {
            // Check if input is a mnemonic (contains spaces and valid word count)
            const words = secret.split(/\s+/)
            const isMnemonic = (words.length === 12 || words.length === 24) && bip39.validateMnemonic(secret)

            if (isMnemonic) {
                // Derive key from mnemonic using BIP84 path (native SegWit)
                const seed = bip39.mnemonicToSeedSync(secret)
                const root = bip32.fromSeed(seed, this.network)
                const child = root.derivePath(this.receivePath())
                if (!child.privateKey) {
                    throw new Error("Failed to derive private key from mnemonic.")
                }
                this.wallet = ECPair.fromPrivateKey(child.privateKey, { network: this.network })
            } else {
                // Assume WIF format
                this.wallet = ECPair.fromWIF(secret, this.network)
            }

            const { address } = bitcoin.payments.p2wpkh({
                pubkey: Buffer.from(this.wallet.publicKey),
                network: this.network,
            })
            this.address = address
            return this.wallet
        } catch (error) {
            rethrowChainGuard(error)
            throw new InvalidChainKeyError("btc", "Failed to connect wallet")
        }
    }

    getAddress(): string {
        required(this.address, "Wallet not connected")
        return this.address!
    }

    private getApiUrl(path: string): string {
        const baseUrl = this.provider.replace(/\/api$/, "")
        return `${baseUrl}/api${path}`
    }

    async fetchUTXOs(address: string): Promise<any[]> {
        assertBtcAddress(address, this.network)
        assertRpcReady("btc", this.rpc_url, this.provider)
        try {
            const url = this.getApiUrl(`/address/${address}/utxo`)
            const response = await this.rpcGet(url)
            if (!Array.isArray(response.data)) {
                throw new ChainRpcError(
                    "btc",
                    "Bitcoin UTXO response was not a list",
                    "failed",
                )
            }
            return response.data
        } catch (error) {
            rethrowChainGuard(error)
            throw new ChainRpcError("btc", "Error receiving UTXOs", "failed")
        }
    }

    async fetchAllUTXOs(): Promise<any[]> {
        const mainAddressUTXOs = await this.fetchUTXOs(this.getAddress())
        const seed = this.wallet.privateKey!
        const root = bip32.fromSeed(seed, this.network)
        let changeUTXOs: any[] = []
        let i = 0
        let emptyCount = 0

        while (
            i < BITCOIN_CONSTANTS.MAX_INDEX &&
            emptyCount < BITCOIN_CONSTANTS.MAX_EMPTY
        ) {
            const child = root.derivePath(`m/84'/1'/0'/1/${i}`)
            const { address } = bitcoin.payments.p2wpkh({
                pubkey: Buffer.from(child.publicKey),
                network: this.network,
            })
            const utxos = await this.fetchUTXOs(address!)
            if (utxos.length === 0) {
                emptyCount++
            } else {
                emptyCount = 0
            }
            changeUTXOs = changeUTXOs.concat(
                utxos.map(utxo => ({
                    ...utxo,
                    derivedKey: child,
                })),
            )
            i++
        }

        return [...mainAddressUTXOs, ...changeUTXOs]
    }

    async getTxHex(txid: string): Promise<string> {
        if (typeof txid !== "string" || !/^[0-9a-fA-F]{64}$/.test(txid.trim())) {
            throw new InvalidChainAddressError("btc", "Bitcoin transaction id is invalid")
        }
        assertRpcReady("btc", this.rpc_url, this.provider)
        try {
            const url = this.getApiUrl(`/tx/${txid.trim()}/hex`)
            const response = await this.rpcGet(url)
            if (typeof response.data !== "string" || response.data.trim() === "") {
                throw new ChainRpcError("btc", "Bitcoin transaction hex was empty", "failed")
            }
            return response.data
        } catch (error) {
            rethrowChainGuard(error)
            throw new ChainRpcError("btc", "Failed to get transaction hex", "failed")
        }
    }

    private toSigner(ecpair: ECPairInterface): bitcoin.Signer {
        return {
            publicKey: Buffer.from(ecpair.publicKey),
            sign: (hash: Buffer, lowR?: boolean) => {
                const signature = ecpair.sign(hash, lowR)
                return Buffer.from(signature)
            },
        }
    }

    /** Changes the fee caps; null lifts one. */
    setFeeCaps(caps: Partial<BtcFeeCaps>) {
        this.feeCaps = { ...this.feeCaps, ...caps }
    }

    private assertFeeRateWithinCaps(rate: number): number {
        const { maxFeeRate } = this.feeCaps
        if (maxFeeRate !== null && rate > maxFeeRate) {
            throw new FeeCapError(
                this.name,
                `fee rate ${rate} sat/vbyte is over the cap of ${maxFeeRate} sat/vbyte. Nothing was signed.`,
            )
        }
        return rate
    }

    private assertFeeWithinCaps(psbt: bitcoin.Psbt) {
        const { maxTotalFee } = this.feeCaps
        if (maxTotalFee === null) return
        const fee = psbtFee(psbt)
        if (fee === null) {
            throw new FeeCapError(
                this.name,
                "the fee cannot be checked: an input carries no previous output value. Nothing was signed.",
            )
        }
        if (fee > maxTotalFee) {
            throw new FeeCapError(
                this.name,
                `fee of ${fee} satoshi is over the cap of ${maxTotalFee} satoshi. Nothing was signed.`,
            )
        }
    }

    /**
     * A PSBT the caller built is held to the rate cap too, its size
     * estimated as P2WPKH inputs and outputs: a larger input type only makes
     * the estimate stricter.
     */
    private assertBuiltFeeRateWithinCaps(psbt: bitcoin.Psbt) {
        const { maxFeeRate } = this.feeCaps
        if (maxFeeRate === null || this.builtAtCheckedRate.has(psbt)) return
        const fee = psbtFee(psbt)
        if (fee === null) {
            throw new FeeCapError(
                this.name,
                "the fee cannot be checked: an input carries no previous output value. Nothing was signed.",
            )
        }
        const vsize =
            BITCOIN_CONSTANTS.BASE_TX_SIZE +
            psbt.inputCount * BITCOIN_CONSTANTS.INPUT_SIZE +
            psbt.txOutputs.length * BITCOIN_CONSTANTS.OUTPUT_SIZE
        if (fee > Math.ceil(maxFeeRate * vsize)) {
            throw new FeeCapError(
                this.name,
                `fee rate of about ${Math.ceil(fee / vsize)} sat/vbyte is over the cap of ${maxFeeRate} sat/vbyte. Nothing was signed.`,
            )
        }
    }

    async preparePay(
        address: string,
        amount: string,
        overrideFeeRate?: number,
        addNoise: boolean = false,
    ): Promise<string> {
        const txs = await this.preparePays(
            [{ address, amount }],
            overrideFeeRate,
            addNoise,
        )
        return txs[0]
    }

    async preparePays(
        payments: IPayParams[],
        overrideFeeRate?: number,
        addNoise: boolean = false,
    ): Promise<string[]> {
        if (overrideFeeRate !== undefined) {
            assertBtcFeeRate(overrideFeeRate)
        }
        for (const payment of payments) {
            assertBtcAddress(String(payment.address ?? ""), this.network)
            assertBtcSatoshis(payment.amount as string)
        }
        required(this.wallet, "Wallet not connected")
        assertRpcReady("btc", this.rpc_url, this.provider)
        // One quote for the whole batch, so every estimate uses the checked rate
        const feeRate = this.assertFeeRateWithinCaps(await this.getFeeRate(overrideFeeRate))
        let availableUtxos = await this.fetchAllUTXOs()
        const psbts: bitcoin.Psbt[] = []

        for (const payment of payments) {
            const { psbt, usedUtxos } = await this.createUnsignedPSBT(
                payment.address,
                payment.amount as string,
                availableUtxos,
                feeRate,
                addNoise,
            )
            this.builtAtCheckedRate.add(psbt)
            psbts.push(psbt)
            this.lastUsedUtxos = usedUtxos.map((u, i) => ({
                ...u,
                derivedKey: availableUtxos.find(
                    utxo => utxo.txid === u.txid && utxo.vout === u.vout,
                )?.derivedKey,
            }))
            availableUtxos = availableUtxos.filter(
                utxo =>
                    !usedUtxos.some(
                        used =>
                            used.txid === utxo.txid && used.vout === utxo.vout,
                    ),
            )
        }

        return this.signTransactions(psbts)
    }

    private async createUnsignedPSBT(
        address: string,
        amount: string,
        availableUtxos: any[],
        overrideFeeRate?: number,
        addNoise: boolean = false,
    ): Promise<{
        psbt: bitcoin.Psbt
        usedUtxos: { txid: string; vout: number }[]
    }> {
        const amountNum = assertBtcSatoshis(amount)
        assertBtcAddress(address, this.network)

        if (availableUtxos.length === 0) throw new Error("No UTXOs available")

        const psbt = new bitcoin.Psbt({ network: this.network })
        let totalInput = 0
        let inputCount = 0
        const usedUtxos: { txid: string; vout: number }[] = []
        const inputAddresses: Set<string> = new Set() // Store input addresses for verification

        const sortedUtxos = [...availableUtxos].sort(
            (a, b) => b.value - a.value,
        )
        const outputCount = addNoise ? 3 : 2
        let estimatedFee = await this.calculateFee(
            1,
            outputCount,
            overrideFeeRate,
        )

        for (const utxo of sortedUtxos) {
            const pubkey = utxo.derivedKey
                ? utxo.derivedKey.publicKey
                : this.wallet.publicKey
            const p2wpkh = bitcoin.payments.p2wpkh({
                pubkey: Buffer.from(pubkey),
                network: this.network,
            })
            const utxoAddress = p2wpkh.address!
            await this.assertReportedOutput(utxo, p2wpkh.output!)
            inputAddresses.add(utxoAddress) // Save input address
            psbt.addInput({
                hash: utxo.txid,
                index: utxo.vout,
                witnessUtxo: {
                    script: p2wpkh.output!,
                    value: utxo.value,
                },
                sequence: 0xfffffffe, // Enable RBF
            })
            totalInput += utxo.value
            inputCount++
            usedUtxos.push({ txid: utxo.txid, vout: utxo.vout })

            estimatedFee = await this.calculateFee(
                inputCount,
                outputCount,
                overrideFeeRate,
            )
            if (totalInput >= amountNum + estimatedFee) break
        }

        const finalFee = await this.calculateFee(
            inputCount,
            outputCount,
            overrideFeeRate,
        )
        if (totalInput < amountNum + finalFee) {
            throw new Error(
                `Insufficient funds: There is ${totalInput}, need ${amountNum + finalFee
                }`,
            )
        }

        psbt.addOutput({
            address,
            value: amountNum,
        })

        const change = totalInput - amountNum - finalFee
        let remainingChange = change

        if (
            addNoise &&
            remainingChange >= BITCOIN_CONSTANTS.DUST_LIMIT_P2WPKH * 2
        ) {
            const noiseAmount = Math.floor(remainingChange / 3)
            if (noiseAmount >= BITCOIN_CONSTANTS.DUST_LIMIT_P2WPKH) {
                const noiseAddress = await this.generateChangeAddress()
                if (inputAddresses.has(noiseAddress)) {
                    throw new Error(
                        "Generated noise address matches an input address",
                    )
                }

                psbt.addOutput({
                    address: noiseAddress,
                    value: noiseAmount,
                })
                remainingChange -= noiseAmount
            }
        }

        if (remainingChange >= BITCOIN_CONSTANTS.DUST_LIMIT_P2WPKH) {
            const changeAddress = await this.generateChangeAddress()
            if (inputAddresses.has(changeAddress)) {
                throw new Error(
                    "Generated change address matches an input address",
                )
            }
            psbt.addOutput({
                address: changeAddress,
                value: remainingChange,
            })
        } else if (remainingChange > 0) {
            console.log(
                `The remaining ${remainingChange} satoshi went to the commission`,
            )
        }

        return { psbt, usedUtxos }
    }

    async getFeeRate(overrideRate?: number): Promise<number> {
        if (overrideRate !== undefined) {
            return assertBtcFeeRate(overrideRate)
        }
        // A missing quote used to fall back to 1 sat/vbyte and still sign.
        assertRpcReady("btc", this.rpc_url, this.provider)
        const response = await this.rpcGet(this.getApiUrl("/fee-estimates"))
        const quoted = Number(response.data?.["2"])
        const feeRate = Math.ceil(quoted)
        if (!Number.isFinite(feeRate) || feeRate <= 0) {
            throw new ChainRpcError(
                "btc",
                "Bitcoin fee estimate was missing or not positive",
                "failed",
            )
        }
        return feeRate
    }

    private async calculateFee(
        inputsCount: number,
        outputsCount: number,
        overrideFeeRate?: number,
    ): Promise<number> {
        const txSize =
            BITCOIN_CONSTANTS.BASE_TX_SIZE +
            inputsCount * BITCOIN_CONSTANTS.INPUT_SIZE +
            outputsCount * BITCOIN_CONSTANTS.OUTPUT_SIZE
        const feeRate = await this.getFeeRate(overrideFeeRate)
        const fee = Math.ceil(txSize * feeRate)
        return fee
    }

    async signTransaction(psbt: bitcoin.Psbt): Promise<string> {
        const [signed] = await this.signTransactions([psbt])
        return signed
    }

    async signTransactions(psbts: bitcoin.Psbt[]): Promise<string[]> {
        required(this.wallet, "Wallet not connected")
        for (const psbt of psbts) {
            this.assertFeeWithinCaps(psbt)
            this.assertBuiltFeeRateWithinCaps(psbt)
        }

        return psbts.map(psbt => {
            psbt.data.inputs.forEach((input, index) => {
                const utxo = this.lastUsedUtxos[index]
                const keyPair = utxo.derivedKey || this.wallet
                psbt.signInput(index, this.toSigner(keyPair))
            })
            psbt.finalizeAllInputs()
            const tx = psbt.extractTransaction()
            const txHex = tx.toHex()
            return txHex
        })
    }

    async getBalance(): Promise<string> {
        assertRpcReady("btc", this.rpc_url, this.provider)
        required(this.wallet, "Wallet not connected")
        const utxos = await this.fetchAllUTXOs()
        const totalBalance = utxos.reduce((sum, utxo) => sum + utxo.value, 0)
        return totalBalance.toString()
    }

    async getEmptyTransaction(): Promise<any> {
        return {
            version: 2,
            locktime: 0,
            ins: [],
            outs: [],
        }
    }

    /**
     * Get the legacy P2PKH address for signature verification
     * Bitcoin message signatures can only be verified against legacy addresses
     */
    getLegacyAddress(): string {
        required(this.wallet, "Wallet not connected")

        const { address } = bitcoin.payments.p2pkh({
            pubkey: Buffer.from(this.wallet.publicKey),
            network: this.network,
        })

        return address!
    }

    /**
     * Get the public key as hex string (needed for signature verification)
     */
    override getPublicKey(): string {
        required(this.wallet, "Wallet not connected")

        return Buffer.from(this.wallet.publicKey).toString("hex")
    }

    async signMessage(
        message: string,
        options?: { privateKey?: string },
    ): Promise<string> {
        let keyPair: ECPairInterface
        if (options?.privateKey !== undefined) {
            const secret = assertNonEmptySecret("btc", options.privateKey, "Bitcoin private key")
            try {
                keyPair = ECPair.fromWIF(secret, this.network)
            } catch (error) {
                rethrowChainGuard(error)
                throw new InvalidChainKeyError("btc", "Bitcoin private key is invalid")
            }
        } else {
            required(this.wallet, "Wallet not connected")
            keyPair = this.wallet
        }

        const privateKey = Buffer.from(keyPair.privateKey!)
        // Use legacy signature format (no segwitType) for maximum compatibility
        const signature = bitcoinMessage.sign(
            message,
            privateKey,
            keyPair.compressed,
            this.network.messagePrefix,
        )

        return signature.toString("base64")
    }

    /**
     * Infer the Bitcoin network from an address format
     * Mainnet: starts with 1, 3, or bc1
     * Testnet: starts with m, n, 2, or tb1
     */
    static inferNetworkFromAddress(address: string): bitcoin.Network {
        if (!address) return bitcoin.networks.bitcoin

        // Mainnet patterns
        if (address.startsWith("1") || address.startsWith("3") || address.toLowerCase().startsWith("bc1")) {
            return bitcoin.networks.bitcoin
        }

        // Testnet patterns
        if (address.startsWith("m") || address.startsWith("n") || address.startsWith("2") || address.toLowerCase().startsWith("tb1")) {
            return bitcoin.networks.testnet
        }

        // Default to mainnet
        return bitcoin.networks.bitcoin
    }

    async verifyMessage(
        message: string,
        signature: string,
        address: string,
    ): Promise<boolean> {
        if (!verifyInputWithinBounds(message, signature, address)) return false
        try {
            // Infer network from address to use correct message prefix
            const network = BTC.inferNetworkFromAddress(address)

            return bitcoinMessage.verify(
                message,
                address,
                Buffer.from(signature, "base64"),
                network.messagePrefix,
                true, // checkSegwitAlways to support both legacy and SegWit
            )
        } catch (error) {
            return false
        }
    }
}
