/* INFO
This library contains all the functions that are used to interact with the demos blockchain.
*/

/* eslint-disable no-unused-vars */
/* eslint-disable no-undef */
import axios, { AxiosError } from "axios"
import { Buffer } from "buffer"
import * as skeletons from "./utils/skeletons"
import {
    assertL2psUid,
    isProtocolSigningPreimage,
    l2psTxSignaturePreimage,
    txSignaturePreimage,
} from "./utils/txSignaturePreimage"
import { personalMessagePreimage } from "./utils/personalMessage"
import { BroadcastOutcomeUnknownError, TransportError } from "./TransportError"
import { NodeCallError } from "./NodeCallError"

// NOTE Including custom libraries from Demos
import { DemosTransactions } from "./DemosTransactions"
import { NonceManager } from "./NonceManager"
import { DemosWebAuth } from "./DemosWebAuth"
import { prepareXMPayload } from "./XMTransactions"

import {
    Block,
    IPeer,
    RawTransaction,
    SigningAlgorithm,
    Transaction,
    TransactionContent,
    XMScript,
} from "@/types"
import { AddressInfo } from "@/types/blockchain/address"
import type { ValidatorInfo } from "@/types/validator/ValidatorTypes"
import type {
    NetworkParameters,
    NetworkUpgradeProposal,
    ProposalVoteInfo,
} from "@/types/blockchain/NetworkParameters"
import type {
    BlockSegment,
    ChainIdentity,
    FinalizedHead,
    StorageProgramLimits,
    StorageProof,
    TransactionProof,
    TransactionStatus,
    ValidatorSet,
} from "@/types/blockchain/finality"
import {
    RPCRequest,
    RPCResponse,
    RPCResponseWithValidityData,
    rpcRecord,
} from "@/types/communication/rpc"
//import { l2psCalls } from "@/l2ps"
import {
    l2psHistoryAuthMessage,
    legacyL2psHistoryAuthMessage,
    type L2PSHistoryOptions,
    type L2PSHistoryPage,
} from "@/l2ps/history"
import type { IBufferized } from "./types/IBuffer"
import { IKeyPair } from "./types/KeyPair"
import { _required as required } from "./utils/required"
import { web2Calls } from "./Web2Calls"
import {
    createProgrammaticTx,
    type ProgrammaticTx,
} from "./programmatic"
import {
    hexToUint8Array,
    uint8ArrayToHex,
    UnifiedCrypto,
} from "@/encryption/unifiedCrypto"
import { GCRGeneration, VALIDATOR_SEAT_TX_TYPES } from "./GCRGeneration"
import { Hashing } from "@/encryption/Hashing"
import { audienceKey, bodyBoundAuthHeaders } from "./utils/bodyBoundAuth"
import { warnLegacySeedPath } from "@/encryption/legacySeedWarning"
import {
    hideSecretFields,
    INSPECT_CUSTOM,
    redactedInspect,
} from "@/encryption/secretFields"
import { OS_PER_DEM, demToOs, parseOsString } from "@/denomination"
import { assertValidNonce, resolveNonce } from "@/utils"
import { serializeTransactionContent } from "@/denomination/serializerGate"
import {
    NetworkFeeUnavailableError,
    NetworkInfoUnavailableError,
    SubDemPrecisionError,
    isGasFeeSeparationActive,
    isNftValidatorGatingActive,
    type ForkStatus,
    type NetworkInfo,
} from "@/denomination/networkInfo"
import * as bip39 from "@scure/bip39"
import { TweetSimplified } from "@/types"
import { GetDiscordMessageResult } from "@/types/web2/discord"
// TLSNotary is dynamically imported to avoid bundling issues with webpack
// The worker.js reference and WASM dependencies break static bundling
import type { TLSNotary, TLSNotaryConfig } from "@/tlsnotary"
// Plain constants and a resolver, no wasm: safe to import statically.
import { resolveNotary } from "@/tlsnotary/network"
import { wordList } from "@/encryption/PQC/falconts"
import {
    StorageProgram,
    StorageProgramData,
    StorageProgramPayload,
} from "@/storage"
import { StorageProgramResponse } from "@/storage/StorageProgram"

/** Options of {@link Demos.connect}. */
export interface ConnectOptions {
    /** Signing refuses unless the node reports this chain id. */
    expectedChainId?: number
}

async function sleep(ms: number, signal?: AbortSignal) {
    return new Promise<void>(resolve => {
        const done = () => {
            clearTimeout(timer)
            signal?.removeEventListener("abort", done)
            resolve()
        }
        const timer = setTimeout(done, signal?.aborted ? 0 : ms)
        signal?.addEventListener("abort", done)
    })
}

/**
 * Throws unless the trimmed `connectWallet` string `phrase` is a canonical
 * English BIP-39 mnemonic or a 128-char hex string. Returns whether it is a
 * valid mnemonic.
 */
function checkRecoveryPhrase(phrase: string): boolean {
    // bip39 validates the NFKD form, but derivation hashes the string
    // as given, so full-width letters or U+3000 between words would
    // pass validation and open a different wallet. Refuse them.
    if (phrase.normalize("NFKD") !== phrase) {
        throw new Error(
            "Invalid recovery phrase: it contains non-canonical characters (for example full-width letters or ideographic spaces). Only English BIP-39 phrases are accepted. Type it in plain lowercase letters separated by single ASCII spaces. If this exact phrase opened a wallet with SDK 2.3.16 to 4.0.21, see the upgrade note in https://github.com/kynesyslabs/sdks/blob/main/CHANGELOG.md",
        )
    }

    if (bip39.validateMnemonic(phrase, wordList)) {
        return true
    }

    // A malformed phrase with an accepted word count (a typo, capitalised
    // word or bad checksum) used to derive a different wallet silently;
    // other invalid strings already threw `Invalid mnemonic` inside bip39.
    // Refuse both. A 128-char hex string is let through and still fails
    // inside bip39, as before.
    if (!/^[0-9a-fA-F]{128}$/.test(phrase)) {
        throw new Error(
            "Invalid recovery phrase: not a valid English BIP-39 mnemonic. Check the spelling, that every word is lowercase, and that words are separated by single spaces. If this exact phrase opened a wallet with SDK 2.3.16 to 4.0.21, see the upgrade note in https://github.com/kynesyslabs/sdks/blob/main/CHANGELOG.md",
        )
    }
    return false
}

function isTransactionBroadcast(request: RPCRequest): boolean {
    const first = rpcRecord(request.params?.[0])
    return request.method === "execute" && first?.extra === "broadcastTx"
}

type WalletConnectionOptions = {
    algorithm?: SigningAlgorithm
    /** Include the ed25519 signature when signing with an unlinked PQC keypair. */
    dual_sign?: boolean
}

/** Bounded description of an unexpected nodeCall reply. */
/** The nonce-manager key of an account's private transfers in one subnet; no address holds ":". */
function l2psNonceKey(address: string, l2psUid: string): string {
    return `${address}:l2ps:${l2psUid}`
}

/**
 * The sequencer key a broadcast spends. Settled L2PS transfers bind the
 * subnet nonce; every other transaction binds the L1 address.
 */
function nonceKeyForBroadcast(address: string, tx: Transaction): string {
    const payload = Array.isArray(tx.content?.data) ? tx.content.data[1] : undefined
    if (payload && typeof payload === "object") {
        const body = payload as { settlement?: unknown; l2ps_uid?: unknown }
        if (
            body.settlement &&
            typeof body.l2ps_uid === "string" &&
            body.l2ps_uid.length > 0
        ) {
            return l2psNonceKey(address, body.l2ps_uid)
        }
    }
    return address
}

function describeNonceReply(reply: unknown): string {
    const body = (reply as { response?: unknown } | null)?.response
    let description: string
    if (body instanceof TransportError) {
        const cause = body.cause as {
            code?: string
            response?: { status?: number }
        } | null
        const reason = cause?.response?.status ?? cause?.code ?? "unknown"
        return `transport failure after ${body.attempts} attempt(s): ${reason}`
    } else if (body instanceof Error) {
        return body.message.length > 200 ? `…${body.message.slice(-200)}` : body.message
    } else if (typeof reply === "string") {
        description = reply.slice(0, 201).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "?")
    } else if (reply !== null && typeof reply === "object") {
        description = Array.isArray(reply) ? "[array]" : "[object]"
    } else if (typeof reply === "function" || typeof reply === "symbol" || typeof reply === "bigint") {
        description = `[${typeof reply}]`
    } else {
        description = String(reply)
    }
    return description.length > 200 ? `${description.slice(0, 200)}…` : description
}

/**
 * `call()` answers a transport failure with `{ result: 500, response,
 * require_reply, extra }` instead of throwing, and a node error can come
 * back as the same envelope with another non-200 `result`. A successful
 * nodeCall is the inner payload (a number, a string, an array, or a
 * block/tx), which does not carry an RPC status. Handing the envelope
 * back cast as that payload lets a caller treat a failure as data.
 */
function rejectNodeCallErrorEnvelope(method: string, value: unknown): void {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return
    }
    const result = (value as { result?: unknown }).result
    if (typeof result !== "number" || result === 200) return
    // `{ result: 500 }` is the transport-failure envelope even when the
    // other fields were dropped. Any other non-200 status is the same
    // shape with a body (`response`) or the RPC bookkeeping fields.
    const envelope =
        result === 500 ||
        "response" in value ||
        "require_reply" in value ||
        "extra" in value
    if (!envelope) return
    throw new Error(
        `${method}: the node returned an error envelope (result ${result}): ${describeNonceReply(value)}`,
    )
}

// A dispatched head read can fail at the RPC layer even with HTTP 200.
// call("nodeCall", ...) unwraps the reply, leaving only this sentinel.
function rejectHeadReadError(method: string, value: unknown): void {
    rejectNodeCallErrorEnvelope(method, value)
    if (value === "STATE_NOT_READY") {
        throw new Error(`${method}: STATE_NOT_READY`)
    }
}

// TODO WIP modularize this behemoth (see l2psCalls as an example)

/**
 * This class provides methods to interact with the DEMOS blockchain.
 */
export class Demos {
    algorithm: SigningAlgorithm = "ed25519"
    crypto: UnifiedCrypto = null
    private static _instance: Demos | null = null
    // REVIEW: Unique instance ID for per-instance crypto isolation (fixes multi-instance identity bleed)
    private readonly _cryptoInstanceId = crypto.randomUUID()

    /** The RPC URL of the demos node */
    private rpc_url: string = null

    /** Cached TLSNotary instance */
    private _tlsnotaryInstance: TLSNotary | null = null

    /** The genesis hash body-bound calls name, per RPC URL. */
    private _genesisHashCache: { rpcUrl: string; hash: string } | null = null

    private _cachedNetworkParameters: NetworkParameters | null = null
    private _cachedNetworkParametersAt = 0
    private _cachedNetworkParametersRpcUrl: string | null = null

    // P4 commit 3: per-instance cached fork status. `null` after a failed
    // detection attempt (`_cachedNetworkInfoFailed = true`) means we have
    // already assumed pre-fork; we keep this state until the rpc_url
    // changes or the failed-cache TTL elapses, to avoid hammering an
    // unreachable node, and warn exactly once.
    //
    // PR-86 myc#18 — keyed by rpc_url, mirroring `_cachedNetworkParametersRpcUrl`.
    // Without this, a single Demos instance reused across two RPCs (one
    // pre-fork, one post-fork) would lock onto the first answer and sign
    // transactions with the wrong wire shape against the second.
    private _cachedNetworkInfo: NetworkInfo | null = null
    private _cachedNetworkInfoRpcUrl: string | null = null
    private _cachedNetworkInfoFailed: boolean = false
    private _cachedNetworkInfoFailedAt: number = 0
    private _cachedNetworkInfoWarned: boolean = false
    private _staleNetworkInfoWarned: boolean = false
    private _unpinnedSigningWarned: boolean = false
    /**
     * When the successful answer was cached. Consulted while a known fork
     * is missing or still pending — see `_cachedAnswerStillHolds`.
     */
    private _cachedNetworkInfoAt: number = 0
    /**
     * Chain id pinned by the last successful {@link connect}. Signing
     * throws when the node reports a different one. `undefined` means the
     * caller did not pin a chain.
     */
    private _expectedChainId: number | undefined
    /**
     * TTL for the failed-detection memo. After this elapses we re-attempt
     * `getNetworkInfo` so a transient outage doesn't poison the instance
     * forever. The warn-once flag is sticky across retries — operators
     * still see the warning exactly once per instance lifetime.
     */
    private static readonly _NETWORK_INFO_FAILURE_TTL_MS = 30_000

    /**
     * How long a successful answer is trusted while a known fork is missing
     * or still pending. A fork that has activated never deactivates, so an
     * answer that names every known fork as active is cached for the
     * instance's life. An omitted fork is not "activated": a node that has
     * not started reporting `signatureDomain` yet would otherwise freeze
     * the legacy preimage after it upgrades.
     */
    private static readonly _NETWORK_INFO_PENDING_FORK_TTL_MS = 30_000

    /**
     * Forks this SDK branches on. A `getNetworkInfo` payload that omits one
     * has not said whether it is active, so the answer stays on the pending
     * TTL instead of being frozen. Keep this in step with
     * {@link NetworkInfo.forks}.
     */
    private static readonly _KNOWN_FORKS = [
        "osDenomination",
        "signatureDomain",
        "tlsnProofEnforcement",
        "tlsnVerified",
        "keylessWeb2Identity",
        "nftValidatorGating",
        "gasFeeSeparation",
    ] as const satisfies readonly (keyof NetworkInfo["forks"])[]

    /**
     * Per-attempt deadline for an RPC POST in {@link _doPost}, covering the
     * upload, the node's work and the whole reply. Generous on purpose, to
     * bound a stuck node while leaving room for slow calls. Calls can still
     * run longer (an XM broadcast runs its outside-chain operations inside the
     * call; a large upload or a large reply on a slow link); they fail at the
     * deadline, and a broadcast then ends as an unknown outcome while the
     * node may keep working.
     */
    private static readonly _RPC_TIMEOUT_MS = 120_000

    /**
     * Largest RPC reply {@link _doPost} reads. `confirm` echoes the whole
     * transaction back (inline IPFS content included), so the cap sits at V8's
     * string limit (2^29 - 24 chars; Node, Chromium), where a bigger reply
     * could not be decoded anyway; this stops it before it is buffered. Bun's
     * string limit is higher, so there the cap is stricter than needed. On the
     * browser XHR adapter the cap counts transferred, possibly compressed,
     * bytes.
     */
    private static readonly _RPC_MAX_RESPONSE_BYTES = 512 * 1024 * 1024

    /**
     * Client-side nonce sequencer. Opt-in via {@link enableAutoNonce}. When
     * enabled, transaction builders reserve nonces from this manager instead
     * of re-reading the lagging chain nonce, so batched sends from the same
     * address don't collide. See {@link NonceManager}.
     */
    private readonly _nonceManager = new NonceManager()
    private _autoNonce = false

    /** Connection status of the RPC URL */
    connected: boolean = false
    dual_sign: boolean = false

    /** Connection status of the wallet */
    get walletConnected(): boolean {
        // return this.keypair !== null && this.keypair.privateKey !== null
        return this.crypto && this.keypair != null
    }

    /** The keypair of the connected wallet */
    get keypair() {
        if (!this.crypto) {
            return null
        }

        switch (this.algorithm) {
            case "ed25519":
                return this.crypto.ed25519KeyPair
            case "falcon":
                return this.crypto.enigma.falcon_signing_keypair
            case "ml-dsa":
                return this.crypto.enigma.ml_dsa_signing_keypair
            default:
                throw new Error("Invalid algorithm " + this.algorithm)
        }
    }

    constructor() {
        hideSecretFields(this, ["crypto"])
        this.crypto = UnifiedCrypto.getInstance(this._cryptoInstanceId)
    }

    /**
     * Serialises without key material. The keys stay reachable by name
     * (`demos.keypair`, `demos.crypto`) for callers that export them on purpose.
     */
    toJSON() {
        let walletConnected = false
        try {
            walletConnected = !!this.walletConnected
        } catch {
            // An unknown algorithm makes the keypair getter throw; a log line must not.
        }
        return {
            algorithm: this.algorithm,
            connected: this.connected,
            walletConnected,
            dual_sign: this.dual_sign,
        }
    }

    [INSPECT_CUSTOM]() {
        return redactedInspect("Demos", this.toJSON())
    }

    static get instance() {
        if (!Demos._instance) {
            Demos._instance = new Demos()
        }

        return Demos._instance
    }

    /**
     * Generates a new mnemonic.
     *
     * @param strength - The strength of the mnemonic in bits. (128 bits = 12 words, 256 bits = 24 words). Default is 128 bits.
     * @returns The mnemonic
     */
    newMnemonic(strength: 128 | 256 = 128) {
        return bip39.generateMnemonic(wordList, strength)
    }

    /**
     * Connects to a RPC URL. Throws an error if the connection fails.
     *
     * The probe is the same bounded GET as the other node reads: a deadline
     * and a response-size cap. `connected` and `rpc_url` change only when
     * the node answers HTTP 200, so a 201 or a 5xx cannot mark the instance
     * connected to a URL it did not accept.
     *
     * @param rpc_url - The URL of the demos node
     * @param options.expectedChainId - When set, later signing refuses
     *   unless the node reports this chain id. A non-negative safe integer.
     *   Omit it to clear a pin set by an earlier connect.
     * @returns Whether the connection was successful
     * @throws When the probe fails, the status is not 200, or
     *   `expectedChainId` is not a non-negative safe integer.
     */
    async connect(
        rpc_url: string,
        options?: ConnectOptions,
    ): Promise<boolean> {
        const pinned = options?.expectedChainId
        if (
            pinned !== undefined &&
            !(Number.isSafeInteger(pinned) && pinned >= 0)
        ) {
            throw new Error(
                "connect: expectedChainId must be a non-negative integer",
            )
        }

        const response = await this._boundedGet(rpc_url)
        if (response.status !== 200) {
            throw new Error(
                `connect: the node answered HTTP ${response.status}, so the connection was not established`,
            )
        }

        // PR-86 myc#18: a fresh connect (or reconnect to a different
        // RPC) must drop the per-rpc cached fork status so the next
        // sign() re-detects against the new node. Don't reset the
        // warn-once flag — operators have already seen the warning
        // for this instance's lifetime.
        if (this.rpc_url !== rpc_url) {
            this._cachedNetworkInfo = null
            this._cachedNetworkInfoRpcUrl = null
            this._cachedNetworkInfoFailed = false
            this._cachedNetworkInfoFailedAt = 0
            this._cachedNetworkInfoAt = 0
            // Local nonce counters are tied to the previous node's state;
            // drop them so the next auto-nonce reservation reseeds from
            // the new node.
            this._nonceManager.resetAll()
        }
        this.rpc_url = rpc_url
        this.connected = true
        // The pin belongs to this connection. A reconnect that does not
        // pass one drops the previous pin rather than keeping it quietly.
        this._expectedChainId = pinned
        return this.connected
    }

    /**
     * One-call bootstrap: connect to a node and (optionally) a wallet, then
     * return the ready instance for immediate use with `demos.run.*`.
     *
     * Convenience wrapper over {@link connect} + {@link connectWallet} — no
     * new behaviour, just the two-step setup collapsed into one. Omit
     * `wallet` to connect read-only.
     *
     * @example
     * ```ts
     * import { Demos } from "@kynesyslabs/demosdk/websdk"
     * const demos = await Demos.start("https://node2.demos.sh", mnemonic, undefined, {
     *     expectedChainId, // the chain id of the network the wallet means to sign for
     * })
     * await demos.run.pay("0x...", 100n)
     * ```
     *
     * @param rpc_url - The URL of the demos node.
     * @param wallet - Mnemonic string. Raw seed bytes are deprecated for mnemonic
     *                 restoration and produce a different address.
     *                 Omit to connect without a wallet.
     * @param walletOptions - Forwarded to {@link connectWallet}.
     * @param connectOptions - Forwarded to {@link connect}. Pass
     *   `expectedChainId` for any wallet that holds funds: without it the
     *   node decides which chain a signature is valid on.
     * @returns This connected Demos instance.
     */
    async start(rpc_url: string, wallet?: string, walletOptions?: WalletConnectionOptions, connectOptions?: ConnectOptions): Promise<this>
    /** @deprecated Seed bytes derive a different address; pass the mnemonic string for new wallets. */
    async start(rpc_url: string, wallet: Uint8Array, walletOptions?: WalletConnectionOptions, connectOptions?: ConnectOptions): Promise<this>
    async start(rpc_url: string, wallet?: string | Uint8Array, walletOptions?: WalletConnectionOptions, connectOptions?: ConnectOptions): Promise<this>
    async start(
        rpc_url: string,
        wallet?: string | Uint8Array,
        walletOptions?: WalletConnectionOptions,
        connectOptions?: ConnectOptions,
    ): Promise<this> {
        await this.connect(rpc_url, connectOptions)
        if (wallet !== undefined) {
            await this.connectWallet(wallet, walletOptions)
        }
        return this
    }

    /**
     * Static one-call bootstrap over the shared singleton — starts
     * {@link Demos.instance} and returns it ready for `demos.run.*`.
     *
     * @example
     * ```ts
     * const demos = await Demos.start("https://node2.demos.sh", mnemonic, undefined, {
     *     expectedChainId, // the chain id of the network the wallet means to sign for
     * })
     * await demos.run.pay("0x...", 100n)
     * ```
     *
     * @param rpc_url - The URL of the demos node.
     * @param wallet - Mnemonic string. Raw seed bytes are deprecated for mnemonic
     *                 restoration and produce a different address.
     * @param walletOptions - Forwarded to {@link connectWallet}.
     * @param connectOptions - Forwarded to {@link connect}; see the instance `start`.
     * @returns The started shared Demos instance.
     */
    static async start(rpc_url: string, wallet?: string, walletOptions?: WalletConnectionOptions, connectOptions?: ConnectOptions): Promise<Demos>
    /** @deprecated Seed bytes derive a different address; pass the mnemonic string for new wallets. */
    static async start(rpc_url: string, wallet: Uint8Array, walletOptions?: WalletConnectionOptions, connectOptions?: ConnectOptions): Promise<Demos>
    static async start(rpc_url: string, wallet?: string | Uint8Array, walletOptions?: WalletConnectionOptions, connectOptions?: ConnectOptions): Promise<Demos>
    static async start(
        rpc_url: string,
        wallet?: string | Uint8Array,
        walletOptions?: WalletConnectionOptions,
        connectOptions?: ConnectOptions,
    ): Promise<Demos> {
        return Demos.instance.start(rpc_url, wallet, walletOptions, connectOptions)
    }

    /**
     * Connects to a Demos wallet. For mnemonic restoration, pass the phrase
     * string directly: `await demos.connectWallet(mnemonic)`.
     * Do not convert it to BIP39 seed bytes or a DemosWebAuth keypair first;
     * those legacy paths derive different addresses and remain unchanged.
     * Existing wallets must retain their original input type and derivation.
     *
     * @param masterSeed - The mnemonic string of the wallet
     * @param options - The options for the wallet connection
     * @param options.algorithm - The algorithm to use for the wallet
     * @param options.dual_sign - Whether to include the ed25519 signature along with the PQC signature, when
     * signing with unlinked PQC keypairs (i.e. PQC keypairs not linked to your ed25519 address on the network).
     *
     * @returns The public key of the wallet
     */
    async connectWallet(masterSeed: string, options?: WalletConnectionOptions): Promise<string>
    /**
     * @deprecated For mnemonic restoration, use connectWallet(mnemonic) with the
     * phrase string. Bytes derive a different address. Retained for existing wallets.
     */
    async connectWallet(masterSeed: Uint8Array, options?: WalletConnectionOptions): Promise<string>
    async connectWallet(masterSeed: string | Uint8Array, options?: WalletConnectionOptions): Promise<string>
    async connectWallet(
        masterSeed: string | Uint8Array,
        options?: WalletConnectionOptions,
    ) {
        if (!masterSeed) {
            throw new Error(
                "Master seed is required. Use `demos.newMnemonic()` to generate a new mnemonic.",
            )
        }

        let seed: Uint8Array = null
        // TODO: Convert masterSeed to 128 bytes

        if (
            typeof masterSeed !== "string" &&
            !(masterSeed instanceof Uint8Array)
        ) {
            throw new Error(
                "Invalid master seed: must be a string or a Uint8Array",
            )
        }

        // BIP39 seed bytes are 64 bytes; service keys and the 128-byte
        // prehashed master-seed path are not mnemonic restoration inputs.
        if (masterSeed instanceof Uint8Array && masterSeed.length === 64) {
            warnLegacySeedPath("bytes")
        }

        let hashable: string | Uint8Array = null

        if (typeof masterSeed === "string") {
            masterSeed = masterSeed.trim()

            if (!checkRecoveryPhrase(masterSeed)) {
                hashable = bip39.mnemonicToSeedSync(masterSeed)
            } else {
                hashable = masterSeed
            }
        }

        // Set only after the seed checks above, so a refused call leaves the
        // connected wallet's algorithm and dual signing untouched.
        this.algorithm = options?.algorithm || "ed25519"
        this.dual_sign = options?.dual_sign || false

        // NOTE: Reverted this bug to keep generating the same keypair
        // with the same mnemonic for mnemonics added to testnet during the incentives campaign.
        // TODO: Put back the "else" when we clear the testnet database.
        /* else */ if (masterSeed.length !== 128) {
            hashable = masterSeed
        }

        if (hashable) {
            const seedHash = Hashing.sha3_512(hashable)
            // remove the 0x prefix
            const seedHashHex = uint8ArrayToHex(seedHash).slice(2)
            seed = new TextEncoder().encode(seedHashHex)
        } else {
            seed = masterSeed as Uint8Array
        }

        // Always generate an ed25519 identity
        if (this.algorithm !== "ed25519") {
            await this.crypto.generateIdentity("ed25519", seed)
        }

        await this.crypto.generateIdentity(this.algorithm, seed)
        return uint8ArrayToHex(this.keypair.publicKey)
    }

    /**
     * Connect a wallet from a hex-encoded key instead of a mnemonic.
     *
     * `connectWallet(<string>)` refuses a string that is not a valid BIP-39
     * mnemonic, so a raw hex key cannot be passed there. This method decodes the
     * hex to bytes and feeds them to
     * `connectWallet` as the master seed — a deterministic identity from the key,
     * on the exact same derivation path as `connectWallet(<bytes>)`. Existing
     * derivation is unchanged.
     *
     * Note: the hex is used as the SDK **master seed**, not as a literal ed25519
     * seed — the keypair is still derived (sha3_512 → HKDF → forge). Use this for
     * service accounts that want a stable identity from a fixed secret; it does not
     * import a keypair produced by an external ed25519 tool.
     *
     * @param privateKeyHex - A 32-byte key as 64 hex chars, optionally `0x`-prefixed.
     * @param options - Same options as {@link connectWallet}.
     * @returns The public key of the connected wallet (hex).
     */
    async connectWalletFromPrivateKey(
        privateKeyHex: string,
        options?: {
            algorithm?: SigningAlgorithm
            dual_sign?: boolean
        },
    ) {
        const clean = privateKeyHex.startsWith("0x")
            ? privateKeyHex.slice(2)
            : privateKeyHex
        // Require exactly 32 bytes (64 hex chars). Besides being the standard key
        // length, this avoids connectWallet's 128-byte special case (a 128-byte
        // master seed skips the sha3_512 step), so derivation is consistent for
        // every accepted input.
        if (clean.length !== 64 || !/^[0-9a-fA-F]+$/.test(clean)) {
            throw new Error(
                "connectWalletFromPrivateKey: expected a 32-byte key as 64 hex chars (optionally 0x-prefixed).",
            )
        }
        return await this.connectWallet(hexToUint8Array(clean) as string | Uint8Array, options)
    }

    /**
     * Returns the public key of the connected wallet.
     *
     * @returns The public key of the wallet
     */
    getAddress() {
        required(this.walletConnected, "Wallet not connected")
        return uint8ArrayToHex(this.keypair.publicKey)
    }

    /**
     * Returns the ed25519 address of the connected wallet.
     *
     */
    async getEd25519Address() {
        const { publicKey } = await this.crypto.getIdentity("ed25519")
        return uint8ArrayToHex(publicKey as Uint8Array)
    }

    // !SECTION Connection and listeners

    /**
     * Generates a random MUID using a CSPRNG. Math.random is unsafe in any
     * security-sensitive path (a predictable PRNG lets an attacker
     * pre-compute MUIDs). 26 bytes → 52 hex chars, same length range as the
     * legacy MUID format.
     */
    generateMuid() {
        const buf = new Uint8Array(26)
        crypto.getRandomValues(buf)
        return Array.from(buf, b => b.toString(16).padStart(2, "0")).join("")
    }

    /**
     * Create a signed DEMOS transaction to send native tokens to a given address.
     *
     * P4 dual-input:
     *  - `bigint` (preferred, post-v3): amount in OS (smallest unit;
     *    1 DEM = 10^9 OS). Use `denomination.demToOs(...)` to convert
     *    a human-readable DEM input.
     *  - `number` (deprecated, v2 callers): amount in DEM. Auto-converted
     *    to OS internally via `OS_PER_DEM`. Still accepted; prefer the
     *    `bigint` (OS) form in new code.
     *
     * Sub-DEM precision is rejected with `SubDemPrecisionError` when
     * the connected node is pre-fork — its legacy DEM-`number` wire
     * cannot carry < 1 DEM and silent truncation is unacceptable. The
     * caller can either round to a whole DEM or upgrade the target
     * node.
     *
     * @example
     * ```ts
     * import { denomination } from "@kynesyslabs/demosdk"
     * await demos.pay("0x...", denomination.demToOs(100))   // 100 DEM
     * await demos.pay("0x...", 100_000_000_000n)             // raw OS
     * await demos.pay("0x...", 100)                          // legacy DEM number (deprecated)
     * ```
     *
     * ⚠️ This only **signs** the transaction — it does NOT broadcast it, so
     * on its own it moves no funds. Use {@link payAndWait} (or
     * {@link transferAndWait}) to sign, broadcast, and wait for inclusion.
     *
     * @param to - The receiver address (0x-prefixed hex).
     * @param amount - DEM `number` (legacy) or OS `bigint` (preferred).
     * @returns The signed transaction (NOT broadcast).
     */
    async pay(
        to: string,
        amount: number | bigint,
        options?: { nonce?: number },
    ) {
        required(this.keypair, "Wallet not connected")
        const amountOs = typeof amount === "bigint" ? amount : demToOs(amount)
        await this._assertAmountAcceptableOnTargetNode(amountOs)
        return DemosTransactions.pay(to, amountOs, this, options)
    }

    /**
     * Create a signed DEMOS transaction to send native tokens to a given address.
     *
     * Alias of {@link pay}. Same dual-input semantics — `bigint` is the
     * preferred OS shape; `number` is the deprecated legacy DEM shape.
     *
     * @example
     * ```ts
     * import { denomination } from "@kynesyslabs/demosdk"
     * await demos.transfer("0x...", denomination.demToOs("1.5"))  // 1.5 DEM
     * await demos.transfer("0x...", 1_500_000_000n)                // raw OS
     * ```
     *
     * ⚠️ Like {@link pay}, this only **signs** — it does NOT broadcast. Use
     * {@link transferAndWait} to sign, broadcast, and wait for inclusion.
     *
     * @param to - The receiver address (0x-prefixed hex).
     * @param amount - DEM `number` (legacy) or OS `bigint` (preferred).
     * @returns The signed transaction (NOT broadcast).
     */
    async transfer(
        to: string,
        amount: number | bigint,
        options?: { nonce?: number },
    ) {
        return this.pay(to, amount, options)
    }

    /**
     * Sign, broadcast, and wait for a native transfer to land on chain.
     *
     * The broadcasting counterpart to {@link pay}: it runs the full path
     * (sign → confirm → broadcastAndWait), so the funds actually move. Prefer
     * this over `pay`/`transfer` unless you deliberately want to handle
     * broadcasting yourself. Throws `BroadcastTimeoutError` if the transaction
     * doesn't reach a terminal state before the timeout.
     *
     * @example
     * ```ts
     * import { denomination } from "@kynesyslabs/demosdk"
     * await demos.payAndWait("0x...", denomination.demToOs(100))  // sent & confirmed
     * ```
     *
     * @param to - The receiver address (0x-prefixed hex).
     * @param amount - DEM `number` (legacy) or OS `bigint` (preferred).
     * @param options.nonce - Optional explicit nonce.
     * @param options.timeoutMs - Max time to wait for on-chain inclusion (the
     *   broadcast-and-poll phase). Defaults to 60_000. The preceding confirm
     *   RPC is a single call and is not bounded by this.
     * @param options.pollIntervalMs - Delay between inclusion polls. Defaults to 500.
     * @param options.failFastOnBroadcastError - Reject immediately if the broadcast
     *   RPC errors, instead of polling for a terminal status.
     * @returns `{ hash, broadcast, status }` — the transaction hash, the
     *   broadcast RPC response and the terminal on-chain status
     *   (`included` | `failed`, with optional `blockNumber`).
     */
    async payAndWait(
        to: string,
        amount: number | bigint,
        options?: {
            nonce?: number
            timeoutMs?: number
            pollIntervalMs?: number
            failFastOnBroadcastError?: boolean
        },
    ) {
        const signed = await this.pay(to, amount, { nonce: options?.nonce })
        const validityData = await this.confirm(signed)
        return await this.broadcastAndWait(validityData, {
            timeoutMs: options?.timeoutMs,
            pollIntervalMs: options?.pollIntervalMs,
            failFastOnBroadcastError: options?.failFastOnBroadcastError,
        })
    }

    /**
     * Alias of {@link payAndWait}: sign, broadcast, and wait for a native
     * transfer. The broadcasting counterpart to {@link transfer} (which only
     * signs).
     *
     * @example
     * ```ts
     * import { denomination } from "@kynesyslabs/demosdk"
     * await demos.transferAndWait("0x...", denomination.demToOs(100))  // sent & confirmed
     * ```
     *
     * @param to - The receiver address (0x-prefixed hex).
     * @param amount - DEM `number` (legacy) or OS `bigint` (preferred).
     * @param options.nonce - Optional explicit nonce.
     * @param options.timeoutMs - Max time to wait for on-chain inclusion (the
     *   broadcast-and-poll phase). Defaults to 60_000. The preceding confirm
     *   RPC is a single call and is not bounded by this.
     * @param options.pollIntervalMs - Delay between inclusion polls. Defaults to 500.
     * @param options.failFastOnBroadcastError - Reject immediately if the broadcast
     *   RPC errors, instead of polling for a terminal status.
     * @returns `{ hash, broadcast, status }` — the transaction hash, the
     *   broadcast RPC response and the terminal on-chain status
     *   (`included` | `failed`, with optional `blockNumber`).
     */
    async transferAndWait(
        to: string,
        amount: number | bigint,
        options?: {
            nonce?: number
            timeoutMs?: number
            pollIntervalMs?: number
            failFastOnBroadcastError?: boolean
        },
    ) {
        return this.payAndWait(to, amount, options)
    }

    /**
     * Create a signed DEMOS transaction to store binary data on the blockchain.
     * Data is stored in the sender's account.
     *
     * @param bytes - The binary data to store
     *
     * @returns The signed storage transaction.
     */
    store(bytes: Uint8Array, options?: { nonce?: number }) {
        required(this.keypair, "Wallet not connected")
        return DemosTransactions.store(bytes, this, options)
    }

    storagePrograms = {
        /**
         * Creates and signs a storage program transaction given a payload.
         *
         * @param payload - The payload to sign
         * @returns The signed transaction
         *
         */
        sign: async (
            payload: StorageProgramPayload,
            options?: { nonce?: number },
        ): Promise<Transaction> => {
            required(this.keypair, "Wallet not connected")
            required(
                payload.storageAddress,
                "Storage address Not found in payload",
            )

            // Sender's nonce must be set on the tx like every other
            // builder (DemosTransactions.pay/store, contracts, escrow…);
            // GCRGeneration only adds the GCR-state nonce edit, it does
            // not backfill tx.content.nonce. Without this, storageProgram
            // txs ship with the skeleton default nonce 0 and get rejected
            // by the node's sequential-nonce / expectedPrior enforcement
            // after the first one.
            const { publicKey } = await this.crypto.getIdentity("ed25519")
            const publicKeyHex = uint8ArrayToHex(publicKey as Uint8Array)
            const nonce = await resolveNonce(
                options?.nonce,
                () => this.getAddressNonce(publicKeyHex),
                this._nonceReserver(publicKeyHex),
            )

            const tx = DemosTransactions.empty()
            tx.content.to = payload.storageAddress
            tx.content.type = "storageProgram"
            tx.content.nonce = nonce
            tx.content.data = ["storageProgram", payload]
            return await this.sign(tx)
        },
        /**
         * Reads a storage program by address.
         *
         * @param address - The address of the storage program to read
         * @returns The response from the node
         *
         */
        read: async (address: string): Promise<StorageProgramResponse> => {
            const headers: Record<string, string> = {
                "Content-Type": "application/json",
            }

            if (this.walletConnected) {
                // Timestamp-bound auth (audit C3b): sign sha256(identity:ts)
                // instead of the bare address, so the header isn't a static
                // replayable token. Mirrors rpcCall.
                const identityStr = `ed25519:${this.getAddress()}`
                const timestamp = Date.now().toString()
                const authMessage = Hashing.sha256(
                    `${identityStr}:${timestamp}`,
                )
                // raw: the node verifies this header against the unprefixed
                // sha256 (`verifySignature.ts`). Explicit so it stays that way
                // if the default ever moves to the prefixed preimage.
                const { data } = await this.signMessage(authMessage, {
                    algorithm: "ed25519",
                    raw: true,
                })
                headers["identity"] = identityStr
                headers["signature"] = data
                headers["timestamp"] = timestamp
            }

            // The address is one path segment. Left raw, `../` walks out
            // of `/storage-program/` and the auth headers follow it.
            const response = await this._boundedGet(
                this.rpc_url +
                    "/storage-program/" +
                    encodeURIComponent(address),
                Demos._RPC_MAX_RESPONSE_BYTES,
                headers,
            )
            if (response.status !== 200) {
                throw new Error(
                    `storage program read failed (HTTP ${response.status})`,
                )
            }

            return response.data as StorageProgramResponse
        },
    }

    /**
     * Confirms a transaction.
     *
     * @param transaction - The transaction to confirm
     * @returns The validity data of the transaction containing the gas information.
     */
    confirm(transaction: Transaction) {
        return DemosTransactions.confirm(transaction, this)
    }

    /**
     * Broadcasts a transaction for execution.
     *
     * @param validationData - The validity data of the transaction
     * @returns The response from the node
     */
    broadcast(validationData: RPCResponseWithValidityData) {
        return DemosTransactions.broadcast(validationData, this)
    }

    /**
     * Broadcast a confirmed transaction and wait until it lands on chain
     * (or fails) by polling the node's `getTransactionStatus` RPC.
     *
     * Throws `BroadcastTimeoutError` if no terminal state is observed
     * before the timeout elapses. Use plain `broadcast()` if you want to
     * handle async confirmation yourself.
     *
     * @param validationData - The validity data of the transaction
     * @param opts.timeoutMs - Total time to wait. Defaults to 60_000.
     * @param opts.pollIntervalMs - Delay between polls. Defaults to 500.
     * @param opts.failFastOnBroadcastError - Reject immediately if the broadcast
     *   RPC errors, instead of polling for a terminal status.
     * @param opts.waitForResultCommitment - Also wait, within the same timeout,
     *   until the node reports the block committing the result
     *   (`status.resultCommittedInBlock`). Defaults to false.
     * @returns `{ hash, broadcast, status }` — the transaction hash, the
     *   broadcast RPC response and the terminal on-chain status.
     */
    broadcastAndWait(
        validationData: RPCResponseWithValidityData,
        opts?: {
            timeoutMs?: number
            pollIntervalMs?: number
            failFastOnBroadcastError?: boolean
            waitForResultCommitment?: boolean
        },
    ) {
        return DemosTransactions.broadcastAndWait(validationData, this, opts)
    }

    /**
     * Signs a transaction.
     *
     * @param raw_tx - The transaction to sign
     * @param options - The dual-signing options
     * @param options.l2ps - Sign the inner transaction of an L2PS transfer
     *   for subnet `uid` on chain `chainId` only. The signature (and the
     *   ed25519 one when dual-signing) then covers
     *   `demos-l2ps:v1:<chainId>:<uid>:<hash>` and is valid for that subnet
     *   only. `uid` must be non-empty, at most 128 characters and without
     *   `:`; otherwise nothing is signed. Only nodes that accept the L2PS
     *   signature domain take such an inner transaction.
     * @returns The signed transaction
     */
    async sign(
        raw_tx: Transaction,
        options?: { nonce?: number; l2ps?: { uid: string; chainId: number } },
    ) {
        required(this.keypair, "Wallet not connected")
        const l2ps = options?.l2ps
        if (l2ps !== undefined) {
            // The preimage checks the uid again; checked here too so that
            // nothing is changed on the transaction before a refusal.
            assertL2psUid(l2ps?.uid)
            if (!(Number.isSafeInteger(l2ps.chainId) && l2ps.chainId >= 0)) {
                throw new Error("sign: options.l2ps needs a chain id")
            }
            if (this._expectedChainId !== undefined && l2ps.chainId !== this._expectedChainId) {
                throw new Error(
                    `sign: options.l2ps.chainId ${l2ps.chainId} does not match expectedChainId ${this._expectedChainId} pinned at connect. Nothing was signed.`,
                )
            }
            // A transaction that names its subnet is signed for that subnet
            // only: a signature for another one would be valid where the
            // transaction says it is not meant to go.
            const named = (raw_tx.content?.data as unknown as [unknown, { l2ps_uid?: unknown }?] | undefined)?.[1]
                ?.l2ps_uid
            if (named !== undefined && named !== l2ps.uid) {
                throw new Error(
                    `sign: the transaction names subnet ${String(named)}, not options.l2ps.uid ${l2ps.uid}. Nothing was signed.`,
                )
            }
        }
        if (options?.nonce !== undefined) {
            raw_tx.content.nonce = assertValidNonce(options.nonce)
        }
        if (!raw_tx.content.timestamp || raw_tx.content.timestamp === 0) {
            raw_tx.content.timestamp = Date.now()
        }

        // INFO: Use the connected algorithm's public key as the sender
        raw_tx.content.from = uint8ArrayToHex(
            this.keypair.publicKey as Uint8Array,
        )

        // INFO: If no ed25519 address is provided, use the connected master seed's ed25519 address
        if (!raw_tx.content.from_ed25519_address) {
            const { publicKey } = await this.crypto.getIdentity("ed25519")
            raw_tx.content.from_ed25519_address = uint8ArrayToHex(
                publicKey as Uint8Array,
            )
        }

        // INFO: Client-side enforcement of reflexive transactions
        const reflexive: TransactionContent["type"][] = [
            "identity",
            "crosschainOperation",
            "web2Request",
            "nativeBridge",
        ]

        if (reflexive.includes(raw_tx.content.type)) {
            if (raw_tx.content.from_ed25519_address !== raw_tx.content.to) {
                throw new Error(
                    "Transaction of type: " +
                        raw_tx.content.type +
                        " must have the same from and to addresses",
                )
            }
        }

        // INFO: Validate and normalize 'to' address
        // Storage program transactions (type: "storageProgram") use format: stor-{40 hex chars}
        // Regular addresses use format: 0x{64 hex chars}
        const isStorageTransaction = raw_tx.content.type === "storageProgram"
        const isStorageAddress = /^stor-[0-9a-f]{40}$/i.test(raw_tx.content.to)

        if (isStorageTransaction) {
            // Storage transactions must use stor- address format
            if (!isStorageAddress) {
                throw new Error(
                    `Invalid storage address format: ${raw_tx.content.to}. Expected: stor-{40 hex chars}`,
                )
            }
        } else {
            // Non-storage transactions must use 0x address format
            if (isStorageAddress) {
                throw new Error(
                    `Storage address format not allowed for transaction type: ${raw_tx.content.type}`,
                )
            }
            // Add 0x prefix to regular addresses if not present
            if (!raw_tx.content.to.startsWith("0x")) {
                raw_tx.content.to = "0x" + raw_tx.content.to
            }

            const isHex = /^0x[0-9a-f]{64}$/i.test(raw_tx.content.to)
            if (!isHex) {
                throw new Error(`Invalid To address: ${raw_tx.content.to}`)
            }
        }

        if (!raw_tx.content.from_ed25519_address.startsWith("0x")) {
            raw_tx.content.from_ed25519_address =
                "0x" + raw_tx.content.from_ed25519_address
        }

        if (!raw_tx.content.from.startsWith("0x")) {
            raw_tx.content.from = "0x" + raw_tx.content.from
        }

        // Only seat txs depend on nftValidatorGating, so no other type waits
        // on the fork lookup.
        const nftValidatorGating =
            VALIDATOR_SEAT_TX_TYPES.has(raw_tx.content.type) &&
            (await this._isNftValidatorGatingActiveCached())
        raw_tx.content.gcr_edits = await GCRGeneration.generate(raw_tx, false, {
            nftValidatorGating,
        })

        // Node is source of truth for governance-driven fees; edits-derived
        // calc kicks in only if RPC is unreachable or endpoint is missing.
        let appliedFromNode = false
        try {
            const params = await this._getNetworkParametersCached()
            if (params && typeof params.networkFee === "number") {
                raw_tx.content.transaction_fee = {
                    network_fee: params.networkFee,
                    rpc_fee:
                        typeof params.rpcFee === "number" ? params.rpcFee : 0,
                    additional_fee: 0,
                    rpc_address: null,
                }
                appliedFromNode = true
            }
        } catch {
            /* fall through */
        }
        // Under gasFeeSeparation the node refuses every fee but its own, and
        // the edits-derived one (the 1 DEM gas) is not it.
        if (!appliedFromNode && (await this._isGasFeeSeparationActiveCached())) {
            throw new NetworkFeeUnavailableError(this.rpc_url ?? null)
        }
        if (!appliedFromNode) {
            try {
                raw_tx = this._calculateAndApplyGasFee(raw_tx)
            } catch (e) {
                console.warn("[demos] fee derivation skipped:", e)
            }
        }

        // Read for every signature and never kept from the caller: the node
        // counts the transaction's lifetime from this signed height.
        raw_tx.content.reference_block = await this._signingReferenceBlock()

        // P4 commit 3: route hashing through the dual-format serializerGate
        // with the cached fork status. The first `sign()` call after
        // `connect()` triggers `getNetworkInfo`; subsequent signs reuse
        // the cached result. A node that never answered throws
        // NetworkInfoUnavailableError here, before anything is signed.
        const isPostFork = await this._isPostForkCached()
        const serialized = serializeTransactionContent(
            raw_tx.content,
            isPostFork,
        )
        raw_tx.hash = Hashing.sha256(serialized)
        // Normalise content to the wire shape the hash committed to.
        // Without this, internal `bigint` carriers in `tx.content.amount`,
        // `tx.content.transaction_fee.*`, and `gcr_edits[].amount` would
        // leak into downstream `JSON.stringify` (axios body serialisation
        // in confirm/broadcast), throwing TypeError on bigint or sending
        // a different byte-shape than the one we just signed (which the
        // node rejects as InvalidSignature). `JSON.parse(serialized)`
        // round-trips through the canonical post-fork-or-pre-fork shape
        // and matches the bytes hashed.
        raw_tx.content = JSON.parse(serialized) as TransactionContent
        // The signed bytes are domain-separated once the node has activated
        // `signatureDomain`: a signature then says it is a Demos transaction
        // on one named chain, instead of being indistinguishable from a
        // signature over any other 64-hex string. An L2PS inner transaction
        // signed for its subnet only has its own domain.
        if (l2ps && this._expectedChainId !== undefined) {
            // The connection's pin holds for the L2PS form too: a node on
            // another chain is refused here as it is for an L1 signature.
            await this._chainIdCached()
        }
        const signedBytes = l2ps
            ? l2psTxSignaturePreimage(raw_tx.hash, l2ps.chainId, l2ps.uid)
            : txSignaturePreimage(
                  raw_tx.hash,
                  await this._chainIdCached(),
                  await this._isSignatureDomainActiveCached(),
              )
        const signature = await this.crypto.sign(this.algorithm, signedBytes)

        // INFO: We only dual-sign when signing with PQC keypairs
        let dual_sign = this.dual_sign && this.algorithm !== "ed25519"

        if (dual_sign) {
            const ed25519_signature = await this.crypto.sign(
                "ed25519",
                signedBytes,
            )
            raw_tx.ed25519_signature = uint8ArrayToHex(
                ed25519_signature.signature,
            )
        }

        raw_tx.signature = {
            type: this.algorithm,
            data: uint8ArrayToHex(signature.signature),
        }

        return raw_tx
    }

    /**
     * Signs a message.
     *
     * By default the signature covers the bare message bytes, which is what
     * the node and every deployed verifier check. With `personal: true` it
     * covers the domain-separated preimage
     * `\x19Demos Signed Message:\n<byte length><message>` instead.
     *
     * A bare signature over exactly what a transaction signature covers (a
     * 64-hex hash, or its `demos-tx:v1:<chainId>:` form) would be a valid
     * signature for that transaction, so a site could pass a transaction off
     * as a "login challenge". The same holds for the other protocol messages
     * the account key signs, such as an L2PS settlement authorization.
     * Unprefixed signing refuses such a message unless the caller asks for
     * `raw: true` explicitly. Bytes that are not exact UTF-8 cannot be signed
     * at all with ed25519 or falcon; sign binary data as hex or base64. Prefer
     * `personal: true` for any message a third party chooses: the prefixed
     * preimage cannot collide with a transaction at all. The default stays
     * unprefixed until verifiers accept the prefix, since switching it would
     * break every existing signature check.
     *
     * @param message - The message to sign
     * @param options - The options for the message signing
     * @param options.algorithm - The algorithm to use for the message signing. Defaults to the connected wallet's algorithm.
     * @param options.personal - Sign the domain-separated preimage.
     * @param options.raw - Sign the bare bytes even when they are a
     *   transaction's signing preimage. Overrides `personal`. Never route a
     *   caller-supplied message through it.
     * @returns The signature of the message
     * @throws When signing unprefixed bytes that a transaction or protocol
     *   message signature covers, without `raw: true`; and for ed25519 or
     *   falcon, bytes that are not exact UTF-8.
     */
    async signMessage(
        message: string | Buffer,
        options?: {
            algorithm?: SigningAlgorithm
            personal?: boolean
            raw?: boolean
        },
    ): Promise<{ type: SigningAlgorithm; data: string }> {
        const algorithm = options?.algorithm || this.algorithm

        const keypair = await this.crypto.getIdentity(algorithm)

        if (!keypair) {
            await this.crypto.generateIdentity(algorithm)
        }

        let messageBuffer: Uint8Array = null
        if (typeof message === "string") {
            messageBuffer = new TextEncoder().encode(message)
        } else {
            messageBuffer = message
        }

        const personal = Demos._isPersonal(options)
        if (
            !personal &&
            options?.raw !== true &&
            isProtocolSigningPreimage(messageBuffer)
        ) {
            throw new Error(
                "Refusing to sign a message that is a transaction's signing preimage or another protocol message: " +
                    "the signature would authorize what that message says. " +
                    "Use { personal: true }, or { raw: true } for a protocol message you built.",
            )
        }

        const signature = await this.crypto.sign(
            algorithm,
            personal ? personalMessagePreimage(messageBuffer) : messageBuffer,
        )

        return { type: algorithm, data: uint8ArrayToHex(signature.signature) }
    }

    /**
     * Verifies a message.
     *
     * @param message - The message to verify
     * @param signature - The signature of the message
     * @param publicKey - The public key of the message
     * @param options - The options for the message verification
     * @param options.algorithm - The algorithm to use for the message verification. Defaults to the connected wallet's algorithm or ed25519 if no wallet is connected.
     * @param options.personal - Verify against the domain-separated preimage,
     *   for signatures produced by `signMessage(..., { personal: true })`.
     *   Verifiers that accept a caller-chosen challenge should require it.
     * @param options.raw - Verify against the bare bytes. It is the default
     *   and overrides `personal`.
     *
     * @returns Whether the message is verified
     */
    async verifyMessage(
        message: string | Buffer,
        signature: string,
        publicKey: string,
        options?: {
            algorithm?: SigningAlgorithm
            personal?: boolean
            raw?: boolean
        },
    ): Promise<boolean> {
        const algorithm = options?.algorithm || this.algorithm

        let messageBuffer: Uint8Array = null
        if (typeof message === "string") {
            messageBuffer = new TextEncoder().encode(message)
        } else {
            messageBuffer = message
        }

        const verified = await this.crypto.verify({
            algorithm: algorithm,
            signature: hexToUint8Array(signature),
            publicKey: hexToUint8Array(publicKey),
            message: Demos._isPersonal(options)
                ? personalMessagePreimage(messageBuffer)
                : messageBuffer,
        })

        return verified
    }

    private static _isPersonal(options?: {
        personal?: boolean
        raw?: boolean
    }): boolean {
        return options?.personal === true && options?.raw !== true
    }

    /**
     * @private
     * Calculates and applies the gas fee for a transaction (SDK-level fallback).
     *
     * NOTE: We infer the fee by analyzing the generated GCR (Gas Consumption
     * Record) edits:
     * - Sum all "balance" edits with operation "remove" for the sender.
     * - Subtract the declared transaction `amount`.
     * The remainder is treated as the network fee. If a fee already exists on
     * the tx, we only raise `network_fee` if the newly inferred fee is higher
     * (prevents double-charging on re-sign). This is an interim approach; the
     * preferred design is for the node to return fees explicitly.
     *
     * P4: arithmetic uses `bigint` internally so OS-magnitude amounts
     * (~10^19 OS for whole-network supply) don't overflow JS `number`'s
     * 2^53 safe-integer ceiling. The function tolerates legacy `number`
     * (DEM) and post-fork `string` (OS) inputs in any field, normalises
     * to OS-bigint via `_coerceWireAmountToOs`, then writes the
     * derived fee back in DEM-`number` (legacy wire) — the
     * serializerGate (P4 commit 2) re-encodes to OS at hash time when
     * the connected node is post-fork.
     *
     * @param raw_tx - The transaction for which to calculate the fee.
     * @returns The updated transaction with the fee applied.
     */
    private _calculateAndApplyGasFee(raw_tx: Transaction): Transaction {
        const edits = raw_tx.content.gcr_edits
        if (!Array.isArray(edits)) {
            // Fail silently: don’t block signing if GCR edits aren’t available
            return raw_tx
        }

        // INFO: The gas fee is calculated by summing up all "remove" balance edits for the sender's account
        // and then subtracting the actual transaction amount. This gives the value of the fee.
        const sender = (raw_tx.content.from_ed25519_address ?? "").toLowerCase()
        let totalRemovedOs = 0n
        for (const edit of edits as any[]) {
            try {
                if (
                    edit.type === "balance" &&
                    edit.operation === "remove" &&
                    typeof edit.account === "string" &&
                    edit.account.toLowerCase() === sender
                ) {
                    totalRemovedOs += Demos._coerceWireAmountToOs(edit.amount)
                }
            } catch {
                // skip malformed entries
            }
        }

        let txAmtOs = 0n
        try {
            txAmtOs = Demos._coerceWireAmountToOs(raw_tx.content.amount ?? 0)
        } catch {
            txAmtOs = 0n
        }

        const calculatedFeeOs =
            totalRemovedOs > txAmtOs ? totalRemovedOs - txAmtOs : 0n

        // INFO: This logic handles both initial fee creation and accumulation for re-signed transactions.
        // To avoid fee accumulation, a new transaction object should be created for each signing.
        const existing = raw_tx.content.transaction_fee ?? {
            network_fee: 0,
            rpc_fee: 0,
            additional_fee: 0,
            rpc_address: null,
        }
        const totalExistingOs =
            Demos._coerceWireAmountToOs(existing.network_fee ?? 0) +
            Demos._coerceWireAmountToOs(existing.rpc_fee ?? 0) +
            Demos._coerceWireAmountToOs(existing.additional_fee ?? 0)

        // Only set the fee if no fees are already applied. We emit the
        // legacy DEM-number wire shape; the serializerGate normalises to
        // OS-string post-fork. Convert OS bigint back to DEM number,
        // assuming the inferred fee is a whole multiple of OS_PER_DEM
        // (true for current 1-DEM gas + 1-DEM-per-KB storage formulas).
        if (totalExistingOs === 0n) {
            const feeDem = Number(calculatedFeeOs / OS_PER_DEM)
            raw_tx.content.transaction_fee = {
                network_fee: feeDem,
                rpc_fee: 0,
                additional_fee: 0,
                rpc_address: null,
            }
        }
        return raw_tx
    }

    /**
     * Coerce a wire-format amount/fee value (legacy DEM `number`,
     * post-fork OS decimal `string`, or in-flight `bigint`) to an OS
     * `bigint`. Used by `_calculateAndApplyGasFee` and other internal
     * arithmetic paths to stay in OS-bigint regardless of which wire
     * shape the caller produced. Mirrors the node's `toOsBigint` helper
     * in `forks/serializerGate.ts`.
     *
     * @internal
     */
    static _coerceWireAmountToOs(value: number | string | bigint): bigint {
        if (typeof value === "bigint") {
            return value
        }
        if (typeof value === "string") {
            // Already on the wire as OS decimal string.
            return parseOsString(value)
        }
        if (typeof value === "number") {
            if (!Number.isFinite(value)) return 0n
            // Pre-fork DEM number → OS bigint.
            return demToOs(value)
        }
        return 0n
    }

    // L2PS calls are defined here

    /**
     * Single transport wrapper for axios.post against the Demos RPC node.
     *
     * Retries:
     *   - connection-level errors: ECONNRESET, ECONNREFUSED, ETIMEDOUT, ENOTFOUND
     *   - HTTP 502, 503, 504
     * Never retries on 4xx (those are client errors, including the node-side
     * 404 "Unknown message" introduced by Phase 1 item 1).
     *
     * Backoff is exponential (baseSleepMs * 2^attempt), capped at 8s. A
     * Retry-After response header (numeric seconds, or HTTP-date) overrides
     * the computed backoff for that attempt.
     *
     * Each attempt has a wall-clock deadline (`timeoutMs`, default
     * {@link _RPC_TIMEOUT_MS}) and a reply size cap (`maxResponseBytes`,
     * default {@link _RPC_MAX_RESPONSE_BYTES}). A missed deadline fails with
     * code ECONNABORTED and is not retried: the node may already have the
     * request, so the outcome is unknown. An oversize reply fails with code
     * ERR_BAD_RESPONSE, no `response` and a message starting
     * `maxContentLength size of`; HTTP 5xx replies share the code but carry a
     * `response`.
     *
     * On terminal failure, throws a TransportError carrying the underlying
     * cause and the total number of attempts. Callers that need the legacy
     * "never throws, returns {result: 500, response: error}" behavior should
     * wrap this in their own try/catch (see `call` below).
     */
    private async _doPost<T = RPCResponse>(
        url: string,
        request: any,
        headers: Record<string, string | undefined>,
        opts: {
            retries?: number
            baseSleepMs?: number
            timeoutMs?: number
            maxResponseBytes?: number
            /**
             * Send a string body as these exact bytes. A body-bound
             * signature covers them, and axios would otherwise reparse
             * and trim a JSON string.
             */
            rawBody?: boolean
            /** Stops the attempt in flight (ERR_CANCELED) and any retry. */
            signal?: AbortSignal
        } = {},
    ): Promise<{ data: T }> {
        const broadcast = isTransactionBroadcast(request)
        const maxRetries = broadcast ? 0 : opts.retries ?? 4
        const baseSleepMs = opts.baseSleepMs ?? 250
        // An override that is not a usable limit (0, negative, NaN, or past
        // the largest timer delay, which Node clamps to 1 ms) would fail every
        // call, so it falls back to the default.
        const t = opts.timeoutMs
        const timeoutMs =
            Number.isFinite(t) && t > 0 && t <= 2 ** 31 - 1
                ? t
                : Demos._RPC_TIMEOUT_MS
        const b = opts.maxResponseBytes
        const maxResponseBytes =
            Number.isFinite(b) && b > 0 ? b : Demos._RPC_MAX_RESPONSE_BYTES
        const RETRYABLE_CODES = new Set([
            "ECONNRESET",
            "ECONNREFUSED",
            "ETIMEDOUT",
            "ENOTFOUND",
        ])
        const RETRYABLE_STATUSES = new Set([502, 503, 504])
        const MAX_BACKOFF_MS = 8000

        let lastError: unknown = null
        let attempt = 0

        // attempt 0 is the initial try; we then retry up to maxRetries times.
        for (; attempt <= maxRetries; attempt++) {
            // The deadline is ours rather than axios' `timeout`: on Node that
            // is a socket idle timer a node can hold open by trickling bytes,
            // and the fetch adapter reports it as ETIMEDOUT, which the loop
            // below retries as if the request never reached the node.
            const controller = new AbortController()
            let stopped: { message: string; code: string } | null = null
            const stop = (message: string, code: string) => {
                stopped = stopped ?? { message, code }
                controller.abort()
            }
            const timer = setTimeout(
                () =>
                    stop(
                        `timeout of ${timeoutMs}ms exceeded`,
                        AxiosError.ECONNABORTED,
                    ),
                timeoutMs,
            )
            const onAbort = () => stop("canceled", AxiosError.ERR_CANCELED)
            opts.signal?.addEventListener("abort", onAbort)
            if (opts.signal?.aborted) onAbort()
            try {
                const response = await axios
                    .post<T>(url, request, {
                        headers,
                        signal: controller.signal,
                        ...(broadcast && {
                            maxRedirects: 0,
                            fetchOptions: { redirect: "error" as const },
                            // XHR follows 307/308 with another POST and cannot
                            // disable redirects. Use fetch for browser submissions.
                            ...(typeof XMLHttpRequest !== "undefined" && {
                                adapter: "fetch",
                            }),
                        }),
                        ...(opts.rawBody
                            ? { transformRequest: [(data: unknown) => data] }
                            : {}),
                        // Enforced by the Node http and fetch adapters. The
                        // browser XHR adapter ignores it, so the progress
                        // check below covers that one.
                        maxContentLength: maxResponseBytes,
                        onDownloadProgress: ({ loaded }) => {
                            if (
                                maxResponseBytes > 0 &&
                                loaded > maxResponseBytes
                            ) {
                                stop(
                                    `maxContentLength size of ${maxResponseBytes} exceeded`,
                                    AxiosError.ERR_BAD_RESPONSE,
                                )
                            }
                        },
                    })
                    .finally(() => clearTimeout(timer))
                if (broadcast) {
                    const reply = response.data as Partial<RPCResponse>
                    if (
                        !Number.isInteger(reply?.result) ||
                        !Object.prototype.hasOwnProperty.call(reply, "response")
                    ) {
                        throw new Error("Invalid broadcast acknowledgement")
                    }
                }
                return { data: response.data }
            } catch (caught: any) {
                const error = stopped
                    ? new AxiosError(
                          stopped.message,
                          stopped.code,
                          caught?.config,
                          caught?.request,
                      )
                    : caught
                lastError = error

                const code: string | undefined = error?.code
                const status: number | undefined = error?.response?.status

                const isConnError =
                    typeof code === "string" && RETRYABLE_CODES.has(code)
                const isRetryableStatus =
                    typeof status === "number" && RETRYABLE_STATUSES.has(status)

                const shouldRetry =
                    (isConnError || isRetryableStatus) && attempt < maxRetries

                if (!shouldRetry) {
                    break
                }

                // Honor Retry-After if present. Conservative parsing: numeric
                // seconds first, then HTTP-date via Date.parse, else fallback
                // to exponential backoff. All branches are clamped to
                // MAX_BACKOFF_MS so a misbehaving node can't stall a single
                // request indefinitely.
                let waitMs = Math.min(
                    baseSleepMs * Math.pow(2, attempt),
                    MAX_BACKOFF_MS,
                )
                const retryAfter: string | undefined =
                    error?.response?.headers?.["retry-after"]
                if (typeof retryAfter === "string" && retryAfter.length > 0) {
                    if (/^\d+$/.test(retryAfter.trim())) {
                        waitMs = Math.min(
                            parseInt(retryAfter, 10) * 1000,
                            MAX_BACKOFF_MS,
                        )
                    } else {
                        const parsed = Date.parse(retryAfter)
                        if (!Number.isNaN(parsed)) {
                            waitMs = Math.min(
                                Math.max(0, parsed - Date.now()),
                                MAX_BACKOFF_MS,
                            )
                        }
                    }
                }

                await sleep(waitMs, opts.signal)
            } finally {
                opts.signal?.removeEventListener("abort", onAbort)
            }
        }

        // attempt is incremented past the last successful iteration on natural
        // loop exit, and equals the break-point on early exit. Clamp to the
        // budget so the reported count never exceeds maxRetries+1.
        const attempts = Math.min(attempt + 1, maxRetries + 1)
        const reason =
            (lastError as any)?.code ??
            (lastError as any)?.response?.status ??
            (lastError as any)?.message ??
            "unknown"
        if (broadcast) {
            const cause = lastError as AxiosError
            const status = cause?.response?.status
            const definitelyUnsent = [
                "ECONNREFUSED",
                "ENOTFOUND",
                "EAI_AGAIN",
            ].includes(cause?.code)
            const refused = status >= 400 && status < 500 && status !== 408
            if (!definitelyUnsent && !refused) {
                const payload = request.params[0].data
                // Match the node's broadcastTx selection of wrapped or direct validity data.
                const validity = payload?.response?.rpc_public_key
                    ? payload.response
                    : payload
                const hash = validity?.data?.transaction?.hash
                throw new BroadcastOutcomeUnknownError(hash, lastError)
            }
        }
        throw new TransportError(
            `Demos RPC POST to ${url} failed after ${attempts} attempt(s): ${reason}`,
            { cause: lastError, attempts },
        )
    }

    async rpcCall(
        request: RPCRequest,
        isAuthenticated: boolean = false,
        retries = 0,
        sleepTime = 250,
        allowedErrorCodes: number[] = [],
        options: { signal?: AbortSignal } = {},
    ): Promise<RPCResponse> {
        let publicKey = ""
        let signature = ""
        // Timestamp binds the auth signature to a moment in time so a captured
        // header can't be replayed indefinitely. Previously the signature was
        // over the bare public key — a static, reusable bearer token (audit
        // C3b). The node verifies the signature over `${identity}:${timestamp}`
        // and rejects stale timestamps.
        let timestamp = ""

        if (isAuthenticated) {
            publicKey = uint8ArrayToHex(this.keypair.publicKey)
            const identityStr = this.algorithm + ":" + publicKey
            timestamp = Date.now().toString()
            const authMessage = Hashing.sha256(
                `${identityStr}:${timestamp}`,
            )
            const _signature = await this.crypto.sign(
                this.algorithm,
                new TextEncoder().encode(authMessage),
            )
            signature = uint8ArrayToHex(_signature.signature)
        }

        const headers = {
            "Content-Type": "application/json",
            identity: this.algorithm + ":" + publicKey,
            signature: signature,
            timestamp: timestamp,
        }

        // The legacy `retries`/`sleepTime` knobs are application-level: they
        // retry on non-200 RPC *results*. _doPost's retries are a separate
        // transport-level budget covering connection errors and 5xx. We do
        // NOT forward `retries` into _doPost - forwarding would (a) disable
        // transport retries entirely when callers pass the default of 0, and
        // (b) couple the two layers, multiplying total attempts. _doPost
        // keeps its own internal default; baseSleepMs is shared because both
        // layers want the same backoff base.
        try {
            const response = await this._doPost<RPCResponse>(
                this.rpc_url,
                request,
                headers,
                { baseSleepMs: sleepTime, signal: options.signal },
            )

            if (
                response.data.result == 200 ||
                allowedErrorCodes.includes(response.data.result)
            ) {
                return response.data
            }

            if (retries > 0 && !isTransactionBroadcast(request)) {
                await sleep(sleepTime, options.signal)
                return await this.rpcCall(
                    request,
                    isAuthenticated,
                    retries - 1,
                    sleepTime,
                    allowedErrorCodes,
                    options,
                )
            }

            return response.data
        } catch (error) {
            // Preserve legacy not-throwing behavior on terminal transport
            // failure. Callers that want the typed TransportError can use
            // _doPost directly.
            console.error(error)
            return {
                result: 500,
                response: error,
                require_reply: false,
                extra: null,
            } as RPCResponse
        }
    }

    // INFO NodeCalls use the same structure.
    // `nodeCall` returns the inner reply. Every other method returns the envelope.
    async call(
        method: "nodeCall",
        message?: unknown,
        data?: unknown,
        extra?: unknown,
        sender?: unknown,
        receiver?: unknown,
        options?: { signal?: AbortSignal },
    ): Promise<unknown>
    async call(
        method: string,
        message?: unknown,
        data?: unknown,
        extra?: unknown,
        sender?: unknown,
        receiver?: unknown,
        options?: { signal?: AbortSignal },
    ): Promise<RPCResponse>
    async call(
        method: any,
        message: any,
        data: any = {},
        extra: any = "",
        sender: any = null,
        receiver: any = null,
        options: { signal?: AbortSignal } = {},
    ): Promise<RPCResponse | unknown> {
        // NOTE: Didn't tear apart the transmission object during the http
        // rewrite just in case we need to come back to it.
        const transmission = {
            bundle: {
                content: {
                    type: method,
                    message: message,
                    sender: <Buffer | IBufferized | null>null,
                    receiver: null,
                    timestamp: null,
                    data: data, // REVIEW Does it works this way or should we pass it as a non-dict argument?
                    extra: extra,
                },
                hash: "",
                signature: <IBufferized | null>null,
            },
        }

        const request: RPCRequest = {
            method: method,
            params: [transmission.bundle.content],
        }

        let pubkey_string: string
        let pubkey_signature: string
        let auth_timestamp = ""
        let isAuthenticated: boolean = method !== "nodeCall"

        if (isAuthenticated) {
            if (!this.walletConnected) {
                throw new Error(
                    "Error: Wallet not connected! Please connect a private key using demos.connectWallet(privateKey) or provide one via the privateKey parameter",
                )
            }

            const publicKey = uint8ArrayToHex(this.keypair.publicKey)
            pubkey_string = this.algorithm + ":" + publicKey
            // Timestamp-bound auth (audit C3b): sign sha256(identity:ts), not
            // the bare public key, so the header isn't a static replayable
            // token. Mirrors rpcCall + storage read.
            auth_timestamp = Date.now().toString()
            const authMessage = Hashing.sha256(
                `${pubkey_string}:${auth_timestamp}`,
            )
            const signature = await this.crypto.sign(
                this.algorithm,
                new TextEncoder().encode(authMessage),
            )
            pubkey_signature = uint8ArrayToHex(signature.signature)
        }

        // BACK-COMPAT: existing callers (DemosTransactions.confirm/broadcast,
        // Web2Calls, contract helpers) rely on `call` never throwing - on
        // failure they expect `{result: 500, response: <error>}`. We keep that
        // contract here by catching TransportError (and any unexpected error)
        // from _doPost. Callers that want the typed TransportError can use
        // _doPost directly.
        try {
            const response = await this._doPost<RPCResponse>(
                this.rpc_url,
                request,
                {
                    "Content-Type": "application/json",
                    identity: pubkey_string,
                    signature: pubkey_signature,
                    timestamp: auth_timestamp,
                },
                { signal: options.signal },
            )

            if (method == "nodeCall") {
                return response.data.response
            }

            return response.data
        } catch (error) {
            return {
                result: 500,
                response: error,
                require_reply: false,
                extra: null,
            } as RPCResponse
        }
    }

    // SECTION: NODECALLS

    /**
     * Performs a nodeCall on the connected RPC.
     *
     * @param message - The message to send to the node
     * @param args - The arguments to send to the node
     *
     * @returns The nodeCall response
     */
    async nodeCall<T = unknown>(message: any, args: unknown = {}): Promise<T> {
        return (await this.call("nodeCall", message, args)) as T
    }

    /**
     * A nodeCall signed over its exact body and naming the connected node as
     * its audience. Nodes require this form for calls that hand the signer
     * something only they may hold, such as `requestTLSNproxy`: with the
     * plain `nodeCall` form, captured headers could carry any body.
     *
     * It is signed with the account's ed25519 key, the key its address and
     * transactions are under, and sent once: the node refuses a resend of
     * the same signed bytes as a replay.
     *
     * @param message - The nodeCall message
     * @param data - The nodeCall data
     * @returns The node's RPC response; a handler refusal comes back as its
     *   `result` code and `response` body.
     * @throws when no wallet is connected, the node does not serve its
     *   public key or genesis block, or the node refuses the request itself
     *   (for example HTTP 401 for a signature it does not accept).
     */
    async bodyBoundNodeCall(
        message: string,
        data: Record<string, unknown> = {},
    ): Promise<RPCResponse> {
        required(this.walletConnected, "Wallet not connected")
        required(this.rpc_url, "Not connected to a node")
        const rpcUrl = this.rpc_url
        const [audience, genesisHash] = await Promise.all([
            this._nodePublicKey(rpcUrl),
            this._genesisHash(rpcUrl),
        ])
        const { publicKey } = await this.crypto.getIdentity("ed25519")
        const identity = "ed25519:" + uint8ArrayToHex(publicKey as Uint8Array)
        const body = JSON.stringify({
            method: "nodeCall",
            params: [{ message, data }],
        })
        const headers = await bodyBoundAuthHeaders({
            genesisHash,
            identity,
            body,
            audience,
            sign: async bytes =>
                (await this.crypto.sign("ed25519", bytes)).signature,
        })

        try {
            const response = await this._doPost<RPCResponse>(
                rpcUrl,
                body,
                { "Content-Type": "application/json", ...headers },
                { retries: 0, rawBody: true },
            )
            return response.data
        } catch (error) {
            const reply = (error as any)?.cause?.response
            // A node reset at the same URL has a new genesis; read it again
            // next time instead of failing every call.
            if (reply?.status === 401) this._genesisHashCache = null
            // The auth middleware answers `{ error, details }`, the RPC
            // route `{ result, response }`.
            const body = reply?.data
            const reason =
                body?.response ??
                ([body?.error, body?.details].filter(Boolean).join(": ") ||
                    (error as Error)?.message)
            throw new Error(
                `${message} failed${reply?.status ? ` (HTTP ${reply.status})` : ""}: ` +
                    (typeof reason === "string" ? reason : JSON.stringify(reason)),
            )
        }
    }

    /**
     * The public key the node serves, which a body-bound call names as its
     * audience. Read for every call rather than cached: the node behind a URL
     * can change, and a stale key makes every call fail as meant for another
     * node.
     */
    private async _nodePublicKey(rpcUrl: string): Promise<string> {
        const res = await this._boundedGet(
            `${rpcUrl.replace(/\/+$/, "")}/publickey`,
        )
        const key = res.data as unknown
        if (
            res.status !== 200 ||
            typeof key !== "string" ||
            !/^(0x)?[0-9a-fA-F]{64}$/.test(key)
        ) {
            throw new Error(
                `${rpcUrl} did not serve its public key (HTTP ${res.status})`,
            )
        }
        return audienceKey(key)
    }

    /**
     * A GET with a hard deadline and a reply size cap. axios' `timeout` is a
     * socket idle timer on Node, so a node trickling bytes could otherwise
     * hold a call that a paid attestation waits on open indefinitely.
     */
    private async _boundedGet(
        url: string,
        maxResponseBytes = 1024 * 1024,
        headers?: Record<string, string>,
    ): Promise<{ status: number; data: unknown }> {
        const controller = new AbortController()
        let stopped: string | null = null
        const stop = (reason: string) => {
            stopped = stopped ?? reason
            controller.abort()
        }
        const timer = setTimeout(
            () => stop(`timeout of ${Demos._RPC_TIMEOUT_MS}ms exceeded`),
            Demos._RPC_TIMEOUT_MS,
        )
        try {
            const res = await axios.get(url, {
                signal: controller.signal,
                validateStatus: () => true,
                maxContentLength: maxResponseBytes,
                ...(headers ? { headers } : {}),
                // The browser XHR adapter ignores maxContentLength.
                onDownloadProgress: ({ loaded }) => {
                    if (loaded > maxResponseBytes) {
                        stop(`maxContentLength size of ${maxResponseBytes} exceeded`)
                    }
                },
            })
            return { status: res.status, data: res.data }
        } catch (error) {
            throw new Error(
                `GET ${url} failed: ${stopped ?? (error as Error)?.message}`,
            )
        } finally {
            clearTimeout(timer)
        }
    }

    /** The genesis block hash the node serves, which names its network. */
    private async _genesisHash(rpcUrl: string): Promise<string> {
        if (this._genesisHashCache?.rpcUrl === rpcUrl) {
            return this._genesisHashCache.hash
        }
        const res = await this._boundedGet(
            `${rpcUrl.replace(/\/+$/, "")}/genesisBlock`,
        )
        const hash = (res.data as { hash?: unknown } | null)?.hash
        if (res.status !== 200 || typeof hash !== "string" || !hash) {
            throw new Error(
                `${rpcUrl} did not serve its genesis block (HTTP ${res.status})`,
            )
        }
        this._genesisHashCache = { rpcUrl, hash }
        return hash
    }

    // SECTION Predefined nodeCall methods

    /**
     * Get the last block number.
     *
     * @throws When the node returns `STATE_NOT_READY` or a non-200 error
     * envelope instead of a height.
     */
    async getLastBlockNumber(): Promise<number> {
        const value = await this.nodeCall("getLastBlockNumber")
        rejectHeadReadError("getLastBlockNumber", value)
        return value as number
    }

    /**
     * The chain head a transaction is signed against.
     *
     * @throws When the node gives no non-negative integer height: a
     * transaction without a valid reference block is refused, so nothing is
     * signed.
     */
    private async _signingReferenceBlock(): Promise<number> {
        const head: unknown = await this.getLastBlockNumber()
        if (Number.isSafeInteger(head) && (head as number) >= 0) {
            return head as number
        }
        throw new Error(
            "sign: the node returned no valid block height, so the transaction's reference block cannot be set",
        )
    }

    /**
     * Get the last block hash.
     *
     * @throws When the node returns `STATE_NOT_READY` or a non-200 error
     * envelope instead of a hash.
     */
    async getLastBlockHash(): Promise<string | null> {
        const value = await this.nodeCall("getLastBlockHash")
        rejectHeadReadError("getLastBlockHash", value)
        return value as string
    }

    /**
     * Get list of blocks.
     *
     * @throws When the node answers with a non-200 error envelope
     * (`{ result: 500 }` on a transport failure) instead of the blocks.
     */
    async getBlocks(
        start?: number | "latest",
        limit?: number,
    ): Promise<Block[]> {
        const value = await this.nodeCall("getBlocks", { start, limit })
        rejectNodeCallErrorEnvelope("getBlocks", value)
        return value as Block[]
    }

    /**
     * Get block by number.
     *
     * @param blockNumber - The block number
     * @throws When the node answers with a non-200 error envelope
     * (`{ result: 500 }` on a transport failure) instead of the block.
     */
    async getBlockByNumber(blockNumber: number): Promise<Block> {
        const value = await this.nodeCall("getBlockByNumber", {
            blockNumber,
        })
        rejectNodeCallErrorEnvelope("getBlockByNumber", value)
        return value as Block
    }

    /**
     * Get block by hash.
     *
     * @param blockHash - The block hash
     * @throws When the node answers with a non-200 error envelope
     * (`{ result: 500 }` on a transport failure) instead of the block.
     */
    async getBlockByHash(blockHash: string): Promise<Block> {
        const value = await this.nodeCall("getBlockByHash", {
            hash: blockHash,
        })
        rejectNodeCallErrorEnvelope("getBlockByHash", value)
        return value as Block
    }

    /**
     * Get transaction by hash.
     *
     * @param txHash - The transaction hash
     * @throws When the node answers with a non-200 error envelope
     * (`{ result: 500 }` on a transport failure) instead of the transaction.
     */
    async getTxByHash(
        txHash = "e25860ec6a7cccff0371091fed3a4c6839b1231ccec8cf2cb36eca3533af8f11",
    ): Promise<Transaction> {
        // Defaulting to the genesis tx
        const value = await this.nodeCall("getTxByHash", {
            hash: txHash,
        })
        rejectNodeCallErrorEnvelope("getTxByHash", value)
        return value as Transaction
    }

    /**
     * @deprecated
     * Use `demos.getTransactions()` instead
     *
     * Get all transactions.
     */
    async getAllTxs(): Promise<RawTransaction[]> {
        return await this.getTransactions("latest", 50)
    }

    /**
     * Get the transaction history of an address.
     *
     * @param address - The address
     * @param type - The type of transaction. Defaults to "all".
     * @param start - The start index. Defaults to 0.
     * @param limit - The number of transactions to return. Defaults to 100.
     *
     * @returns A list of transaction ordered from the most recent to the oldest.
     */
    async getTransactionHistory(
        address: string,
        type: TransactionContent["type"] | "all" = "all",
        options: { start?: number; limit?: number } = {},
    ): Promise<Transaction[]> {
        return await this.nodeCall("getTransactionHistory", {
            address,
            type,
            ...options,
        })
    }

    /**
     * Get all transactions.
     */
    async getTransactions(
        start?: number | "latest",
        limit?: number,
    ): Promise<RawTransaction[]> {
        return await this.nodeCall("getTransactions", { start, limit })
    }

    /**
     * Get the peerlist.
     */
    async getPeerlist(): Promise<IPeer[]> {
        // TODO: Implement Peerlist type
        return await this.nodeCall("getPeerlist")
    }

    /**
     * Get the mempool.
     */
    async getMempool(): Promise<Transaction[]> {
        return await this.nodeCall("getMempool")
    }

    /**
     * Get the identity of the connected RPC.
     *
     * @deprecated The node does not currently serve `getPeerIdentity`, so this
     * call returns an error envelope rather than an identity string. Fully
     * resolving it needs node-side support; until then this throws on the error
     * reply instead of handing it back cast as a string.
     *
     * @throws When the node answers with a non-200 error envelope (e.g. because
     * it does not serve `getPeerIdentity`) instead of an identity string.
     */
    async getPeerIdentity(): Promise<string> {
        const value = await this.nodeCall("getPeerIdentity")
        rejectNodeCallErrorEnvelope("getPeerIdentity", value)
        return value as string
    }

    /**
     * Get information about an address.
     *
     * P4: `balance` is `bigint` in **OS** (smallest unit, 1 DEM = 10^9 OS).
     * Use `denomination.osToDem(info.balance)` for display.
     *
     * @example
     * ```ts
     * import { denomination } from "@kynesyslabs/demosdk"
     * const info = await demos.getAddressInfo("0x...")
     * if (info) {
     *     console.log("balance:", denomination.osToDem(info.balance), "DEM")
     * }
     * ```
     *
     * @param address - The address
     */
    async getAddressInfo(address: string): Promise<AddressInfo | null> {
        const info = await this.nodeCall<Record<string, unknown> | null>("getAddressInfo", {
            address,
        })

        if (info) {
            // Balance can come back as `null`/`undefined`/`0`/`"0"`/
            // bigint-string. `BigInt(null)` throws, so coalesce to 0
            // before parsing.
            const balance = info.balance
            const rawBalance =
                typeof balance === "number" ||
                typeof balance === "string" ||
                typeof balance === "bigint"
                    ? balance
                    : 0
            return {
                ...info,
                balance: BigInt(rawBalance),
            } as AddressInfo
        }

        return null
    }

    /**
     * The **confirmed** nonce of an address: the highest nonce the chain has
     * included for it, not the value to sign the next transaction with.
     *
     * A node running the `nonceIntegrity` network upgrade accepts a nonce from
     * the next expected one (`confirmed + 1 + pending`, where `pending` is how
     * many of this address's own transactions are already waiting in its
     * mempool) up to 16 ahead of it; anything below the next expected value or
     * further ahead is rejected. Nodes without it accept any nonce above the
     * confirmed one. Either way a caller passing an explicit nonce wants
     * {@link getNextNonce}, or no `nonce` option at all — the builders resolve
     * it themselves. This holds for every
     * transaction type: a web2/DAHR request consumes a nonce exactly like a
     * transfer does.
     *
     * Pending transactions do not move this value; it advances on inclusion.
     * For dependent sends see {@link waitForNonce} or {@link enableAutoNonce}.
     *
     * @param address - The address
     * @returns The confirmed nonce, including 0 for a fresh account.
     * @throws When the lookup fails (transport error, node error reply) or the
     * reply is not a non-negative integer. Defaulting to 0 there would make
     * every builder sign with nonce 1.
     */
    async getAddressNonce(address: string): Promise<number> {
        const nonceValue = await this.nodeCall<unknown>("getAddressNonce", {
            address,
        })

        if (typeof nonceValue === "number" && Number.isSafeInteger(nonceValue) && nonceValue >= 0) {
            return nonceValue
        }

        if (typeof nonceValue === "string" && /^(?:0|[1-9]\d*)$/.test(nonceValue)) {
            const parsed = Number(nonceValue)
            if (Number.isSafeInteger(parsed)) {
                return parsed
            }
        }

        throw new Error(
            `getAddressNonce: node returned no valid nonce for ${describeNonceReply(address)}: ${describeNonceReply(nonceValue)}`,
        )
    }

    /**
     * The nonce of the last private transfer `address` settled in the L2PS
     * subnet `l2psUid`; the next transfer there signs this + 1.
     *
     * Private transfers settle against this per-subnet nonce, never against
     * the L1 nonce of {@link getAddressNonce}, so an L1 send does not wait for
     * a private transfer to settle and the two counters move independently.
     * It is consensus state, so any node answers it, member of the subnet or
     * not. It advances when the transfer's batch settles, not when the subnet
     * accepts the transfer.
     *
     * @param address - The account address (hex)
     * @param l2psUid - The subnet uid
     * @returns The settled L2PS nonce, 0 for an account that never settled there.
     * @throws When the lookup fails or the reply is not a non-negative integer.
     */
    async getL2PSNonce(address: string, l2psUid: string): Promise<number> {
        const nonceValue = await this.nodeCall<unknown>("getL2PSNonce", {
            l2psUid,
            address,
        })

        if (typeof nonceValue === "number" && Number.isSafeInteger(nonceValue) && nonceValue >= 0) {
            return nonceValue
        }

        throw new Error(
            `getL2PSNonce: node returned no valid L2PS nonce for ${describeNonceReply(address)} in ${describeNonceReply(l2psUid)}: ${describeNonceReply(nonceValue)}`,
        )
    }

    /**
     * Read an account's transaction history from an L2PS subnet.
     *
     * Subnet transactions are encrypted, so no explorer can resolve them and
     * the node will not hand an account's history to anyone but its owner:
     * the request carries a signature over
     * `getL2PSHistory:<l2psUid>:<address>:<ts>`,
     * which this signs with the connected identity.
     *
     * Two things follow from that, worth knowing before you call it. The node
     * answers for its own copy of the subnet, so ask a node that belongs to
     * the subnet. And the timestamp is checked against the node's clock with
     * about five minutes of slack, so a machine whose clock has drifted gets
     * a 401 rather than an empty page.
     *
     * @param l2psUid - The subnet to read.
     * @param options - Address to read (defaults to the connected identity),
     * and `limit` / `offset` / `since` paging.
     *
     * @example
     * const page = await demos.getL2PSHistory(subnetUid, { limit: 50 })
     * const newer = await demos.getL2PSHistory(subnetUid, {
     *     since: Number(page.transactions[0].timestamp),
     * })
     */
    async getL2PSHistory(
        l2psUid: string,
        options: L2PSHistoryOptions = {},
    ): Promise<L2PSHistoryPage> {
        // `getIdentity` reaches into the keypair rather than returning
        // something falsy, so on a fresh instance it throws a bare property
        // access instead of reporting that there is no identity yet.
        let hasIdentity = false
        try {
            hasIdentity = Boolean(await this.crypto.getIdentity("ed25519"))
        } catch {
            hasIdentity = false
        }
        if (!hasIdentity) {
            await this.crypto.generateIdentity("ed25519")
        }
        const identity = await this.getEd25519Address()

        // Reading someone else's history is not a thing this can do: the node
        // verifies the signature against the address in the request, so an
        // address that is not ours would come back a 403 with nothing to say
        // why.
        if (options.address && options.address !== identity) {
            throw new Error(
                "getL2PSHistory can only read the connected identity's history: " +
                    `asked for ${options.address.slice(0, 16)}…, connected as ${identity.slice(0, 16)}…`,
            )
        }

        const address = identity
        const timestamp = Date.now()

        // Signed as raw bytes, not as a personal message: this is a protocol
        // message the node verifies verbatim, and a display prefix would make
        // the signature fail to verify there.
        const request = async (message: string) => {
            const signature = await this.crypto.sign(
                "ed25519",
                new TextEncoder().encode(message),
            )
            return this.nodeCall("getL2PSAccountTransactions", {
                l2psUid,
                address,
                signature: uint8ArrayToHex(signature.signature),
                timestamp: timestamp.toString(),
                limit: options.limit,
                offset: options.offset,
                since: options.since,
            })
        }

        // The legacy form is never a fallback chosen on the node's say-so: a
        // node that answers "invalid signature" would otherwise be handed a
        // signature that is not bound to this subnet.
        const page = (await request(
            options.legacyAuth
                ? legacyL2psHistoryAuthMessage(address, timestamp)
                : l2psHistoryAuthMessage(l2psUid, address, timestamp),
        )) as L2PSHistoryPage | string
        if (
            page &&
            typeof page === "object" &&
            !Array.isArray((page as L2PSHistoryPage).transactions)
        ) {
            // A transport failure comes back from nodeCall as an RPC envelope,
            // not a page; returning it would read as an empty history.
            const failure = page as unknown as { result?: unknown; response?: unknown }
            throw new Error(
                `getL2PSHistory: no history page from the node (${String(failure.result ?? "no result")}): ` +
                    String(
                        (failure.response as Error)?.message ??
                            JSON.stringify(failure.response ?? null),
                    ),
            )
        }
        if (typeof page === "string") {
            const hint =
                !options.legacyAuth && /invalid signature/i.test(page)
                    ? " (a node built before the subnet id was bound into the signature refuses it; pass { legacyAuth: true } only for a node you trust)"
                    : ""
            throw new Error(`getL2PSHistory: ${page}${hint}`)
        }

        // `since` is applied again here. A node older than the paired change
        // ignores the field, and silently returning history from before the
        // caller's cursor is worse than returning less: it looks like the
        // filter worked.
        if (options.since && Array.isArray(page?.transactions)) {
            const since = options.since
            const newer = page.transactions.filter(
                tx => Number(tx.timestamp) > since,
            )
            if (newer.length === page.transactions.length) {
                return page
            }
            // The node pages newest first, so dropping a row means this page
            // already reached the cursor: nothing newer lies beyond it, and
            // the node's count and hasMore describe the unfiltered page.
            return {
                ...page,
                transactions: newer,
                count: newer.length,
                hasMore: false,
            }
        }
        return page
    }

    /**
     * The nonce to sign the next transaction from `address` with: the confirmed
     * nonce plus one. A node running the `nonceIntegrity` network upgrade
     * accepts nonces from `confirmed + 1 + pending` up to 16 ahead, so this is
     * the next expected value when the client has no transactions of its own
     * still waiting in the node's mempool.
     *
     * Use it whenever a nonce is derived by hand — deriving a storage address,
     * anchoring after a web2/DAHR request, or any flow that pre-computes what
     * it is about to send. Passing {@link getAddressNonce} directly is an
     * off-by-one the node rejects, since that value is the confirmed nonce, not
     * the next one.
     *
     * It reads the chain, so it does not account for transactions this client
     * has already broadcast but the chain has not included yet. For several
     * sends in a row, use {@link enableAutoNonce} (local sequencing) or
     * {@link waitForNonce} (wait for inclusion).
     *
     * @example
     * ```ts
     * const nonce = await demos.getNextNonce(address)
     * const tx = await demos.store(bytes, { nonce })
     * ```
     *
     * @param address - The address
     * @returns The confirmed nonce + 1.
     */
    async getNextNonce(address: string): Promise<number> {
        return (await this.getAddressNonce(address)) + 1
    }

    /**
     * Poll the node until the nonce for `address` reaches (or exceeds) `target`.
     *
     * The node's `getAddressNonce` lags inclusion, so sending several transactions
     * back-to-back can silently evict one: the next `pay`/`sign` reads a stale
     * nonce and collides. When you must sequence dependent sends, wait for the
     * nonce to advance past the last-sent one before signing the next.
     *
     * (For a single native transfer, prefer {@link payAndWait}, which already waits
     * for on-chain inclusion.)
     *
     * @param address - The account address (hex).
     * @param target - The nonce value to wait for (e.g. `lastSentNonce + 1`).
     * @param opts.timeoutMs - Total time to wait. Defaults to 60_000.
     * @param opts.pollIntervalMs - Delay between polls. Defaults to 500.
     * @returns The observed nonce (>= `target`).
     * @throws if `target` isn't reached before the timeout elapses.
     */
    async waitForNonce(
        address: string,
        target: number,
        opts?: { timeoutMs?: number; pollIntervalMs?: number },
    ): Promise<number> {
        if (!Number.isInteger(target) || target < 0) {
            throw new Error(
                `waitForNonce: target must be a non-negative integer, got ${target}`,
            )
        }
        const timeoutMs = opts?.timeoutMs ?? 60_000
        const pollIntervalMs = opts?.pollIntervalMs ?? 500
        if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
            throw new Error(
                `waitForNonce: timeoutMs must be a non-negative number, got ${timeoutMs}`,
            )
        }
        if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
            throw new Error(
                `waitForNonce: pollIntervalMs must be a positive number, got ${pollIntervalMs}`,
            )
        }
        const deadline = Date.now() + timeoutMs

        let observed = -1
        let lastError: unknown = null
        while (true) {
            try {
                observed = await this.getAddressNonce(address)
                if (observed >= target) return observed
                lastError = null
            } catch (error) {
                // Tolerate transient node/transport errors — a single failed poll
                // shouldn't abort the wait; keep polling until the deadline.
                lastError = error
            }
            if (Date.now() >= deadline) {
                const detail = lastError
                    ? `last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`
                    : `last observed ${observed}`
                throw new Error(
                    `waitForNonce: nonce for ${address} did not reach ${target} ` +
                        `within ${timeoutMs}ms (${detail})`,
                )
            }
            await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
        }
    }

    /**
     * Enable client-side nonce sequencing for this instance.
     *
     * Once enabled, every transaction builder reserves its nonce from a local
     * per-address counter (seeded once from the node) instead of re-reading
     * `getAddressNonce` for each send. This prevents the collisions that make
     * batched sends from the same address fail — the node rejects two txs
     * that reuse a nonce because `getAddressNonce` lags inclusion.
     *
     * Opt-in for now. Passing an explicit `options.nonce` still overrides the
     * manager. If a send is rejected for a nonce error, call
     * {@link resetNonce} so the next send reseeds from the chain.
     */
    enableAutoNonce(): void {
        this._autoNonce = true
    }

    /** Disable client-side nonce sequencing and clear its local state. */
    disableAutoNonce(): void {
        this._autoNonce = false
        this._nonceManager.resetAll()
    }

    /** Whether client-side nonce sequencing is enabled for this instance. */
    get autoNonceEnabled(): boolean {
        return this._autoNonce
    }

    /**
     * Reseed the local nonce counter for `address` (or every address) from the
     * node on the next send. Call after a nonce-rejection, or when the same
     * key may have sent from another client. With `l2psUid`, reseeds the
     * private-transfer counter of that subnet instead of the L1 one.
     */
    resetNonce(address?: string, l2psUid?: string): void {
        if (address === undefined) {
            this._nonceManager.resetAll()
        } else if (l2psUid !== undefined) {
            this._nonceManager.reset(l2psNonceKey(address, l2psUid))
        } else {
            this._nonceManager.reset(address)
        }
    }

    /**
     * @internal
     * Apply a broadcast outcome to a nonce this client's sequencer issued.
     *
     * `unknown` keeps the nonce outstanding, so the next reservation repeats
     * it instead of allocating another while the first submission may still
     * land. `refused` gives it back, and that is only for a definitive 4xx.
     * `accepted` leaves the counter advanced.
     *
     * A settled L2PS transfer spends the subnet counter (`address:l2ps:uid`),
     * not the L1 one. Accounting it against the L1 address would pin the
     * wrong sequence.
     */
    _accountBroadcastNonce(
        tx: Transaction | undefined,
        outcome: "accepted" | "unknown" | "refused",
    ): void {
        const nonce = tx?.content?.nonce
        if (typeof nonce !== "number" || !Number.isInteger(nonce)) return
        const address = tx?.content?.from_ed25519_address
        if (typeof address !== "string" || address.length === 0) return
        const key = nonceKeyForBroadcast(address, tx)
        if (outcome === "accepted") this._nonceManager.accept(key, nonce)
        else if (outcome === "unknown") this._nonceManager.noteUnknown(key, nonce)
        else this._nonceManager.release(key, nonce)
    }

    /**
     * Reserver passed to `resolveNonce` by the transaction builders. Returns a
     * function that sequences the nonce for `address` when auto-nonce is on,
     * or `undefined` so `resolveNonce` keeps its historical per-send read.
     *
     * Seeds once from the confirmed on-chain nonce (`getAddressNonce() + 1`),
     * then increments locally per send. Seeding from the confirmed nonce (not a
     * mempool-aware value) is deliberate: the node accepts any nonce greater
     * than the confirmed one, and the confirmed nonce is consistent across
     * every RPC — whereas a per-RPC mempool count is not. The local counter is
     * what keeps a batch's nonces distinct (`N+1, N+2, …`) so they don't
     * collide; re-reading `getAddressNonce` for each send would not, because it
     * lags inclusion.
     *
     * @internal
     */
    _nonceReserver(address: string): (() => Promise<number>) | undefined {
        if (!this._autoNonce) {
            return undefined
        }
        return async () => {
            // Read the rules first: sign() refuses a node that never reported
            // them, and a nonce reserved before that refusal would be skipped
            // by the retry.
            await this._isPostForkCached()
            await this._assertNetworkFeeReadable()
            return this._nonceManager.reserve(
                address,
                async () => (await this.getAddressNonce(address)) + 1,
            )
        }
    }

    /**
     * The `_nonceReserver` of private transfers in one subnet: its own counter,
     * seeded from {@link getL2PSNonce}, because the L1 counter does not
     * sequence them. Only the next nonce settles there, so a client sending
     * several private transfers before their batch settles needs this local
     * counter to keep them distinct.
     *
     * @internal
     */
    _l2psNonceReserver(address: string, l2psUid: string): (() => Promise<number>) | undefined {
        if (!this._autoNonce) {
            return undefined
        }
        return async () => {
            await this._isPostForkCached()
            await this._assertNetworkFeeReadable()
            return this._nonceManager.reserve(
                l2psNonceKey(address, l2psUid),
                async () => (await this.getL2PSNonce(address, l2psUid)) + 1,
            )
        }
    }

    /**
     * Get a validator's current record (stake, status, unstake timestamps).
     * Returns null if the address is not (and never was) a validator.
     */
    async getValidatorInfo(address: string): Promise<ValidatorInfo | null> {
        return (await this.nodeCall("getValidatorInfo", {
            address,
        })) as ValidatorInfo | null
    }

    /**
     * List validators at a given block (defaults to the current head). Only
     * returns validators whose `valid_at` block is <= the queried block and
     * whose status is still active.
     */
    async getValidators(blockNumber?: number): Promise<ValidatorInfo[]> {
        const validators = await this.nodeCall<ValidatorInfo[] | null>("getValidators", {
            blockNumber,
        })
        return validators ?? []
    }

    /**
     * The validator whose seat a Solana NFT mint currently backs, active or
     * unstaking. Returns null when the mint is free to back a new seat.
     */
    async getValidatorByMint(mint: string): Promise<ValidatorInfo | null> {
        return (await this.nodeCall("getValidatorByMint", {
            mint,
        })) as ValidatorInfo | null
    }

    /**
     * Convenience: return a single validator's current staked amount as a
     * bigint-encoded string. Returns `"0"` for non-validators.
     */
    async getStakedAmount(address: string): Promise<string> {
        const v = await this.nodeCall("getStakedAmount", { address })
        return typeof v === "string" ? v : "0"
    }

    // SECTION Finality and storage proof reads (kynesyslabs/node
    // v1.0.0-rc.14 and later). Each returns what the connected RPC claims;
    // nothing here checks a signature, hash or Merkle path.

    /**
     * A node call that keeps the node's verdict: the body on result 200, a
     * `NodeCallError` otherwise. Transport failures throw `TransportError`
     * instead of becoming a 500 body, so they never read as a refusal.
     */
    private async _nodeCallAnswer<T>(
        message: string,
        data: Record<string, unknown> = {},
    ): Promise<T> {
        required(this.rpc_url, "Not connected to a node")
        // The node reads only `message` and `data` of a nodeCall, as
        // `bodyBoundNodeCall` sends it.
        const { data: reply } = await this._doPost<RPCResponse>(
            this.rpc_url,
            { method: "nodeCall", params: [{ message, data }] },
            { "Content-Type": "application/json" },
        )
        if (typeof reply?.result !== "number") {
            throw new TypeError(`Demos RPC returned no valid ${message} reply`)
        }
        if (reply.result !== 200) throw new NodeCallError(message, reply)
        const body = reply.response
        if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw new TypeError(`Demos RPC returned no valid ${message} answer`)
        }
        return body as T
    }

    /** The chain id and genesis hashes the node enforces. */
    async getChainIdentity(): Promise<ChainIdentity> {
        return this._nodeCallAnswer("getChainIdentity")
    }

    /** The node's finalized head with its signatures; `nodeSynced` says if it lags. */
    async getFinalizedHead(): Promise<FinalizedHead> {
        return this._nodeCallAnswer("getFinalizedHead")
    }

    /** Signed headers `from..to`; the answer's `to` is the last one served. */
    async getBlockSegment(from: number, to: number): Promise<BlockSegment> {
        return this._nodeCallAnswer("getBlockSegment", { from, to })
    }

    /** The validator set after block `blockNumber`. */
    async getValidatorSet(blockNumber: number): Promise<ValidatorSet> {
        return this._nodeCallAnswer("getValidatorSet", { blockNumber })
    }

    /**
     * A transaction's state, the height searched and, after the finalityProofs
     * fork, the block committing its result. A hash the node does not hold
     * throws `NodeCallError` 404 not_found (503 node_not_synced while behind);
     * its `response.checkedThroughBlock` is the height searched.
     */
    async getTransactionStatus(hash: string): Promise<TransactionStatus> {
        return this._nodeCallAnswer("getTransactionStatus", { hash })
    }

    /** A transaction's result leaf, audit path and the blocks it ties to. */
    async getTransactionProof(hash: string): Promise<TransactionProof> {
        return this._nodeCallAnswer("getTransactionProof", { hash })
    }

    /** Sparse Merkle proofs for 1-16 storage programs at a recent block (default the head). */
    async getStorageProof(
        storageAddresses: string[],
        blockNumber?: number,
    ): Promise<StorageProof> {
        return this._nodeCallAnswer("getStorageProof", {
            storageAddresses,
            blockNumber,
        })
    }

    /** The storage size, depth, pricing and proof limits the node enforces. */
    async getStorageProgramLimits(): Promise<StorageProgramLimits> {
        return this._nodeCallAnswer("getStorageProgramLimits")
    }

    // SECTION Governance (stackable-genesis, Phase 1)

    /**
     * Returns the currently-active NetworkParameters — the result of folding
     * every `active` NetworkUpgrade over the genesis defaults.
     */
    async getNetworkParameters(): Promise<NetworkParameters | null> {
        return (await this.nodeCall(
            "getNetworkParameters",
        )) as NetworkParameters | null
    }

    /**
     * Returns network parameters with a short-lived TTL cache to reduce RPC
     * calls during signing. Cache is scoped to the active `rpc_url` — a
     * network change within TTL invalidates the entry.
     *
     * @param ttlMs - Cache TTL in milliseconds (default: 30_000).
     * @returns The cached `NetworkParameters`, or `null` if not connected /
     *   the response shape is invalid.
     */
    private async _getNetworkParametersCached(
        ttlMs = 30_000,
    ): Promise<NetworkParameters | null> {
        if (!this.rpc_url) return null
        const now = Date.now()
        // Reuse the cached entry only if the underlying node hasn't changed.
        // Without the rpc-url guard, switching networks within TTL applies
        // the previous chain's fees to the new one's signed transactions.
        if (
            this._cachedNetworkParameters &&
            this._cachedNetworkParametersRpcUrl === this.rpc_url &&
            now - this._cachedNetworkParametersAt < ttlMs
        ) {
            return this._cachedNetworkParameters
        }
        const fresh = await this.getNetworkParameters()
        // Validate shape before caching: nodeCall() can return a truthy
        // RPC error envelope on transient failures; caching that would
        // freeze the SDK on locally-derived fees for the full TTL.
        if (
            fresh &&
            typeof fresh === "object" &&
            typeof (fresh as NetworkParameters).networkFee === "number" &&
            typeof (fresh as NetworkParameters).rpcFee === "number"
        ) {
            this._cachedNetworkParameters = fresh
            this._cachedNetworkParametersAt = now
            this._cachedNetworkParametersRpcUrl = this.rpc_url
            return fresh
        }
        return null
    }

    // SECTION Fork detection (P4 commit 3)

    /**
     * Fetches the connected node's per-fork activation status.
     *
     * Mirrors the node's `getNetworkInfo` `nodeCall`
     * (`libs/network/handlers/forkHandlers.ts`). The response carries
     * activation height, current chain head, and the `activated` boolean
     * for every known fork.
     *
     * Caches the result per RPC URL. An answer that names every known fork
     * as already active is kept for the instance's lifetime. One that omits
     * a known fork, or reports a fork that has not activated yet, is
     * re-fetched after 30 seconds, so a long-lived instance sees the
     * activation instead of signing the legacy preimage forever.
     *
     * On RPC failure (404, malformed response, network error), this method
     * returns the last answer it got from the same node, if any, and retries
     * after the failure TTL. Only a node that never answered yields `null`;
     * signing then throws `NetworkInfoUnavailableError` instead of guessing
     * the node's rules. Each case emits a `console.warn` once per `Demos`
     * instance.
     *
     * @returns The fork-status payload, the last one from this node when a
     * refresh failed, or `null` if the node never answered.
     */
    async getNetworkInfo(): Promise<NetworkInfo | null> {
        // PR-86 myc#18: cache is keyed by rpc_url. A stale entry from a
        // previously-connected RPC must not satisfy a lookup against
        // the current one. Switch detection happens here (rather than
        // only in connect()) so callers that mutate rpc_url via other
        // paths still see correct behaviour.
        if (
            this._cachedNetworkInfo &&
            this._cachedNetworkInfoRpcUrl === this.rpc_url &&
            this._cachedAnswerStillHolds()
        ) {
            return this._cachedNetworkInfo
        }
        if (
            this._cachedNetworkInfo &&
            this._cachedNetworkInfoRpcUrl !== this.rpc_url
        ) {
            // RPC has changed since we cached — invalidate before re-fetching.
            this._cachedNetworkInfo = null
            this._cachedNetworkInfoRpcUrl = null
            this._cachedNetworkInfoFailed = false
            this._cachedNetworkInfoFailedAt = 0
            this._cachedNetworkInfoAt = 0
        }
        // Honour the failed-cache TTL so a transient outage doesn't lock
        // the instance into pre-fork mode forever. After the TTL we'll
        // retry; the warn-once flag is sticky regardless.
        if (
            this._cachedNetworkInfoFailed &&
            this._cachedNetworkInfoRpcUrl === this.rpc_url &&
            Date.now() - this._cachedNetworkInfoFailedAt <
                Demos._NETWORK_INFO_FAILURE_TTL_MS
        ) {
            return this._cachedNetworkInfo
        }

        let fresh: unknown = null
        try {
            fresh = await this.nodeCall("getNetworkInfo")
        } catch {
            // call() already swallows transport errors, but be defensive
            // in case future nodeCall() rewrites surface them.
            fresh = null
        }

        if (
            fresh &&
            typeof fresh === "object" &&
            (fresh as NetworkInfo).forks &&
            (fresh as NetworkInfo).forks.osDenomination &&
            typeof (fresh as NetworkInfo).forks.osDenomination.activated ===
                "boolean"
        ) {
            this._cachedNetworkInfo = fresh as NetworkInfo
            this._cachedNetworkInfoRpcUrl = this.rpc_url
            this._cachedNetworkInfoAt = Date.now()
            // A successful detection clears any stale failure memo for
            // the current rpc_url.
            this._cachedNetworkInfoFailed = false
            this._cachedNetworkInfoFailedAt = 0
            return this._cachedNetworkInfo
        }

        // Cache the failure (with TTL) so we don't hammer an unreachable /
        // pre-P3c node on every sign(). Warn once per instance.
        this._cachedNetworkInfoFailed = true
        this._cachedNetworkInfoFailedAt = Date.now()
        this._cachedNetworkInfoRpcUrl = this.rpc_url

        // A re-ask that fails says nothing new about the forks: the last
        // answer from this node is still the best one there is. Dropping it
        // would flip a post-fork instance back to the legacy wire format for
        // the failure TTL, and the node would reject what it signs meanwhile.
        if (this._cachedNetworkInfo) {
            if (!this._staleNetworkInfoWarned) {
                this._staleNetworkInfoWarned = true
                console.warn(
                    "getNetworkInfo refresh failed — using the last fork status this node reported until a refresh succeeds.",
                )
            }
            return this._cachedNetworkInfo
        }
        if (!this._cachedNetworkInfoWarned) {
            this._cachedNetworkInfoWarned = true
            console.warn(
                "getNetworkInfo unavailable on target node (down, rate-limited, or not a Demos node); signing will fail with NetworkInfoUnavailableError until it answers.",
            )
        }
        return null
    }

    /**
     * @internal
     * Whether the cached answer can still be trusted.
     *
     * An activated fork stays activated, so an answer that names every
     * known fork as active never goes stale. Two answers do expire. One
     * carries a fork that has not activated yet: that is only true of the
     * height it was fetched at, and a long-lived instance that cached
     * "not yet" would sign the legacy preimage forever. The other omits a
     * known fork entirely (a node that does not report `signatureDomain`
     * yet). Omission is not activation. Freezing it would keep the legacy
     * preimage after the node upgrades, until the process restarted.
     */
    private _cachedAnswerStillHolds(): boolean {
        const forks = this._cachedNetworkInfo?.forks
        if (!forks) return false

        const knownPending = Demos._KNOWN_FORKS.some(name => {
            const fork = forks[name]
            return !fork || fork.activated !== true
        })
        // A fork this SDK does not list, reported as not yet active, is
        // the same kind of statement about the current height.
        const reportedPending = Object.values(forks).some(
            fork => fork && fork.activated === false,
        )
        if (!knownPending && !reportedPending) return true

        return (
            Date.now() - this._cachedNetworkInfoAt <
            Demos._NETWORK_INFO_PENDING_FORK_TTL_MS
        )
    }

    /**
     * @internal
     * Cached fork-status accessor. Returns `osDenomination` activation
     * status as a boolean. `false` is the safe default (legacy wire
     * format) when the node is unreachable or pre-P3c.
     */
    private async _isPostForkCached(): Promise<boolean> {
        const info = await this.getNetworkInfo()
        if (!info) throw new NetworkInfoUnavailableError(this.rpc_url ?? null)
        return Boolean(info.forks?.osDenomination?.activated)
    }

    /**
     * @internal
     * Whether the target node verifies the domain-separated transaction
     * preimage. `false` is the safe default: a node that predates the fork,
     * or one that cannot be reached, still expects the legacy bytes, and
     * signing the new preimage for it would produce transactions it rejects.
     */
    /**
     * @internal
     * Says once per instance that a signature is about to bind to whatever
     * chain the node reports, because no `expectedChainId` was pinned.
     */
    _warnUnpinnedSigning(reportedChainId: unknown): void {
        if (this._expectedChainId !== undefined || this._unpinnedSigningWarned) return
        this._unpinnedSigningWarned = true
        console.warn(
            `[demos] signing for the chain the node reports (${describeNonceReply(reportedChainId)}): ` +
                "no expectedChainId was pinned at connect, so the node decides which chain this signature is valid on. " +
                "Pass connect(rpc, { expectedChainId }) for any wallet that holds funds.",
        )
    }

    private async _isSignatureDomainActiveCached(): Promise<boolean> {
        const info = await this.getNetworkInfo()
        if (!info) throw new NetworkInfoUnavailableError(this.rpc_url ?? null)
        const active = Boolean(info.forks?.signatureDomain?.activated)
        // A pinned chain id only binds a signature that carries it: a node
        // saying the fork is off would otherwise get the bare hash signed,
        // which is valid on every chain that has not activated it.
        if (!active && this._expectedChainId !== undefined) {
            throw new Error(
                `sign: the node reports signatureDomain inactive, so a signature would not carry the expectedChainId ${this._expectedChainId} pinned at connect. Nothing was signed.`,
            )
        }
        return active
    }

    /**
     * @internal
     * Refuses as sign() would when the node binds the fee and it cannot be
     * read, so a nonce is never reserved for a transaction sign() will not
     * produce: a retry would skip it.
     */
    private async _assertNetworkFeeReadable(): Promise<void> {
        let params: NetworkParameters | null = null
        try {
            params = await this._getNetworkParametersCached()
        } catch {
            /* judged below */
        }
        if (params) return
        if (await this._isGasFeeSeparationActiveCached()) {
            throw new NetworkFeeUnavailableError(this.rpc_url ?? null)
        }
    }

    /**
     * @internal
     * Whether the network binds every transaction to the fee it charges.
     * A node that cannot be read fails as `NetworkInfoUnavailableError`, as
     * the fork check after it would.
     */
    private async _isGasFeeSeparationActiveCached(): Promise<boolean> {
        const info = await this.getNetworkInfo()
        if (!info) throw new NetworkInfoUnavailableError(this.rpc_url ?? null)
        return isGasFeeSeparationActive(info)
    }

    /**
     * @internal
     * Whether the node backs validator seats with NFTs, which makes seat txs
     * gasless. `false` when the node cannot be read: a node that predates the
     * fork still expects the gas edit.
     */
    private async _isNftValidatorGatingActiveCached(): Promise<boolean> {
        try {
            return isNftValidatorGatingActive(await this.getNetworkInfo())
        } catch {
            return false
        }
    }

    /**
     * @internal
     * The chain id the signature binds to, from the same cached call.
     *
     * While `signatureDomain` is active the id is part of the signed
     * bytes. A missing, null, or non-integer value used to become `0`,
     * which signs for chain 0. That now throws, before anything is signed.
     * A chain id pinned with `connect({ expectedChainId })` is checked
     * here as well: a node that reports a different id is refused.
     * While the fork is inactive the id is not signed. A node that never
     * answered still fails as `NetworkInfoUnavailableError` from the fork
     * check, pin or not: silence is not a chain id to compare.
     */
    private async _chainIdCached(): Promise<number> {
        const info = await this.getNetworkInfo()
        this._warnUnpinnedSigning(info?.chainId)
        if (
            info &&
            this._expectedChainId !== undefined &&
            info.chainId !== this._expectedChainId
        ) {
            throw new Error(
                `sign: the node reported chainId ${describeNonceReply(info.chainId)}, which does not match expectedChainId ${this._expectedChainId} pinned at connect. Nothing was signed.`,
            )
        }
        const chainId = info?.chainId
        if (info?.forks?.signatureDomain?.activated === true) {
            if (!Number.isSafeInteger(chainId) || chainId < 0) {
                throw new Error(
                    `sign: signatureDomain is active but the node reported chainId ${describeNonceReply(chainId)}, which is not a non-negative integer. Nothing was signed.`,
                )
            }
            return chainId
        }
        return typeof chainId === "number" ? chainId : 0
    }

    /**
     * @internal
     * Reset the cached fork status. Intended for tests; production code
     * should construct a fresh `Demos` instance instead.
     */
    _resetForkStatusCacheForTesting(): void {
        this._cachedNetworkInfo = null
        this._cachedNetworkInfoRpcUrl = null
        this._cachedNetworkInfoFailed = false
        this._cachedNetworkInfoFailedAt = 0
        this._cachedNetworkInfoAt = 0
        this._cachedNetworkInfoWarned = false
    }

    /**
     * @internal
     * Sub-DEM precision guard. Run by every public-API entry point that
     * takes a user-supplied OS amount before tx construction. Throws
     * `SubDemPrecisionError` when the connected node is pre-fork and
     * the amount carries sub-DEM precision (would silently truncate on
     * the legacy DEM-`number` wire).
     *
     * @param amountOs - The OS amount the caller is sending.
     */
    private async _assertAmountAcceptableOnTargetNode(
        amountOs: bigint,
    ): Promise<void> {
        const isPostFork = await this._isPostForkCached()
        if (isPostFork) return
        const remainder = amountOs % OS_PER_DEM
        if (remainder !== 0n) {
            throw new SubDemPrecisionError(amountOs, remainder)
        }
    }

    /**
     * Lists currently-open proposals (pending tally or activating after
     * approval). Rejected/active historical proposals are not included.
     */
    async getActiveProposals(): Promise<NetworkUpgradeProposal[]> {
        const proposals = await this.nodeCall<NetworkUpgradeProposal[] | null>(
            "getActiveProposals",
        )
        return proposals ?? []
    }

    /**
     * Returns the live vote tally for a specific proposal — total snapshot
     * weight, approve/reject breakdowns, per-validator votes, threshold, and
     * a `passed` flag.
     */
    async getProposalVotes(
        proposalId: string,
    ): Promise<ProposalVoteInfo | null> {
        return (await this.nodeCall("getProposalVotes", {
            proposalId,
        })) as ProposalVoteInfo | null
    }

    /**
     * Returns the ordered history of proposals whose status has reached
     * `active`. Ordered by `effectiveAtBlock` ASC, then `proposalId` ASC.
     */
    async getUpgradeHistory(): Promise<NetworkUpgradeProposal[]> {
        const history = await this.nodeCall<NetworkUpgradeProposal[] | null>(
            "getUpgradeHistory",
        )
        return history ?? []
    }

    /**
     * Disconnects from the RPC URL and the wallet.
     */
    disconnect() {
        // remove rpc_url and wallet connection
        this.rpc_url = null
        this.dual_sign = false
        // Drop local nonce counters — they belong to the node/wallet we're
        // leaving; the next connect+reservation reseeds.
        this._nonceManager.resetAll()

        this.connected = false
        // Clean up the per-instance crypto from the multiton map
        UnifiedCrypto.removeInstance(this._cryptoInstanceId)
        this.crypto = null
        this.algorithm = "ed25519"
    }

    // ANCHOR TLSNotary
    /**
     * Create a TLSNotary instance with the notary endpoints of the connected
     * node, for verifying presentations.
     *
     * The instance has no proxy session, so it cannot attest on its own:
     * nodes open a proxy only for a signed request from the account that
     * paid for the `tlsn_request`. Attest through
     * `TLSNotaryService.createTLSNotary`, or pass the `proxyUrl` from
     * `TLSNotaryService.requestAttestation` as `websocketProxyUrl` in an
     * explicit config.
     *
     * @param config - Optional explicit configuration (overrides discovery)
     * @returns Initialized TLSNotary instance
     *
     * @example
     * ```typescript
     * const demos = new Demos();
     * await demos.connect(rpcUrl);
     * const tlsn = await demos.tlsnotary();
     * const verification = await tlsn.verify(presentation);
     * ```
     */
    async tlsnotary(config?: TLSNotaryConfig): Promise<TLSNotary> {
        // Return cached instance if available and no explicit config provided
        if (!config && this._tlsnotaryInstance) {
            if (!this._tlsnotaryInstance.isInitialized()) {
                await this._tlsnotaryInstance.initialize()
            }
            return this._tlsnotaryInstance
        }

        // Dynamic import to avoid bundling issues with webpack
        // The TLSNotary class uses Web Workers and WASM which require runtime loading
        const { TLSNotary } = await import("@/tlsnotary")

        let tlsnConfig: TLSNotaryConfig

        if (config) {
            // Use explicit configuration (don't cache explicit configs)
            tlsnConfig = config
        } else {
            // Discover endpoints from node
            if (!this.connected) {
                throw new Error(
                    "Not connected to a node. Either connect first or provide explicit TLSNotary config.",
                )
            }

            // Mainnet uses the notary pinned in the SDK, not the key an RPC
            // reports; other networks use the node's tlsnotary.getInfo.
            const notary = await resolveNotary(this)

            tlsnConfig = {
                notaryUrl: notary.notaryUrl,
                trustedNotaryKeys: notary.trustedNotaryKeys,
            }
        }

        const tlsn = new TLSNotary(tlsnConfig)
        await tlsn.initialize()

        // Cache the instance only when using discovery (no explicit config)
        if (!config) {
            this._tlsnotaryInstance = tlsn
        }

        return tlsn
    }

    // ANCHOR Web2 Endpoints
    web2 = {
        ...web2Calls,
        createDahr: async () => {
            return await web2Calls.createDahr(this)
        },
        getTweet: async (
            tweetUrl: string,
        ): Promise<{
            success: boolean
            tweet: TweetSimplified
            error?: string
        }> => {
            return await this.nodeCall("getTweet", {
                tweetUrl,
            })
        },
        getDiscordMessage: async (
            discordUrl: string,
        ): Promise<{
            success: boolean
            message: GetDiscordMessageResult
            error?: string
        }> => {
            return await this.nodeCall("getDiscordMessage", {
                discordUrl,
            })
        },
        /**
         * Fetch a domain ownership proof file over HTTPS.
         *
         * Retrieves `https://<host>/.well-known/demos-cci.txt` and returns its
         * body plus the verified hostname. Used by
         * `Identities.addDomainIdentity` to prove control of a web domain.
         *
         * @param url The full proof URL (https://<host>/.well-known/demos-cci.txt).
         */
        getDomainProof: async (
            url: string,
        ): Promise<{
            success: boolean
            hostname?: string
            body?: string
            error?: string
        }> => {
            return await this.nodeCall("getDomainProof", {
                url,
            })
        },
    }

    // REVIEW: Phase 9 - IPFS cost estimation endpoints
    // ANCHOR IPFS Endpoints
    ipfs = {
        /**
         * Get a cost quote for an IPFS operation without submitting a transaction.
         *
         * Use this to estimate costs and populate `custom_charges` before signing.
         * Pipe the response through `IPFSOperations.quoteToCustomCharges`
         * (or `createCustomCharges`) to obtain a `max_cost_os` decimal-string
         * suitable for the transaction's `custom_charges.ipfs.max_cost_os`
         * field. The helpers handle both pre-fork (`cost_dem`) and
         * post-fork (`cost_os`) node response shapes.
         *
         * @param fileSizeBytes - Size of file in bytes
         * @param operation - IPFS operation type ('IPFS_ADD', 'IPFS_PIN', or 'IPFS_UNPIN')
         * @param durationBlocks - Optional duration in blocks (for PIN operations)
         * @returns Cost quote with detailed breakdown
         *
         * @example
         * ```typescript
         * // Get quote for add operation
         * const quote = await demos.ipfs.quote(content.length, 'IPFS_ADD')
         *
         * // Use quote to build transaction with cost control
         * const payload = IPFSOperations.createAddPayload(content, {
         *   customCharges: IPFSOperations.quoteToCustomCharges(quote)
         * })
         * ```
         */
        quote: async (
            fileSizeBytes: number,
            operation: "IPFS_ADD" | "IPFS_PIN" | "IPFS_UNPIN" = "IPFS_ADD",
            durationBlocks?: number,
        ): Promise<{
            /** Pre-fork node: cost in DEM as decimal string. */
            cost_dem?: string
            /** Post-fork node: cost in OS as decimal string. */
            cost_os?: string
            file_size_bytes: number
            is_genesis: boolean
            breakdown: {
                base_cost: string
                size_cost: string
                free_tier_bytes: number
                chargeable_bytes: number
            }
            operation: string
        }> => {
            return await this.nodeCall("ipfsQuote", {
                file_size_bytes: fileSizeBytes,
                operation,
                duration_blocks: durationBlocks,
            })
        },
    }

    xm = {
        // INFO Working with XMTransactions
        createPayload: (xm_payload: XMScript, keypair?: IKeyPair) => {
            const usedKeypair = keypair || this.keypair
            if (!usedKeypair) {
                throw new Error("No keypair provided and no wallet connected")
            }
            return prepareXMPayload(xm_payload, this)
        },
    }

    tx = {
        ...DemosTransactions,
        /**
         * Same as `demos.sign`.
         * Signs a transaction after hashing its content.
         *
         * @param raw_tx - The transaction to be signed.
         */
        sign: (raw_tx: Transaction) => {
            return this.sign(raw_tx)
        },
    }

    private _run?: ProgrammaticTx

    /**
     * Programmatic transaction facade — one call per transaction type.
     *
     * Collapses the classic `build → sign → confirm → broadcast` flow into a
     * single method per operation (`run.pay`, `run.attest.*`, `run.tokens.*`,
     * …) that auto-broadcasts within a configurable fee ceiling (default
     * 5 DEM). Additive: the classic `pay`/`confirm`/`broadcast` methods are
     * unchanged.
     *
     * Built lazily on first access (and memoised) rather than in the
     * constructor. Two reasons: (1) the singleton `demos = Demos.instance` is
     * created at import time, so eagerly *constructing* the namespaces during
     * `new Demos()` — which reach into `@/abstraction`, tokens, contracts — is
     * the part that risked tripping the websdk↔abstraction import cycle;
     * deferring construction removes that crash vector. (2) it avoids building
     * ~6 objects on every `new Demos()` that many callers never touch.
     *
     * Note: the programmatic module graph is still *loaded* when this file is
     * imported (a static `import` cannot be deferred in ESM). That residual
     * cycle is benign — no module reads a cross-cycle binding at evaluation
     * time, only inside functions — and has been narrowed by importing
     * `Identities` directly from `@/abstraction/Identities` rather than via the
     * `@/abstraction` barrel.
     *
     * @example
     * ```ts
     * // one-call payment, auto-broadcast within the 5 DEM fee cap
     * await demos.run.pay("0x...", 100n)
     * // build + confirm only, broadcast yourself later
     * const r = await demos.run.pay("0x...", 100n, { confirm: "manual" })
     * await demos.broadcast(r.validityData)
     * ```
     */
    get run(): ProgrammaticTx {
        return (this._run ??= createProgrammaticTx(this))
    }

    // ANCHOR Supporting txs
    // REVIEW: These two are deprecated, in favor of `demos.tx` (but kept to avoid breaking references)
    DemosTransactions = DemosTransactions
    transactions = DemosTransactions
    // INFO DemosWebAuthenticator
    DemosWebAuth = DemosWebAuth

    // INFO Calling demos.skeletons.NAME provides an empty skeleton that can be used for reference while calling other demos functions
    skeletons = skeletons
    //l2ps = l2psCalls
}
