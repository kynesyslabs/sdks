/**
 * What a transaction signature commits to.
 *
 * Legacy signatures cover `TextEncoder(tx.hash)` — the bare 64-char hex digest
 * of the content. Those bytes say nothing about what was signed or where it is
 * valid, which costs twice: any signature over a 64-hex string is a
 * transaction signature (so a site can pass a transaction hash off as a login
 * nonce), and nothing binds a transaction to a network (so one accepted on a
 * testnet replays on mainnet for the same account).
 *
 * Once the node's `signatureDomain` fork is active the signed bytes are
 * `demos-tx:v1:<chainId>:<hash>`. The content, the hash and the wire format
 * are unchanged — only the preimage moves — so nothing downstream of a
 * transaction has to care.
 *
 * Keep this byte-for-byte identical to the node's
 * `src/libs/crypto/txSignaturePreimage.ts`: a mismatch makes every signature
 * this SDK produces invalid.
 */

/** Marks the bytes as a Demos transaction, versioned for future changes. */
export const TX_SIGNATURE_DOMAIN = "demos-tx:v1:"

/**
 * The bytes a transaction signature covers.
 *
 * @param hash - `tx.hash`, the hex digest of the canonical content.
 * @param chainId - The network's id, as reported by `getNetworkInfo`.
 *   Ignored while the fork is inactive.
 * @param forkActive - Whether the target node has activated `signatureDomain`.
 *   False reproduces the legacy bytes exactly.
 */
export function txSignaturePreimage(
    hash: string,
    chainId: number,
    forkActive: boolean,
): Uint8Array {
    if (!forkActive) {
        return new TextEncoder().encode(hash)
    }
    return new TextEncoder().encode(`${TX_SIGNATURE_DOMAIN}${chainId}:${hash}`)
}

/** Marks the bytes as the inner transaction of an L2PS transfer, versioned. */
export const L2PS_TX_SIGNATURE_DOMAIN = "demos-l2ps:v1:"

/** Longest subnet uid a node settles; it becomes a key in the signer's stored L2PS nonces. */
export const L2PS_UID_MAX_LENGTH = 128

/**
 * Throws unless `l2psUid` is a subnet uid that can be bound into a signed
 * message: a non-empty string of at most `L2PS_UID_MAX_LENGTH` printable
 * ASCII characters, without `:`.
 */
export function assertL2psUid(l2psUid: string): void {
    // `:` is reserved as the field separator of the signed form. Printable
    // ASCII only: a uid holding U+FFFD is what a byte string becomes once a
    // lossy decoder has rewritten it, so it would match bytes nobody meant.
    if (
        typeof l2psUid !== "string" ||
        l2psUid.length === 0 ||
        l2psUid.length > L2PS_UID_MAX_LENGTH ||
        !/^[\x21-\x7e]+$/.test(l2psUid) ||
        l2psUid.includes(":")
    ) {
        throw new Error("invalid L2PS uid")
    }
}

/**
 * The bytes the inner transaction of an L2PS transfer covers when it is
 * signed for its subnet only: `demos-l2ps:v1:<chainId>:<l2psUid>:<hash>`.
 * Such a signature is valid for that subnet only. Byte-for-byte the node's
 * `l2psTxSignaturePreimage`.
 *
 * @param hash - `tx.hash` of the inner transaction.
 * @param chainId - The network's id, as reported by `getNetworkInfo`.
 * @param l2psUid - The subnet the transfer is sent in; see `assertL2psUid`.
 * @throws If `l2psUid` is not a valid subnet uid.
 */
export function l2psTxSignaturePreimage(
    hash: string,
    chainId: number,
    l2psUid: string,
): Uint8Array {
    assertL2psUid(l2psUid)
    return new TextEncoder().encode(
        `${L2PS_TX_SIGNATURE_DOMAIN}${chainId}:${l2psUid}:${hash}`,
    )
}

const TX_PREIMAGE_FORMS = [
    /^[0-9a-fA-F]{64}$/,
    new RegExp(`^${TX_SIGNATURE_DOMAIN}\\d+:[0-9a-fA-F]{64}$`),
    new RegExp(`^${L2PS_TX_SIGNATURE_DOMAIN}\\d+:[\\s\\S]+:[0-9a-fA-F]{64}$`),
]

/**
 * Whether these bytes are what a transaction signature covers: the legacy
 * or the domain-bound L1 form, or the L2PS inner transaction form. A
 * signature over them is a valid transaction signature, so a message signer
 * must not produce one for a message it did not build itself.
 */
export function isTransactionSignaturePreimage(bytes: Uint8Array): boolean {
    let text: string
    try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    } catch {
        return false
    }
    return TX_PREIMAGE_FORMS.some(form => form.test(text))
}

/**
 * Starts of the other protocol messages the account key signs bare. A
 * signature over one of them authorizes what the protocol says it does:
 * `l2ps-settlement:` moves the signer's L1 balance, `l2ps-im:` registers a
 * messaging session, `dacs-` binds identities, agreements and attestations,
 * `demos-web2:` links a web2 account. Keep in step with the SDK's builders
 * (`L2PS_SETTLEMENT_SIGNATURE_DOMAIN`, `PROOF_DOMAIN`, the `dacs-*`
 * prefixes).
 */
const ACCOUNT_PROTOCOL_PREFIXES = [
    TX_SIGNATURE_DOMAIN,
    L2PS_TX_SIGNATURE_DOMAIN,
    "l2ps-settlement:",
    "l2ps-im:",
    "dacs-",
    "demos-web2:",
]

/** The legacy web2 proof string, signed whole. */
const LEGACY_WEB2_PROOF = "dw2p"

/**
 * Whether a bare signature over these bytes would be one the protocol
 * acts on: a transaction's signing preimage
 * (`isTransactionSignaturePreimage`), or another protocol message the
 * account key signs. A message signer must not produce one for a message it
 * did not build itself.
 */
export function isProtocolSigningPreimage(bytes: Uint8Array): boolean {
    if (isTransactionSignaturePreimage(bytes)) return true
    let text: string
    try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    } catch {
        return false
    }
    return (
        text === LEGACY_WEB2_PROOF ||
        ACCOUNT_PROTOCOL_PREFIXES.some(prefix => text.startsWith(prefix))
    )
}
