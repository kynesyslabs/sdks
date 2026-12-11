/**
 * The strings an L2PS messaging client signs to prove it holds its key, as
 * the node verifies them (node `src/features/l2ps-messaging/proofs.ts`).
 *
 * Each names the node (its identity key) and the server session, both from
 * the `hello` frame the node sends on connect, so a proof captured on one
 * node is not accepted by another node hosting the same subnet, nor by the
 * same node after a restart. Each names the subnet.
 */

export const PROOF_DOMAIN = "l2ps-im:v2"

/**
 * Fields are joined with ':', so one holding ':' could make two different
 * proofs the same string: every field is refused if it has one.
 */
function fields(values: string[], timestamp: number): string {
    for (const value of values) {
        if (typeof value !== "string" || value.length === 0 || value.includes(":")) {
            throw new TypeError("proof fields must be non-empty strings without ':'")
        }
    }
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
        throw new TypeError("proof timestamp must be a non-negative integer")
    }
    return [...values, String(timestamp)].join(":")
}

export function registerProofMessage(
    nodeKey: string,
    session: string,
    l2psUid: string,
    publicKey: string,
    timestamp: number,
): string {
    return `${PROOF_DOMAIN}:register:${fields([nodeKey, session, l2psUid, publicKey], timestamp)}`
}

export function historyProofMessage(
    nodeKey: string,
    session: string,
    l2psUid: string,
    peerKey: string,
    timestamp: number,
): string {
    return `${PROOF_DOMAIN}:history:${fields([nodeKey, session, l2psUid, peerKey], timestamp)}`
}

/** Query parameter carrying the client's nonce for the node's signed `hello`. */
export const HELLO_NONCE_PARAM = "hello"

/**
 * The string a node signs in `hello` with the key it names, over the client's
 * nonce: proof that the key is the node's, not a claim.
 */
export function helloProofMessage(nodeKey: string, session: string, nonce: string): string {
    return `${PROOF_DOMAIN}:hello:${nodeKey}:${session}:${nonce}`
}
