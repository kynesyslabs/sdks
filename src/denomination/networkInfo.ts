/**
 * Fork-detection types and the sub-DEM precision error.
 *
 * Shape mirrors the node's `libs/network/handlers/forkHandlers.ts`
 * response — this is the wire contract for the `getNetworkInfo`
 * `nodeCall`. Wrapping the per-fork status under `forks.<name>` makes
 * adding a future fork a strictly additive change.
 *
 * @module denomination/networkInfo
 */

// REVIEW: P4 commit 3 — wire-format types for fork detection. Kept
// alongside the denomination module so the SDK has a single co-located
// source of truth for everything that reads OS-vs-DEM semantics.

/** Per-fork status entry. */
export interface ForkStatus {
    /**
     * Configured activation height for the fork. `null` means the fork
     * is configured but unscheduled (the SDK should treat this as
     * "fork will not activate during this RPC's lifetime").
     */
    activationHeight: number | null
    /**
     * Whether the fork's rules are currently active on the node.
     * Computed by the canonical `isForkActive` gate node-side; the SDK
     * uses this directly without recomputing.
     */
    activated: boolean
    /**
     * In-memory cache of the latest block height the node has
     * processed. Lets clients do their own near-fork detection without
     * an extra `getLastBlockNumber` call.
     */
    currentHeight: number
}

/**
 * Response shape for the `getNetworkInfo` `nodeCall`.
 *
 * The SDK only consults `forks.osDenomination.activated` for serializer
 * routing; the rest of the payload is exposed for callers that want to
 * surface near-fork warnings to their users.
 */
export interface NetworkInfo {
    forks: {
        osDenomination: ForkStatus
        /**
         * Transaction signatures cover `demos-tx:v1:<chainId>:<hash>` once
         * active, instead of the bare hash. Optional: a node older than the
         * fork does not report it, and the SDK then keeps signing the legacy
         * preimage.
         */
        signatureDomain?: ForkStatus
        /**
         * Nodes refuse TLSNotary identity links they cannot verify. Optional
         * like every fork added after the field was introduced.
         */
        tlsnProofEnforcement?: ForkStatus
        /**
         * Nodes verify TLSNotary presentations against the notary keys of
         * the fork payload, so TLSN identity links and stored proofs are
         * accepted again, bound to their sender.
         */
        tlsnVerified?: ForkStatus
        /**
         * Nodes link GitHub, Discord and Twitter accounts through TLSNotary
         * only and refuse the web2 proof-URL path for them.
         */
        keylessWeb2Identity?: ForkStatus
        /**
         * Validator seats are backed by a Solana node NFT instead of bonded
         * DEM: a stake carries amount 0 and an NFT proof, seat transactions
         * pay no gas, and `validatorChallenge` evicts a seat whose NFT moved.
         */
        nftValidatorGating?: ForkStatus
        /**
         * Every transaction ships the fee the network charges, and nodes
         * refuse any other fee.
         */
        gasFeeSeparation?: ForkStatus
    }
    /**
     * Network identity from the node's genesis. Bound into the signature
     * preimage once `signatureDomain` is active, which is what stops a
     * transaction signed for one network from replaying on another.
     */
    chainId?: number | null
}

/**
 * Thrown by `Demos.transfer` (and friends) when a caller passes an OS
 * amount with sub-DEM precision against a node that has not yet
 * activated the `osDenomination` fork. The pre-fork wire shape is a JS
 * `number` in DEM, which cannot represent sub-DEM precision; sending
 * the transaction would silently truncate the user's funds. This guard
 * fails fast at the public-API boundary before any signing happens.
 *
 * @example
 * ```ts
 * try {
 *   await demos.transfer(to, 1_234_567n) // sub-DEM precision
 * } catch (err) {
 *   if (err instanceof SubDemPrecisionError) {
 *     // tell the user to round, or to upgrade the node
 *   }
 * }
 * ```
 */
export class SubDemPrecisionError extends Error {
    /** Full OS amount the caller attempted to send. */
    readonly amountOs: bigint
    /** Truncated remainder: `amountOs % OS_PER_DEM`. */
    readonly subDemRemainderOs: bigint

    constructor(amountOs: bigint, subDemRemainderOs: bigint) {
        super(
            `Cannot send amount ${amountOs} OS to a pre-fork node: sub-DEM precision (${subDemRemainderOs} OS) would be silently truncated. The target node must upgrade to support OS-denomination before this transaction can be sent.`,
        )
        this.name = "SubDemPrecisionError"
        this.amountOs = amountOs
        this.subDemRemainderOs = subDemRemainderOs
    }
}

/**
 * Thrown before anything is signed when the connected node never answered
 * `getNetworkInfo`. The SDK used to assume a pre-fork node in that case and
 * then failed with a misleading `SubDemPrecisionError` or a signature the
 * node rejects; every live network reports its forks, so a missing answer
 * means the node is down, rate-limiting this client, or not a Demos node.
 */
export class NetworkInfoUnavailableError extends Error {
    /** The RPC the SDK asked. */
    readonly rpcUrl: string | null

    constructor(rpcUrl: string | null) {
        super(
            `Could not read the network rules (getNetworkInfo) from ${rpcUrl ?? "the connected node"}: the node did not answer or refused the request (down, rate-limited, or not a Demos node). Nothing was signed; retry, or connect to another node.`,
        )
        this.name = "NetworkInfoUnavailableError"
        this.rpcUrl = rpcUrl
    }
}

/**
 * Thrown by `sign()` when the network charges the fee the transaction ships
 * (`gasFeeSeparation`) and the node's fee parameters could not be read. The
 * node refuses any fee other than its own, so no fee is guessed.
 */
export class NetworkFeeUnavailableError extends Error {
    readonly rpcUrl: string | null

    constructor(rpcUrl: string | null) {
        super(
            `Could not read the network fee (getNetworkParameters) from ${rpcUrl ?? "the connected node"}. The network binds every transaction to its own fee, so a guessed one would be refused. Nothing was signed; retry, or connect to another node.`,
        )
        this.name = "NetworkFeeUnavailableError"
        this.rpcUrl = rpcUrl
    }
}

/** Whether every transaction ships the fee the network charges (`gasFeeSeparation`). */
export function isGasFeeSeparationActive(info: NetworkInfo | null | undefined): boolean {
    return info?.forks?.gasFeeSeparation?.activated === true
}

/** Whether the network backs validator seats with NFTs (`nftValidatorGating`). */
export function isNftValidatorGatingActive(info: NetworkInfo | null | undefined): boolean {
    return info?.forks?.nftValidatorGating?.activated === true
}
