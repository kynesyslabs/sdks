/**
 * Fail-closed errors for multichain provider inputs and RPC calls.
 * `chain` matches `DefaultChain.name` (`btc`, `solana`, `near`, `ton`, `egld`, `aptos`).
 */

export class InvalidChainAddressError extends Error {
    readonly code = "invalid_address" as const
    readonly chain: string

    constructor(chain: string, message: string) {
        super(message)
        this.name = "InvalidChainAddressError"
        this.chain = chain
    }
}

/** Extends RangeError so existing SOL lamport checks keep matching `RangeError`. */
export class InvalidAmountError extends RangeError {
    readonly code = "invalid_amount" as const
    readonly chain: string

    constructor(chain: string, message: string) {
        super(message)
        this.name = "InvalidAmountError"
        this.chain = chain
    }
}

export class InvalidChainKeyError extends Error {
    readonly code = "invalid_key" as const
    readonly chain: string

    constructor(chain: string, message: string) {
        super(message)
        this.name = "InvalidChainKeyError"
        this.chain = chain
    }
}

export class ChainDisconnectedError extends Error {
    readonly code = "not_connected" as const
    readonly chain: string

    constructor(chain: string, message?: string) {
        super(message ?? `${chain} RPC is not connected`)
        this.name = "ChainDisconnectedError"
        this.chain = chain
    }
}

export type ChainRpcFailure = "timeout" | "too_large" | "failed"

export class ChainRpcError extends Error {
    readonly code = "rpc_failed" as const
    readonly chain: string
    readonly reason: ChainRpcFailure

    constructor(
        chain: string,
        message: string,
        reason: ChainRpcFailure = "failed",
    ) {
        super(message)
        this.name = "ChainRpcError"
        this.chain = chain
        this.reason = reason
    }
}

const GUARD_ERRORS = [
    InvalidChainAddressError,
    InvalidAmountError,
    InvalidChainKeyError,
    ChainDisconnectedError,
    ChainRpcError,
] as const

export function rethrowChainGuard(error: unknown): void {
    for (const Guard of GUARD_ERRORS) {
        if (error instanceof Guard) throw error
    }
}
