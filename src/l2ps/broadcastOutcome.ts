/**
 * Why a storage-program broadcast was not confirmed as accepted.
 *
 * `refused` is the node saying no (a 4xx) to this transaction, which
 * therefore will not land. Read the reason before sending another: a nonce
 * conflict can mean an earlier transaction is still pending.
 *
 * `unknown` means the outcome is not known (a 5xx, a transport envelope, or
 * no usable response). This transaction may still land, so check `txHash`
 * before sending another. The hash is the one already signed. Raising this
 * error does not sign a fresh nonce.
 */
export class L2psBroadcastError extends Error {
    constructor(
        readonly operation: string,
        readonly outcome: "refused" | "unknown",
        readonly txHash: string,
        readonly storageAddress: string,
        readonly result: unknown,
        reason: string,
    ) {
        super(
            outcome === "refused"
                ? `${operation}: the node refused transaction ${txHash} (${String(result)}): ${reason}`
                : `${operation}: the outcome of transaction ${txHash} is unknown (${String(result)}): ${reason}; check the hash before resending`,
        )
        this.name = "L2psBroadcastError"
    }
}

/**
 * `demos.broadcast` reports a node refusal, and a transport failure, in its
 * result rather than throwing. Anything other than HTTP 200 did not succeed.
 *
 * On an unknown outcome the thrown error carries `txHash` of the transaction
 * already signed. This function does not sign a fresh nonce.
 *
 * @throws {L2psBroadcastError} `refused` for an HTTP 4xx, `unknown` otherwise.
 */
export function assertBroadcastAccepted(
    operation: string,
    broadcast: { result?: unknown; response?: unknown } | null | undefined,
    txHash: string,
    storageAddress: string,
): void {
    if (broadcast?.result === 200) return

    const result = broadcast?.result
    const response = broadcast?.response
    const reason =
        typeof response === "string"
            ? response
            : ((response as Error | undefined)?.message ??
              JSON.stringify(response ?? null))
    const refused = typeof result === "number" && result >= 400 && result < 500
    throw new L2psBroadcastError(
        operation,
        refused ? "refused" : "unknown",
        txHash,
        storageAddress,
        result,
        reason,
    )
}
