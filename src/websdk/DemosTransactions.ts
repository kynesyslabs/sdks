import forge from "node-forge"
import { AtomicWorkPayload } from "@/types/blockchain/TransactionSubtypes/AtomicWorkTransaction"
import type {
    ValidatorNftProof,
    ValidatorStakePayload,
} from "@/types/blockchain/TransactionSubtypes/ValidatorStakeTransaction"

import { Demos } from "./demosclass"
import { sha256 } from "./utils/sha256"
import * as skeletons from "./utils/skeletons"

import type { SigningAlgorithm, Transaction } from "@/types"
import type { L2PSHashPayload } from "@/types/blockchain/TransactionSubtypes/L2PSHashTransaction"
import type { NetworkParameters } from "@/types/blockchain/NetworkParameters"
import type { TransactionStatus } from "@/types/blockchain/finality"
import { IKeyPair } from "./types/KeyPair"
import { GCRGeneration, isSolanaBase58 } from "./GCRGeneration"
import { _required as required } from "./utils/required"
import { RPCResponse, RPCResponseWithValidityData } from "@/types/communication/rpc"
import { Cryptography } from "@/encryption"
import { uint8ArrayToHex } from "@/encryption/unifiedCrypto"
import { Enigma } from "@/encryption/PQC/enigma"
import { BroadcastTimeoutError } from "./BroadcastTimeoutError"
import { BroadcastFailedError } from "./BroadcastFailedError"
import { serializeTransactionContent } from "@/denomination/serializerGate"
import { txSignaturePreimage } from "./utils/txSignaturePreimage"
import { OS_PER_DEM } from "@/denomination"
import { isNftValidatorGatingActive } from "@/denomination/networkInfo"
import { normalizeHexAddress, resolveNonce } from "@/utils"

// Connection-error codes indicating the request never reached the node.
// This is `_doPost`'s definitely-unsent set. HTTP 5xx is absent because the
// server did answer, so the broadcast may have landed. ECONNRESET and
// ETIMEDOUT are absent for the same reason: the bytes may already have
// reached the node, and treating them as "never sent" lets a retry spend
// the same funds again under a new nonce.
const NO_SERVER_CONTACT_CODES = new Set([
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN",
])

type BroadcastDelivery = "accepted" | "refused" | "unsent" | "unknown"

/** A 4xx the node answered, other than 408 (which may have been processed). */
function isDefinitiveClientRefusal(status: unknown): boolean {
    return (
        typeof status === "number" &&
        status >= 400 &&
        status < 500 &&
        status !== 408
    )
}

/**
 * The transport code on `error` itself, or on `error.cause` when `error` is
 * a TransportError / BroadcastOutcomeUnknownError wrapping an AxiosError.
 */
function transportCode(error: unknown): string | undefined {
    if (!error || typeof error !== "object") return undefined
    const own = (error as { code?: unknown }).code
    if (typeof own === "string" && own.length > 0) return own
    const cause = (error as { cause?: unknown }).cause
    if (!cause || typeof cause !== "object") return undefined
    const nested = (cause as { code?: unknown }).code
    return typeof nested === "string" && nested.length > 0 ? nested : undefined
}

function transportStatus(error: unknown): number | undefined {
    if (!error || typeof error !== "object") return undefined
    const own = (error as { response?: { status?: unknown } }).response?.status
    if (typeof own === "number") return own
    const cause = (error as { cause?: { response?: { status?: unknown } } })
        .cause
    const nested = cause?.response?.status
    return typeof nested === "number" ? nested : undefined
}

function classifyBroadcast(res: unknown): BroadcastDelivery {
    if (!res || typeof res !== "object") return "unknown"
    const result = (res as { result?: unknown }).result
    if (result === 200) return "accepted"
    if (isDefinitiveClientRefusal(result)) return "refused"
    const error = (res as { response?: unknown }).response
    const status = transportStatus(error)
    if (isDefinitiveClientRefusal(status)) return "refused"
    const code = transportCode(error)
    if (
        typeof status !== "number" &&
        code !== undefined &&
        NO_SERVER_CONTACT_CODES.has(code)
    ) {
        return "unsent"
    }
    return "unknown"
}

function isTransportFailureEnvelope(res: unknown): boolean {
    return (
        !!res &&
        typeof res === "object" &&
        (res as { result?: unknown }).result === 500 &&
        "require_reply" in (res as object)
    )
}

function broadcastDetail(res: { response?: unknown; extra?: unknown }): string {
    const from = (value: unknown): string | null => {
        if (typeof value === "string" && value.trim()) return value
        if (value instanceof Error && value.message.trim()) return value.message
        if (value && typeof value === "object") {
            const record = value as { message?: unknown; error?: unknown }
            if (typeof record.error === "string" && record.error.trim()) {
                return record.error
            }
            if (typeof record.message === "string" && record.message.trim()) {
                return record.message
            }
        }
        return null
    }
    return from(res?.extra) ?? from(res?.response) ?? "Unknown error"
}

/**
 * Tell the auto-nonce sequencer what this broadcast did with the nonce it
 * issued. An unknown delivery, including a lost ack or a connection reset,
 * stays outstanding so the next reservation repeats that nonce. Only a
 * definitive 4xx refusal gives the nonce back.
 */
function accountBroadcast(
    validationData: RPCResponseWithValidityData,
    demos: Demos,
    delivery: BroadcastDelivery,
): void {
    const account = (
        demos as Demos & {
            _accountBroadcastNonce?: (
                tx: Transaction | undefined,
                outcome: "accepted" | "unknown" | "refused",
            ) => void
        }
    )._accountBroadcastNonce
    if (typeof account !== "function") return
    account.call(
        demos,
        validationData?.response?.data?.transaction,
        sequencerOutcome(delivery),
    )
}

/** `unsent` stays outstanding. Only a 4xx refusal returns the nonce. */
function sequencerOutcome(
    delivery: BroadcastDelivery,
): "accepted" | "unknown" | "refused" {
    if (delivery === "accepted") return "accepted"
    if (delivery === "refused") return "refused"
    return "unknown"
}

/**
 * Whether the connected network backs validator seats with NFTs. A node that
 * cannot report its forks is treated as without the fork, the same reading
 * `sign()` makes when it decides whether seat txs carry a gas edit.
 */
async function nftValidatorGatingActive(demos: Demos): Promise<boolean> {
    try {
        return isNftValidatorGatingActive(await demos.getNetworkInfo())
    } catch {
        return false
    }
}

/** The proof as the node reads it, or a throw naming the malformed field. */
function checkedNftProof(nft: ValidatorNftProof): ValidatorNftProof {
    if (nft === null || typeof nft !== "object") {
        throw new Error("nft must be an object with mint, owner and proofTx")
    }
    for (const key of ["mint", "owner", "proofTx"] as const) {
        if (!isSolanaBase58(nft[key])) {
            throw new Error(`nft.${key} must be a base58 Solana address or signature`)
        }
    }
    return { mint: nft.mint, owner: nft.owner, proofTx: nft.proofTx }
}

export const DemosTransactions = {
    // REVIEW All this part
    // NOTE A courtesy to get a skeleton of transactions
    empty: function () {
        return structuredClone(skeletons.transaction)
    },
    // NOTE Building a transaction without signing or hashing it
    prepare: async function (data: any = null) {
        // sourcery skip: inline-immediately-returned-variable
        const thisTx = structuredClone(skeletons.transaction)

        // if (!data.timestamp) data.timestamp = Date.now()
        // Assigning the transaction data to our object
        if (data) thisTx.content.data = data
        return thisTx
    },
    /**
     * Create a signed DEMOS transaction to send native tokens to a given address.
     *
     * P4 dual-input:
     *  - `bigint`: OS amount (preferred — 1 DEM = 10^9 OS).
     *  - `number`: DEM amount (legacy, deprecated). Auto-converted to OS.
     *
     * Internal carrier in `tx.content.amount` is bigint OS; the
     * serializerGate (run from `demos.sign`) emits the right wire shape
     * per the connected node's fork status.
     *
     * @param to - The reciever
     * @param amount - DEM `number` (legacy) or OS `bigint`.
     * @param demos - The demos instance (for getting the address nonce)
     *
     * @returns The signed transaction.
     */
    async pay(
        to: string,
        amount: number | bigint,
        demos: Demos,
        options?: { nonce?: number },
    ) {
        required(demos.keypair, "Wallet not connected")

        let tx = DemosTransactions.empty()

        const { publicKey } = await demos.crypto.getIdentity("ed25519")
        const publicKeyHex = uint8ArrayToHex(publicKey as Uint8Array)
        const nonce = await resolveNonce(
            options?.nonce,
            () => demos.getAddressNonce(publicKeyHex),
            demos._nonceReserver(publicKeyHex),
        )

        if (typeof amount === "bigint" && amount < 0n) {
            throw new Error(
                `[DemosTransactions.pay] amountOs must be non-negative, got ${amount}`,
            )
        }
        const amountOs: bigint =
            typeof amount === "bigint"
                ? amount
                : DemosTransactions._demNumberToOsBigint(amount)

        // Sub-DEM precision guard. Demos.pay already runs this before
        // delegating, but DemosTransactions.pay is also a public entry
        // point (callers can import it directly). Run the same guard so
        // every path that reaches the wire is symmetric — without this,
        // a direct caller could submit a sub-DEM bigint to a pre-fork
        // node and silently truncate via `wireAmount` below.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (demos as any)._assertAmountAcceptableOnTargetNode(amountOs)

        // Resolve the fork status now so we can emit the correct wire
        // shape into `tx.content.data` — the node's serializer does not
        // walk `data`, so the construction site is the source of truth
        // for the bytes inside it. `_isPostForkCached` is private; we
        // reach in via `any` because P4 internals haven't been promoted
        // to the public surface.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const isPostFork: boolean = await (demos as any)._isPostForkCached()
        const wireAmount: number | string = isPostFork
            ? amountOs.toString()
            : Number(amountOs / OS_PER_DEM)

        tx.content.to = to
        tx.content.nonce = nonce
        // Internal carrier on `content.amount` is bigint OS — the
        // serializerGate normalises it at hash time.
        tx.content.amount = amountOs as unknown as number | string
        tx.content.type = "native"
        tx.content.timestamp = Date.now()
        tx.content.data = [
            "native",
            {
                nativeOperation: "send",
                // The serializer doesn't walk `data`, so emit the
                // wire shape directly. INativeSend.args[1] was widened
                // in commit 1 to accept OS string alongside DEM number.
                args: [to, wireAmount],
            },
        ]

        return await demos.sign(tx)
    },
    /**
     * Create a signed `atomicWork` transaction: one Work whose edits and
     * transfers the node applies all together or not at all.
     *
     * The payload is signed as given; the node regenerates the edits from it
     * and refuses the transaction if they differ from what was shipped.
     * Transfer amounts are OS, as decimal strings.
     *
     * ⚠️ Only signs — broadcast with `demos.confirm` + `demos.broadcast`.
     */
    async atomicWork(
        payload: AtomicWorkPayload,
        demos: Demos,
        options?: { nonce?: number },
    ) {
        required(demos.keypair, "Wallet not connected")

        // The pre-fork wire format rewrites every edit amount as a DEM number,
        // while the node regenerates the transfer edits with the OS strings
        // in the payload, so the edits would never match (and sub-DEM
        // amounts would be truncated). A Work is post-fork only.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (!(await (demos as any)._isPostForkCached())) {
            throw new Error(
                "[DemosTransactions] atomicWork needs a node past the osDenomination fork",
            )
        }

        const tx = DemosTransactions.empty()
        const { publicKey } = await demos.crypto.getIdentity("ed25519")
        const publicKeyHex = uint8ArrayToHex(publicKey as Uint8Array)
        const nonce = await resolveNonce(
            options?.nonce,
            () => demos.getAddressNonce(publicKeyHex),
            demos._nonceReserver(publicKeyHex),
        )

        tx.content.to = publicKeyHex.startsWith("0x") ? publicKeyHex : "0x" + publicKeyHex
        tx.content.nonce = nonce
        tx.content.amount = 0
        tx.content.type = "atomicWork"
        tx.content.timestamp = Date.now()
        // Recipients are signed lowercase: the node keys accounts by the
        // exact string and regenerates the credits from this payload, so a
        // recipient in upper case would be paid into an account no wallet
        // owns. Anything that is not a string is left for GCRGeneration to
        // refuse.
        const signed: AtomicWorkPayload = Array.isArray(payload.transfers)
            ? {
                  ...payload,
                  transfers: payload.transfers.map(t =>
                      typeof t?.to === "string"
                          ? { ...t, to: normalizeHexAddress(t.to) }
                          : t,
                  ),
              }
            : payload
        tx.content.data = ["atomicWork", signed]

        return await demos.sign(tx)
    },
    /**
     * Convert a legacy DEM `number` input to an OS `bigint` for internal
     * carrying. Only whole-DEM `number` inputs are accepted on this
     * legacy path — fractional DEM is rejected with a clear error
     * directing callers to the bigint OS path (`denomination.demToOs`).
     *
     * Rationale: silently flooring (the previous behaviour) discarded up
     * to ~10^9 OS per call without warning. The migration period
     * tolerates legacy `number` callers, but only at exact DEM
     * granularity — anything sub-DEM must come in as `bigint` so the
     * caller has explicitly opted into OS arithmetic.
     *
     * @internal
     */
    _demNumberToOsBigint(amountDem: number): bigint {
        if (!Number.isFinite(amountDem) || amountDem < 0) {
            throw new Error(
                `[DemosTransactions] amount must be a non-negative finite number or bigint, got ${amountDem}`,
            )
        }
        if (!Number.isInteger(amountDem)) {
            throw new Error(
                `[DemosTransactions] fractional DEM not supported on the number path (got ${amountDem}); pass a bigint OS amount via denomination.demToOs("${amountDem}") instead`,
            )
        }
        return BigInt(amountDem) * OS_PER_DEM
    },
    /**
     * Create a signed DEMOS transaction to send native tokens to a given address.
     *
     * Alias of {@link pay}. Same dual-input semantics — `bigint` OS
     * preferred, `number` DEM accepted as the deprecated path.
     *
     * @param to - The reciever
     * @param amount - DEM `number` (legacy) or OS `bigint`.
     * @param demos - The demos instance (for getting the address nonce)
     *
     * @returns The signed transaction.
     */
    transfer(
        to: string,
        amount: number | bigint,
        demos: Demos,
        options?: { nonce?: number },
    ) {
        return DemosTransactions.pay(to, amount, demos, options)
    },
    // NOTE Signing a transaction after hashing it
    /**
     * Signs a transaction after hashing its content.
     *
     * @deprecated Use demos.sign(tx) instead
     *
     * This path has no `Demos` instance and so cannot ask the node anything:
     * it assumes the pre-fork wire shape, and unless `chainId` is passed it
     * signs the legacy bare-hash preimage. A node that has activated
     * `signatureDomain` verifies `demos-tx:v1:<chainId>:<hash>` instead and
     * rejects what this produces. Callers who cannot move to `demos.sign(tx)`
     * yet should read the chain id from `getNetworkInfo` and pass it here
     * once the fork is active on their target network.
     *
     * @param raw_tx - The transaction to be signed.
     * @param keypair - The keypair to use for signing.
     * @param options.algorithm - The algorithm related to the keypair.
     * @param options.chainId - The network id to bind the signature to. Omit
     *   for the legacy preimage, which only pre-fork nodes accept.
     * @param options.referenceBlock - The current chain height, from
     *   `getLastBlockNumber`. Required: this signer cannot read it, and the
     *   node refuses a transaction signed without one.
     * @returns A Promise that resolves to the signed transaction.
     */
    sign: async function (
        raw_tx: Transaction,
        keypair: IKeyPair,
        options: {
            algorithm: SigningAlgorithm
            chainId?: number
            referenceBlock: number
        },
    ): Promise<Transaction> {
        required(keypair, "Private key not provided")

        const referenceBlock = options?.referenceBlock
        if (!Number.isSafeInteger(referenceBlock) || referenceBlock < 0) {
            throw new Error(
                "sign: options.referenceBlock must be the current chain height",
            )
        }
        raw_tx.content.reference_block = referenceBlock

        if (!options.algorithm) {
            options = { ...options, algorithm: "ed25519" }
        }

        // REVIEW If for some reason the tx timestamp is not set, we set it to the current time
        if (!raw_tx.content.timestamp || raw_tx.content.timestamp === 0) {
            raw_tx.content.timestamp = Date.now()
        }

        // Set the public key in the transaction
        raw_tx.content.from = uint8ArrayToHex(keypair.publicKey as Uint8Array)

        // REVIEW Generate the GCREdit in the client (will be compared on the node)
        // NOTE They are created without the tx hash, which is added in the node
        raw_tx.content.gcr_edits = await GCRGeneration.generate(raw_tx)

        // Hash the content of the transaction.
        // P4 commit 2: route through the dual-format serializerGate. This
        // deprecated signer has no `Demos` instance available so it
        // cannot consult cached fork status — defaults to pre-fork
        // (legacy wire). Callers that need post-fork compatibility should
        // use `demos.sign(tx)`, which threads the cached fork status from
        // `getNetworkInfo`.
        const serialized = serializeTransactionContent(raw_tx.content, false)
        raw_tx.hash = await sha256(serialized)
        // Normalise content to the wire shape the hash committed to so
        // downstream JSON.stringify (axios body serialisation) does not
        // see internal bigint carriers and so the broadcast bytes match
        // the bytes we just signed. See the equivalent block in
        // `Demos.sign` for the full rationale (myc#13).
        raw_tx.content = JSON.parse(serialized) as Transaction["content"]
        // Built through the shared helper so these bytes cannot drift from
        // the ones `Demos.sign` and the node produce.
        const signedBytes = new TextDecoder().decode(
            txSignaturePreimage(
                raw_tx.hash,
                options.chainId ?? 0,
                typeof options.chainId === "number",
            ),
        )
        raw_tx.signature = await DemosTransactions.signWithAlgorithm(
            signedBytes,
            keypair,
            { algorithm: options.algorithm },
        )

        return raw_tx // Return the hashed and signed transaction
    },

    /**
     * Signs a message with a given algorithm.
     *
     * @param data - The message to sign.
     * @param keypair - The keypair to use for signing.
     * @param options.algorithm - The algorithm related to the keypair.
     * @returns A Promise that resolves to the signed message.
     */
    signWithAlgorithm: async function (
        data: string,
        keypair: IKeyPair,
        options: { algorithm: SigningAlgorithm },
    ): Promise<{
        type: SigningAlgorithm
        data: string
    }> {
        required(keypair, "Private key not provided")
        required(options && options.algorithm, "Algorithm not provided")

        if (options.algorithm === "ed25519") {
            const signature = Cryptography.sign(data, keypair.privateKey)

            return {
                type: "ed25519",
                data: uint8ArrayToHex(signature),
            }
        }

        const enigma = new Enigma()

        if (options.algorithm === "falcon") {
            const signature = await enigma.sign_falcon(data, keypair as any)

            return {
                type: "falcon",
                data: uint8ArrayToHex(signature),
            }
        }

        if (options.algorithm === "ml-dsa") {
            const buff = new TextEncoder().encode(data)
            const signature = await enigma.sign_ml_dsa(buff, keypair)

            return {
                type: "ml-dsa",
                data: uint8ArrayToHex(signature),
            }
        }

        throw new Error("Unsupported algorithm: " + options.algorithm)
    },
    // NOTE Sending a transaction after signing it
    /**
     * Confirms a transaction.
     *
     * @param transaction - The transaction to confirm
     * @returns The validity data of the transaction containing the gas information.
     */
    confirm: async function (transaction: Transaction, demos: Demos) {
        const response = (await demos.call(
            "execute",
            "",
            transaction,
            "confirmTx",
        )) as RPCResponseWithValidityData
        // If the tx is not valid, we notify the user
        if (!response.response.data.valid) {
            throw new Error(
                "[Confirm] Transaction is not valid: " +
                response.response.data.message,
            )
        }

        return response
    },
    /**
     * Broadcasts a transaction for execution with one submission attempt.
     * If the acknowledgement is lost, the response envelope contains a
     * BroadcastOutcomeUnknownError. Look up its txHash before submitting
     * another transaction. Browser broadcasts require fetch so the SDK can
     * prevent a redirect from submitting the transaction again.
     *
     * @param validationData - The validity data of the transaction
     * @param demos - The demos instance
     *
     * @returns The response from the node
     */
    broadcast: async function (
        validationData: RPCResponseWithValidityData,
        demos: Demos,
    ) {
        // If the tx is not valid, we don't broadcast it
        if (!validationData.response.data.valid) {
            throw new Error(
                "[Broadcast] Transaction is not valid: " +
                validationData.response.data.message,
            )
        }
        // REVIEW Resign the Transaction hash as it has been recalculated in the node
        //let tx = validationData.response.data.transaction
        //let signedTx = await DemosTransactions.sign(tx, keypair)
        // Add the signature to the validityData
        // ! Problem: we are tampering the ValidityData, so the tx will fail miserably (see validateTransaction.ts -> signValidityData)
        // See prepare(data) for a possible solution
        //validationData.response.data.transaction = signedTx

        const res = await demos.call(
            "execute",
            "",
            validationData,
            "broadcastTx",
        )

        // Account before parsing. A lost ack comes back as an Error object
        // on `response` (result 500), and a 4xx comes back as `result`.
        // Neither is a confirmed send. Callers that only look at the return
        // value must check `result === 200`.
        accountBroadcast(validationData, demos, classifyBroadcast(res))

        if (typeof res?.response === "string") {
            try {
                return {
                    ...res,
                    response: JSON.parse(res.response) as unknown,
                }
            } catch {
                return res
            }
        }
        return res
    },

    /**
     * Broadcast a confirmed transaction and wait for inclusion.
     *
     * Polls the node's `getTransactionStatus` RPC until the tx is observed
     * `included` or `failed`, or until `opts.timeoutMs` elapses (default 60s).
     *
     * Use this when you want a single call with a deterministic outcome.
     * Use plain `broadcast()` when you want to handle async confirmation
     * yourself.
     *
     * On timeout, throws `BroadcastTimeoutError` carrying the tx hash,
     * the last observed state, and the elapsed time so the caller can
     * resume polling.
     *
     * When `opts.failFastOnBroadcastError` is true, also throws
     * `BroadcastFailedError` synchronously when the broadcast itself never
     * reached the node (ECONNREFUSED, ENOTFOUND, EAI_AGAIN). HTTP 5xx,
     * ECONNRESET and ETIMEDOUT are not fail-fast cases: the node may already
     * have the transaction, so polling runs. A definitive 4xx refusal throws
     * before polling, because that transaction will not be included.
     *
     * @param validationData - The validity data of the transaction (from `confirm`)
     * @param demos - The demos instance
     * @param opts.timeoutMs - Total time to wait for inclusion. Defaults to 60_000.
     * @param opts.pollIntervalMs - Delay between status polls. Defaults to 500.
     * @param opts.failFastOnBroadcastError - If true, throw `BroadcastFailedError`
     *   immediately when the broadcast never reached the node (ECONNREFUSED,
     *   ENOTFOUND, EAI_AGAIN). ECONNRESET and ETIMEDOUT stay unknown and are
     *   polled. Defaults to false.
     * @param opts.waitForResultCommitment - If true, keep polling past
     *   `included`/`failed` until the node reports `resultCommittedInBlock`
     *   (the block committing the result, which `getTransactionProof` can then
     *   prove); the returned status is then the node's full answer. A terminal
     *   status without the field means no block commits this result (before
     *   the finalityProofs fork, or an older node) and is returned as it is.
     *   The commitment wait stops at `timeoutMs`: if no commitment has
     *   arrived by then, it throws `BroadcastTimeoutError` with the terminal
     *   state as `lastSeenState`. Defaults to false.
     *
     * @returns The transaction hash, the original broadcast response, and the
     *   terminal status. The hash is the node-recalculated one the status polls
     *   ran against, so it is the identifier an explorer or a later
     *   `getTransactionStatus` call will resolve.
     */
    broadcastAndWait: async function (
        validationData: RPCResponseWithValidityData,
        demos: Demos,
        opts?: {
            timeoutMs?: number
            pollIntervalMs?: number
            failFastOnBroadcastError?: boolean
            waitForResultCommitment?: boolean
        },
    ): Promise<{
        hash: string
        broadcast: RPCResponse
        status: Omit<TransactionStatus, "state"> & {
            state: "included" | "failed"
        }
    }> {
        const timeout = opts?.timeoutMs ?? 60_000
        const pollInterval = opts?.pollIntervalMs ?? 500
        const failFast = opts?.failFastOnBroadcastError ?? false
        const waitForCommitment = opts?.waitForResultCommitment ?? false

        // Extract the tx hash from the validity data before broadcasting so
        // we can include it in any timeout error.
        const txHash = validationData?.response?.data?.transaction?.hash
        required(txHash, "Could not find transaction hash on validationData")

        // 1. Broadcast first - reuses existing semantics so any failure here
        //    surfaces exactly the same way as a plain broadcast() call.
        //    `broadcast` records the nonce outcome: a 4xx is released, and
        //    anything else that is not a 200 stays outstanding.
        const broadcastRes = await DemosTransactions.broadcast(
            validationData,
            demos,
        )
        const delivery = classifyBroadcast(broadcastRes)

        // The node refused this transaction. It will not be included, so
        // polling would only end as a timeout and look like an unknown
        // outcome. The nonce was released inside `broadcast`.
        if (delivery === "refused") {
            throw new Error(
                `[Broadcast] node refused the transaction (txHash=${txHash}): ${broadcastDetail(broadcastRes)}`,
            )
        }

        // 1a. (Opt-in) If the broadcast never reached the node, surface that
        //     immediately rather than waiting out the full timeout. The
        //     back-compat envelope from `demos.call` is
        //     { result: 500, response: <error>, require_reply, ... }.
        //     The code may sit on the error or on error.cause (TransportError
        //     wraps the AxiosError). ECONNRESET and ETIMEDOUT are not in
        //     this set: `_doPost` treats them as an unknown outcome.
        if (
            failFast &&
            isTransportFailureEnvelope(broadcastRes) &&
            delivery === "unsent"
        ) {
            // The nonce stays outstanding. `broadcast` already recorded the
            // miss as unknown, so a retry repeats it instead of taking the
            // next one. Only a 4xx refusal releases a nonce.
            throw new BroadcastFailedError({
                txHash,
                cause: (broadcastRes as { response?: unknown }).response,
            })
        }

        const start = Date.now()
        let attempt = 0
        let lastState: string = "unknown"
        // Set once a terminal state arrives without its commitment. From then
        // on no sleep or poll runs past the deadline and no reply is taken
        // after it.
        let awaitedState: string | undefined
        const TIMED_OUT = Symbol("timedOut")

        // 2. Poll until terminal state or timeout. Mirrors KeyServerClient's
        //    pollOAuth pattern: skip the initial sleep on the first attempt
        //    so a tx that lands instantly returns quickly.
        while (Date.now() - start < timeout) {
            attempt++

            if (attempt > 1) {
                const sleep = awaitedState
                    ? Math.min(pollInterval, timeout - (Date.now() - start))
                    : pollInterval
                await new Promise(r => setTimeout(r, sleep))
            }
            const remaining = timeout - (Date.now() - start)
            if (awaitedState && remaining <= 0) break

            // demos.call signature: (method, message, data, extra). The
            // node's rpcDispatch routes by `method`, then
            // manageNodeCall dispatches by `content.message` against
            // handlerRegistry. The previous version passed
            // "getTransactionStatus" as `extra` and an empty string as
            // `message`, so the lookup landed on `handlerRegistry[""]`
            // → "Unknown message" (HTTP 404) on EVERY poll. The SDK
            // then never observed `state` and timed out even though
            // the tx was on chain. Pass the action name as `message`
            // so the handler resolves.
            const ctl = new AbortController()
            const poll = demos.call(
                "nodeCall",
                "getTransactionStatus",
                { hash: txHash },
                ...(awaitedState
                    ? (["", null, null, { signal: ctl.signal }] as const)
                    : ([] as const)),
            )
            let timer: ReturnType<typeof setTimeout> | undefined
            // setTimeout runs a delay past 2^31 - 1 ms at once, so a deadline
            // that far off is left to the clock check below.
            const statusRes =
                awaitedState && remaining < 2 ** 31
                    ? await Promise.race([
                          poll,
                          new Promise<typeof TIMED_OUT>(r => {
                              timer = setTimeout(() => r(TIMED_OUT), remaining)
                          }),
                      ]).finally(() => clearTimeout(timer))
                    : await poll
            if (
                awaitedState &&
                (statusRes === TIMED_OUT || Date.now() - start >= timeout)
            ) {
                ctl.abort() // cancels the read if it is still running
                break
            }

            // `Demos.call("nodeCall", ...)` normally returns the inner
            // `response` payload directly (e.g. `{ state, blockNumber? }`).
            // On a terminal transport failure it returns the back-compat
            // envelope `{ result: 500, response: <error> }`. Tolerate that
            // as a transient hiccup and keep polling - we don't want a
            // single 5xx blip to break the wait.
            const isTransportFailureEnvelope =
                statusRes &&
                typeof statusRes === "object" &&
                "result" in statusRes &&
                (statusRes as any).result === 500 &&
                "require_reply" in statusRes

            if (isTransportFailureEnvelope) {
                continue
            }

            const state: string | undefined =
                statusRes && typeof statusRes === "object"
                    ? (statusRes as any).state
                    : undefined

            if (typeof state === "string") {
                lastState = state
                if (state === "included" || state === "failed") {
                    // The submission did land. Drop the outstanding mark so
                    // the next reservation can move past this nonce.
                    if (delivery === "unknown" || delivery === "unsent") {
                        accountBroadcast(validationData, demos, "accepted")
                    }
                    const full = statusRes as TransactionStatus
                    // null: the committing block is not searched yet.
                    if (
                        !waitForCommitment ||
                        full.resultCommittedInBlock !== null
                    ) {
                        return {
                            hash: txHash,
                            broadcast: broadcastRes,
                            status: waitForCommitment
                                ? { ...full, state }
                                : { state, blockNumber: full.blockNumber },
                        }
                    }
                    awaitedState = state
                }
            }
        }

        // Still unknown. The nonce stays outstanding (recorded by
        // `broadcast`) so a retry repeats it instead of spending again.
        throw new BroadcastTimeoutError({
            txHash,
            lastSeenState: awaitedState ?? lastState,
            elapsedMs: Date.now() - start,
        })
    },

    /**
     * Create a signed DEMOS transaction to store binary data on the blockchain.
     * Data is stored in the sender's account.
     *
     * @param bytes - The binary data to store (will be base64-encoded)
     * @param demos - The demos instance (for getting the address nonce)
     *
     * @returns The signed storage transaction.
     */
    async store(
        bytes: Uint8Array,
        demos: Demos,
        options?: { nonce?: number },
    ) {
        required(demos.keypair, "Wallet not connected")

        let tx = DemosTransactions.empty()

        const { publicKey } = await demos.crypto.getIdentity("ed25519")
        const publicKeyHex = uint8ArrayToHex(publicKey as Uint8Array)
        const nonce = await resolveNonce(
            options?.nonce,
            () => demos.getAddressNonce(publicKeyHex),
            demos._nonceReserver(publicKeyHex),
        )

        // Convert bytes to base64 for JSONB compatibility
        const base64Bytes = Buffer.from(bytes).toString('base64')

        tx.content.to = publicKeyHex // Storage is always to the sender's address
        tx.content.nonce = nonce
        tx.content.amount = 0 // Storage transactions don't transfer native tokens
        tx.content.type = "storage"
        tx.content.timestamp = Date.now()
        tx.content.data = [
            "storage",
            { bytes: base64Bytes },
        ]

        return await demos.sign(tx)
    },
    
    /**
     * Create a signed L2PS hash update transaction for DTR relay to validators.
     * 
     * L2PS hash updates are self-directed transactions that carry consolidated
     * hash information representing multiple L2PS transactions. These transactions
     * are automatically relayed to validators via DTR (Distributed Transaction Routing)
     * to enable consensus on L2PS network activity without exposing transaction content.
     * 
     * @param l2psUid - The unique identifier of the L2PS network
     * @param consolidatedHash - SHA-256 hash representing all L2PS transactions
     * @param transactionCount - Number of transactions included in this hash update
     * @param demos - The demos instance (for getting the address nonce)
     * 
     * @returns The signed L2PS hash update transaction
     * 
     * @example
     * ```typescript
     * const hashUpdateTx = await DemosTransactions.createL2PSHashUpdate(
     *   "l2ps_network_123",
     *   "0x1234567890abcdef...",
     *   5,
     *   demos
     * )
     * ```
     */
    async createL2PSHashUpdate(
        l2psUid: string,
        consolidatedHash: string,
        transactionCount: number,
        demos: Demos,
        options?: { nonce?: number },
    ) {
        required(demos.keypair, "Wallet not connected")
        required(l2psUid, "L2PS UID is required")
        required(consolidatedHash, "Consolidated hash is required")
        required(transactionCount >= 0, "Transaction count must be non-negative")

        let tx = DemosTransactions.empty()

        const { publicKey } = await demos.crypto.getIdentity("ed25519")
        const publicKeyHex = uint8ArrayToHex(publicKey as Uint8Array)
        const nonce = await resolveNonce(
            options?.nonce,
            () => demos.getAddressNonce(publicKeyHex),
            demos._nonceReserver(publicKeyHex),
        )

        // Self-directed transaction (from = to) triggers DTR routing
        tx.content.to = publicKeyHex
        tx.content.nonce = nonce
        tx.content.amount = 0 // No tokens transferred in hash updates
        tx.content.type = "l2ps_hash_update"
        tx.content.timestamp = Date.now()
        tx.content.data = [
            "l2ps_hash_update",
            {
                l2ps_uid: l2psUid,
                consolidated_hash: consolidatedHash,
                transaction_count: transactionCount,
                timestamp: Date.now()
            } as L2PSHashPayload
        ]

        return await demos.sign(tx)
    },

    // NOTE Subnet transactions methods are imported and exposed in demos.ts from the l2ps.ts file.

    // SECTION Validator staking (Phase 0 — upgradable_network track)

    /**
     * Create a signed `validatorStake` transaction. Used both for initial
     * validator registration and to top up an existing stake.
     *
     * Without `nftValidatorGating` a seat is bonded DEM: `amount` must be
     * positive and no NFT proof is accepted. Under the fork a seat is backed by
     * a Solana node NFT: `amount` must be "0", and the stake that creates the
     * validator carries `options.nft`.
     *
     * @param amount - Stake amount in base-unit DEMOS, encoded as a bigint string.
     * @param connectionUrl - Validator's public endpoint (required on first stake;
     *                        subsequent top-ups may overwrite it).
     * @param demos - The demos instance (for nonce + signing).
     * @param options.nft - NFT proof, required on the stake that creates the
     *                      validator under `nftValidatorGating`, omitted otherwise.
     */
    async stake(
        amount: string,
        connectionUrl: string,
        demos: Demos,
        options?: { nonce?: number; nft?: ValidatorNftProof },
    ) {
        required(demos.keypair, "Wallet not connected")
        required(amount, "Stake amount is required")
        if (typeof amount !== "string" || !/^\d+$/.test(amount)) {
            throw new Error(
                "Invalid stake amount: expected a non-negative bigint-encoded string",
            )
        }
        const nftGating = await nftValidatorGatingActive(demos)
        if (nftGating) {
            if (BigInt(amount) !== 0n) {
                throw new Error(
                    "Stake amount must be 0 on this network (nftValidatorGating): a seat is backed by its NFT, not by DEM",
                )
            }
        } else {
            if (options?.nft !== undefined) {
                throw new Error(
                    "This network does not back validator seats with NFTs (nftValidatorGating is not active); stake DEM without an nft proof",
                )
            }
            if (BigInt(amount) <= 0n) {
                throw new Error("Stake amount must be greater than 0")
            }
        }
        required(connectionUrl, "Connection URL is required")
        try {
            new URL(connectionUrl)
        } catch {
            throw new Error(
                "Invalid connectionUrl: expected an absolute URL (e.g. https://node.example)",
            )
        }
        const nft =
            options?.nft !== undefined ? checkedNftProof(options.nft) : undefined

        const tx = DemosTransactions.empty()
        const { publicKey } = await demos.crypto.getIdentity("ed25519")
        const publicKeyHex = uint8ArrayToHex(publicKey as Uint8Array)
        const nonce = await resolveNonce(
            options?.nonce,
            () => demos.getAddressNonce(publicKeyHex),
            demos._nonceReserver(publicKeyHex),
        )

        // Staking txs are reflexive — the sender operates on their own
        // validator record. `to` must still pass sign()'s 0x64-hex check.
        tx.content.to = publicKeyHex
        tx.content.nonce = nonce
        tx.content.amount = 0
        tx.content.type = "validatorStake"
        tx.content.timestamp = Date.now()
        const payload: ValidatorStakePayload = { amount, connectionUrl }
        if (nft !== undefined) payload.nft = nft
        tx.content.data = ["validatorStake", payload]

        return await demos.sign(tx)
    },

    /**
     * Create a signed `validatorChallenge` transaction (`nftValidatorGating`
     * only). Any account may submit one; the network evicts `validator` when
     * `evidenceTx` is a finalized Solana transfer that moved its NFT out of the
     * recorded wallet, and only while the seat still rests on `proofTx`.
     */
    async challengeValidator(
        validator: string,
        evidenceTx: string,
        proofTx: string,
        demos: Demos,
        options?: { nonce?: number },
    ) {
        required(demos.keypair, "Wallet not connected")
        if (typeof validator !== "string" || !/^(0x)?[0-9a-fA-F]{64}$/.test(validator)) {
            throw new Error("Validator address must be a 32-byte ed25519 hex address")
        }
        if (!isSolanaBase58(evidenceTx)) {
            throw new Error("evidenceTx must be a base58 Solana transaction signature")
        }
        if (!isSolanaBase58(proofTx)) {
            throw new Error("proofTx must be a base58 Solana transaction signature")
        }
        if (!(await nftValidatorGatingActive(demos))) {
            throw new Error(
                "validatorChallenge needs nftValidatorGating active on the network; this network refuses the transaction type",
            )
        }
        // The node keys validators by lowercase 0x hex and reads the payload
        // address lowercased, so the evict edit must name the same spelling.
        const target = normalizeHexAddress(validator)

        const tx = DemosTransactions.empty()
        const { publicKey } = await demos.crypto.getIdentity("ed25519")
        const publicKeyHex = uint8ArrayToHex(publicKey as Uint8Array)
        const nonce = await resolveNonce(
            options?.nonce,
            () => demos.getAddressNonce(publicKeyHex),
            demos._nonceReserver(publicKeyHex),
        )

        tx.content.to = target
        tx.content.nonce = nonce
        tx.content.amount = 0
        tx.content.type = "validatorChallenge"
        tx.content.timestamp = Date.now()
        tx.content.data = [
            "validatorChallenge",
            { validator: target, evidenceTx, proofTx },
        ]

        return await demos.sign(tx)
    },

    /**
     * Create a signed `validatorUnstake` transaction. Arms the unstake lock
     * period; after `UNSTAKE_LOCK_BLOCKS` have elapsed the validator may call
     * `validatorExit`.
     */
    async unstake(demos: Demos, options?: { nonce?: number }) {
        required(demos.keypair, "Wallet not connected")

        const tx = DemosTransactions.empty()
        const { publicKey } = await demos.crypto.getIdentity("ed25519")
        const publicKeyHex = uint8ArrayToHex(publicKey as Uint8Array)
        const nonce = await resolveNonce(
            options?.nonce,
            () => demos.getAddressNonce(publicKeyHex),
            demos._nonceReserver(publicKeyHex),
        )

        tx.content.to = publicKeyHex
        tx.content.nonce = nonce
        tx.content.amount = 0
        tx.content.type = "validatorUnstake"
        tx.content.timestamp = Date.now()
        tx.content.data = ["validatorUnstake", {}]

        return await demos.sign(tx)
    },

    /**
     * Create a signed `validatorExit` transaction. Only accepted by the
     * network once `unstake_available_at <= currentBlock`.
     */
    async validatorExit(demos: Demos, options?: { nonce?: number }) {
        required(demos.keypair, "Wallet not connected")

        const tx = DemosTransactions.empty()
        const { publicKey } = await demos.crypto.getIdentity("ed25519")
        const publicKeyHex = uint8ArrayToHex(publicKey as Uint8Array)
        const nonce = await resolveNonce(
            options?.nonce,
            () => demos.getAddressNonce(publicKeyHex),
            demos._nonceReserver(publicKeyHex),
        )

        tx.content.to = publicKeyHex
        tx.content.nonce = nonce
        tx.content.amount = 0
        tx.content.type = "validatorExit"
        tx.content.timestamp = Date.now()
        tx.content.data = ["validatorExit", {}]

        return await demos.sign(tx)
    },

    // SECTION Stackable-genesis governance (Phase 1 — upgradable_network track)

    /**
     * Create a signed `networkUpgrade` proposal transaction.
     *
     * Only active validators may propose. The node rejects proposals whose
     * `proposedParameters` violate safety bounds (≤50% change, absolute
     * floor/ceiling) or overlap keys with other pending/activating proposals.
     *
     * @param params.proposalId - UUID. Also used as lexicographic activation-order tiebreaker.
     * @param params.proposedParameters - Subset of NetworkParameters to change.
     * @param params.rationale - Human-readable reason, ≤1024 bytes.
     * @param params.effectiveAtBlock - Activation block. Must be ≥ tallyBlock + grace period.
     */
    async proposeNetworkUpgrade(
        params: {
            proposalId: string
            proposedParameters: Partial<NetworkParameters>
            rationale: string
            effectiveAtBlock: number
        },
        demos: Demos,
        options?: { nonce?: number },
    ) {
        required(demos.keypair, "Wallet not connected")
        const trimmedProposalId = params?.proposalId?.trim()
        required(trimmedProposalId, "proposalId is required")
        required(
            params?.rationale != null && typeof params.rationale === "string",
            "rationale is required (use empty string if none)",
        )
        if (
            typeof params?.effectiveAtBlock !== "number" ||
            !Number.isInteger(params.effectiveAtBlock) ||
            params.effectiveAtBlock < 0
        ) {
            throw new Error(
                "effectiveAtBlock must be a non-negative integer block number",
            )
        }
        if (
            !params?.proposedParameters ||
            typeof params.proposedParameters !== "object" ||
            Array.isArray(params.proposedParameters)
        ) {
            throw new Error(
                "proposedParameters must be a non-empty plain object",
            )
        }
        // Drop undefined-valued keys before counting + signing — JSON.stringify
        // would silently strip them, so a tx with only-undefined values would
        // sign as `{}` and get rejected at the node.
        // Preserves Partial<NetworkParameters> typing for downstream consumers.
        const cleanedParams = Object.fromEntries(
            Object.entries(params.proposedParameters)
                .filter(([, v]) => v !== undefined)
        ) as Partial<NetworkParameters>
        if (Object.keys(cleanedParams).length === 0) {
            throw new Error(
                "proposedParameters must contain at least one defined value",
            )
        }

        const tx = DemosTransactions.empty()
        const { publicKey } = await demos.crypto.getIdentity("ed25519")
        const publicKeyHex = uint8ArrayToHex(publicKey as Uint8Array)
        const nonce = await resolveNonce(
            options?.nonce,
            () => demos.getAddressNonce(publicKeyHex),
            demos._nonceReserver(publicKeyHex),
        )

        tx.content.to = publicKeyHex
        tx.content.nonce = nonce
        tx.content.amount = 0
        tx.content.type = "networkUpgrade"
        tx.content.timestamp = Date.now()
        // Sign the trimmed/cleaned values — keep the wire format consistent
        // with what the validation guards above accepted.
        tx.content.data = [
            "networkUpgrade",
            {
                proposalId: trimmedProposalId,
                proposedParameters: cleanedParams,
                rationale: params.rationale,
                effectiveAtBlock: params.effectiveAtBlock,
            },
        ]

        return await demos.sign(tx)
    },

    /**
     * Create a signed `networkUpgradeVote` transaction.
     *
     * The voter must be in the validator snapshot taken at the proposal's
     * confirmation block, and may cast exactly one vote per proposal (final,
     * non-revocable).
     */
    async voteOnUpgrade(
        proposalId: string,
        approve: boolean,
        demos: Demos,
        options?: { nonce?: number },
    ) {
        required(demos.keypair, "Wallet not connected")
        const trimmedProposalId = proposalId?.trim()
        required(trimmedProposalId, "proposalId is required")
        if (typeof approve !== "boolean") {
            throw new Error("approve must be a boolean (true=yes, false=no)")
        }

        const tx = DemosTransactions.empty()
        const { publicKey } = await demos.crypto.getIdentity("ed25519")
        const publicKeyHex = uint8ArrayToHex(publicKey as Uint8Array)
        const nonce = await resolveNonce(
            options?.nonce,
            () => demos.getAddressNonce(publicKeyHex),
            demos._nonceReserver(publicKeyHex),
        )

        tx.content.to = publicKeyHex
        tx.content.nonce = nonce
        tx.content.amount = 0
        tx.content.type = "networkUpgradeVote"
        tx.content.timestamp = Date.now()
        tx.content.data = [
            "networkUpgradeVote",
            { proposalId: trimmedProposalId, approve },
        ]

        return await demos.sign(tx)
    },
}
