import {
    isDemosClaim,
    verifyPrimaryClaimSignature,
    signWithPrimaryClaim,
    type ClaimReference,
} from "@/identity/cci"
import { Demos } from "@/websdk/demosclass"
import {
    attestationCommitment,
    attestationSigningBytes,
    canonicalDigest,
    signatureFromHex,
    signatureToHex,
    stripAttestationSignature,
} from "./canonical"
import { txDigest } from "./verify"
import type { UnsignedVleiAttestation, VleiAttestation, VleiVerdict } from "./types"

/** CCI claim constructors for the vLEI / KERI schemes. */
export const vleiClaim = (lei: string): ClaimReference => `vlei:${lei}`
export const keriClaim = (aid: string): ClaimReference => `keri:${aid}`

export { attestationCommitment }

export interface BuildAttestationOpts {
    /** Defaults to Date.now(). Provide for deterministic fixtures. */
    boundAt?: number
    /**
     * The LEI that was asked about. It must equal the LEI the chain names; it
     * only names the subject on its own for a failed verdict whose chain names
     * none.
     */
    subjectLei?: string
}

/** The LEI the verified chain names (prefer the LE node). */
export function chainLeiOf(v: VleiVerdict): string | undefined {
    const le = v.chain.find(n => n.schemaName === "LE" && typeof n.attributes?.LEI === "string")
    const anyLei = v.chain.find(n => typeof n.attributes?.LEI === "string")
    return (le?.attributes?.LEI as string | undefined) ?? (anyLei?.attributes?.LEI as string | undefined)
}

/**
 * The subject LEI of a verdict: the chain's own. A requested LEI that differs
 * is refused, so a chain for one legal entity never backs another; a
 * requested LEI stands alone only on a failed verdict with no LEI in its chain.
 */
export function subjectLeiOf(v: VleiVerdict, requested: string | undefined, caller: string): string {
    const chainLei = chainLeiOf(v)
    if (requested !== undefined) {
        if (typeof requested !== "string" || requested === "") {
            throw new Error(`${caller}: subjectLei must be a non-empty LEI`)
        }
        if (chainLei !== undefined && requested !== chainLei) {
            throw new Error(`${caller}: subjectLei ${requested} is not the LEI ${chainLei} the verified chain names`)
        }
        if (chainLei === undefined && v.ok) {
            throw new Error(`${caller}: a passing verdict must name its LEI in the chain; subjectLei cannot supply it`)
        }
        return requested
    }
    if (!chainLei) throw new Error(`${caller}: no LEI found in the verified chain`)
    return chainLei
}

/** Compact, digest-only fingerprint of the verified chain (public identifiers). */
function chainDigestOf(v: VleiVerdict): string {
    const skeleton = v.chain.map(n => ({
        said: n.said,
        schema: n.schemaName ?? n.schema,
        issuer: n.issuer,
        status: n.status ?? "",
        edge: n.edgeName ?? "",
        edgeTo: n.edgeTo ?? "",
    }))
    return canonicalDigest(skeleton)
}

/**
 * Build an (unsigned) attestation from a verifier verdict. A FAILED verdict still
 * produces a well-formed, anchorable *negative* attestation (`verified:false`).
 * `attesterClaim` must be the attester's `demos:` claim (it signs the result).
 */
export function buildAttestation(
    v: VleiVerdict,
    attesterClaim: ClaimReference,
    opts: BuildAttestationOpts = {},
): UnsignedVleiAttestation {
    if (!isDemosClaim(attesterClaim)) {
        throw new Error(`buildAttestation: attesterClaim must be a "demos:..." ClaimReference, got "${attesterClaim}"`)
    }
    const lei = subjectLeiOf(v, opts.subjectLei, "buildAttestation")
    const chainLei = chainLeiOf(v)

    const boundAt = opts.boundAt ?? Date.now()
    if (!Number.isSafeInteger(boundAt) || boundAt < 0) {
        throw new Error("buildAttestation: boundAt must be a non-negative safe-integer unix-ms timestamp")
    }

    const unsigned: UnsignedVleiAttestation = {
        attestationVersion: "1",
        subjectClaim: vleiClaim(lei),
        ...(chainLei !== undefined ? { chainLei } : {}),
        attesterClaim,
        recordDigest: v.recordDigest,
        chainDigest: chainDigestOf(v),
        verified: v.ok,
        reachedRoot: v.reachedRoot,
        boundAt,
    }
    if (v.delegation) unsigned.agentClaim = keriClaim(v.delegation.agentAid)
    if (v.delegation) unsigned.delegationOk = v.delegation.ok
    if (v.accountableOfficer) unsigned.accountableOfficer = v.accountableOfficer
    if (v.scope) {
        unsigned.scopeOk = v.scope.ok
        unsigned.txDigest = txDigest(v.scope.tx)
    }
    return unsigned
}

/** Sign an attestation with the attester's Demos (CCI primary) key. */
export async function signAttestation(
    unsigned: UnsignedVleiAttestation,
    demos: Demos,
): Promise<VleiAttestation> {
    const sig = await signWithPrimaryClaim(unsigned.attesterClaim, attestationSigningBytes(unsigned), demos)
    return { ...unsigned, signature: signatureToHex(sig) }
}

/**
 * Pure signature + structure check — no chain access. Verifies the embedded
 * signature against the Demos public key encoded in `attesterClaim`. Returns
 * `false` (not throws) on any structural problem so callers can use it as a filter.
 */
export function verifyAttestation(att: VleiAttestation): boolean {
    if (att?.attestationVersion !== "1") return false
    if (!att.subjectClaim || !att.attesterClaim) return false
    if (!isDemosClaim(att.attesterClaim)) return false
    if (typeof att.recordDigest !== "string" || !att.recordDigest) return false
    if (!Number.isSafeInteger(att.boundAt) || att.boundAt < 0) return false
    if (typeof att.signature !== "string" || !att.signature) return false

    try {
        const payload = attestationSigningBytes(stripAttestationSignature(att))
        const sig = signatureFromHex(att.signature)
        return verifyPrimaryClaimSignature(att.attesterClaim, payload, sig)
    } catch {
        return false
    }
}
