/**
 * Demos vLEI verifier — walks a KERI/ACDC credential chain to a pinned GLEIF
 * root and emits a signed-able verdict. Reads credentials + key states through
 * an injected `VleiCredentialSource` so the SDK takes no KERI-client dependency.
 *
 *   Step 1/2  key-state retrieval + digest per AID; for an agent-authority leaf,
 *             the AA must be issued by the legal entity its lineage reaches, and the
 *             agent AID's delegator (`di`) must be that same legal entity
 *   Step 3    ACDC chain walk: schema-SAID pin + edge topology back to the root
 *   Step 4    TEL revocation per credential, time-of-use, FAIL-CLOSED
 *   Step 5    verdict + recordDigest, plus (optional) authorityScope evaluation
 *
 * Each credential's SAID is recomputed from its content, schema SAIDs are
 * pinned (`schemas.ts`) and the chain root must be issued by `trustedRootAid`.
 * Issuer signatures, TEL status and key-state event logs are NOT checked here:
 * the injected source must return only what a KERI agent verified (see
 * `VleiCredentialSource`), and a source that does not say so is refused.
 */
import { CHAIN_RULES, SCHEMA_NAME_BY_SAID, type SchemaName } from "./schemas"
import { canonicalDigest } from "./canonical"
import { hasValidSaid } from "./said"
import type {
    ChainNode,
    DelegationCheck,
    KeyControlProof,
    ProposedTx,
    VleiCredentialSource,
    VleiKeyState,
    VleiVerdict,
} from "./types"

/** sha256 over the canonical proposed transaction — the value a proof binds to. */
export function txDigest(tx: ProposedTx): string {
    return canonicalDigest(tx)
}

/** Own-property lookup: a presented `sad.s` such as "constructor" must not hit the prototype. */
function pinnedSchemaName(said: string): SchemaName | undefined {
    return Object.prototype.hasOwnProperty.call(SCHEMA_NAME_BY_SAID, said) ? SCHEMA_NAME_BY_SAID[said] : undefined
}

function normalizeKeyState(ks: VleiKeyState | VleiKeyState[] | undefined): VleiKeyState | undefined {
    if (!ks) return undefined
    return Array.isArray(ks) ? ks[0] : ks
}

async function keyState(
    source: VleiCredentialSource,
    pre: string,
): Promise<VleiKeyState | undefined> {
    try {
        return normalizeKeyState(await source.getKeyState(pre))
    } catch {
        return undefined
    }
}

function keyStateDigest(state: VleiKeyState | undefined): string {
    if (!state) return ""
    return state.d ?? canonicalDigest({ i: state.i, s: state.s, k: state.k })
}

/**
 * Parse a non-negative decimal string into integer + fractional digit parts.
 * Rejects anything that is not `\d+(\.\d+)?` (NaN, negatives, hex, `Infinity`,
 * exponent form) so a malformed amount can never be silently coerced to a number.
 */
function parseNonNegDecimal(s: string): { int: string; frac: string } | null {
    const m = /^(\d+)(?:\.(\d+))?$/.exec(s.trim())
    return m ? { int: m[1], frac: m[2] ?? "" } : null
}

/**
 * Compare two non-negative decimal strings exactly (no IEEE-754 rounding).
 * Returns -1/0/1, or null when either side is unparseable — the caller treats
 * null as fail-closed rather than letting a bad value compare as 0.
 */
function compareDecimal(a: string, b: string): number | null {
    const pa = parseNonNegDecimal(a)
    const pb = parseNonNegDecimal(b)
    if (!pa || !pb) return null
    const fracLen = Math.max(pa.frac.length, pb.frac.length)
    const ai = BigInt(pa.int + pa.frac.padEnd(fracLen, "0"))
    const bi = BigInt(pb.int + pb.frac.padEnd(fracLen, "0"))
    return ai < bi ? -1 : ai > bi ? 1 : 0
}

/**
 * Evaluate a proposed transaction against an `authorityScope`. FAIL-CLOSED: a
 * restriction that is present but malformed or lacks transaction evidence (wrong
 * type, missing/unparseable amount, a limit currency the transaction cannot match)
 * yields a reason instead of being skipped, so an out-of-authority transaction
 * can never fall through to `ok: true`. An ABSENT restriction is unconstrained
 * by design (allow-list).
 */
function evaluateScope(scope: any, tx: ProposedTx): string[] {
    const reasons: string[] = []
    if (!scope || typeof scope !== "object") {
        reasons.push("credential carries no authorityScope")
        return reasons
    }
    if (scope.transactionTypes !== undefined) {
        if (!Array.isArray(scope.transactionTypes)) {
            reasons.push("authorityScope.transactionTypes is malformed (fail-closed)")
        } else if (!scope.transactionTypes.includes(tx.type)) {
            reasons.push(`transaction type '${tx.type}' not in authorised types`)
        }
    }
    // A restriction PRESENT in the scope but a matching field ABSENT from the
    // transaction is fail-closed: an unstated corridor/network/amount cannot be
    // proven in-scope, so it must not pass. (A restriction absent from the scope is
    // unconstrained by design.)
    if (scope.corridors !== undefined) {
        if (!Array.isArray(scope.corridors)) {
            reasons.push("authorityScope.corridors is malformed (fail-closed)")
        } else if (tx.corridor === undefined) {
            reasons.push("authorityScope restricts corridors but the transaction declares no corridor (fail-closed)")
        } else if (!scope.corridors.includes(tx.corridor)) {
            reasons.push(`corridor '${tx.corridor}' not permitted`)
        }
    }
    if (scope.relyingNetworks !== undefined) {
        if (!Array.isArray(scope.relyingNetworks)) {
            reasons.push("authorityScope.relyingNetworks is malformed (fail-closed)")
        } else if (tx.network === undefined) {
            reasons.push("authorityScope restricts relying networks but the transaction declares no network (fail-closed)")
        } else if (!scope.relyingNetworks.includes(tx.network)) {
            reasons.push(`network '${tx.network}' not a relying network`)
        }
    }
    if (scope.perTransactionLimit !== undefined) {
        const lim = scope.perTransactionLimit
        if (typeof lim !== "object" || lim === null) {
            reasons.push("authorityScope.perTransactionLimit is malformed (fail-closed)")
        } else {
            // The currency check runs even when the amount is missing, so the verdict
            // lists every unmet restriction rather than stopping at the first one.
            if (lim.currency !== undefined) {
                if (tx.currency === undefined) {
                    reasons.push(
                        `per-transaction limit is denominated in ${lim.currency} but the transaction declares no currency (fail-closed)`,
                    )
                } else if (tx.currency !== lim.currency) {
                    reasons.push(`currency ${tx.currency} != per-transaction limit currency ${lim.currency}`)
                }
            }
            if (tx.amount === undefined) {
                reasons.push("authorityScope sets a per-transaction limit but the transaction declares no amount (fail-closed)")
            } else {
                const cmp = compareDecimal(String(tx.amount), String(lim.amount))
                if (cmp === null) {
                    reasons.push(`unparseable amount (tx='${tx.amount}', limit='${lim.amount}') (fail-closed)`)
                } else if (cmp > 0) {
                    reasons.push(
                        `amount ${tx.amount} exceeds per-transaction limit ${lim.amount}${lim.currency ? ` ${lim.currency}` : ""}`,
                    )
                }
            }
        }
    }
    return reasons
}

/**
 * Follow an agent-authority credential's parent edges to the legal-entity vLEI
 * it rests on. Returns the intermediate credentials walked (ECR, ECR_AUTH) and
 * the LE node, which is absent when the lineage is broken.
 */
function lineageToLegalEntity(
    aa: ChainNode,
    bySaid: Map<string, ChainNode>,
): { intermediates: ChainNode[]; le?: ChainNode } {
    const intermediates: ChainNode[] = []
    const seen = new Set<string>([aa.said])
    let cur = aa
    while (cur.edgeTo && !seen.has(cur.edgeTo)) {
        const parent = bySaid.get(cur.edgeTo)
        if (!parent) break
        if (parent.schemaName === "LE") return { intermediates, le: parent }
        seen.add(parent.said)
        intermediates.push(parent)
        cur = parent
    }
    return { intermediates }
}

/**
 * Agent authority is granted by the legal entity itself, in both flows. The
 * Flow 2 `ecr` edge is NI2I (it only names the accountable officer), so without
 * this binding any AID — including an entity's own agent — could reference a
 * real officer's ECR and mint authority that verifies under that entity's LEI.
 */
function entityBindingReasons(aa: ChainNode, le: ChainNode | undefined, intermediates: ChainNode[]): string[] {
    if (!le) return ["agent-authority credential does not chain to a legal-entity vLEI (fail-closed)"]
    const reasons: string[] = []
    if (!le.issuee) {
        reasons.push("legal-entity vLEI carries no issuee AID (fail-closed)")
    } else if (aa.issuer !== le.issuee) {
        reasons.push(`agent-authority issuer ${aa.issuer} is not the legal entity ${le.issuee} (fail-closed)`)
    }
    const lei = le.attributes?.LEI
    if (typeof lei !== "string" || lei === "") {
        reasons.push("legal-entity vLEI carries no LEI (fail-closed)")
        return reasons
    }
    // The officer's ECR (and its ECR_AUTH) must describe the same entity, or an
    // officer role at one LEI could be presented as authority for another.
    for (const n of intermediates) {
        if (n.attributes?.LEI !== lei) {
            reasons.push(
                `${n.schemaName ?? n.schema} LEI ${n.attributes?.LEI ?? "none"} != legal entity LEI ${lei} (fail-closed)`,
            )
        }
    }
    if (aa.attributes?.LEI !== undefined && aa.attributes.LEI !== lei) {
        reasons.push(`AGENT_AUTHORITY LEI ${aa.attributes.LEI} != legal entity LEI ${lei} (fail-closed)`)
    }
    return reasons
}

export interface VerifyChainOpts {
    proposedTx?: ProposedTx
    keyControl?: KeyControlProof
    /** ISO timestamp for the verdict; defaults to `new Date().toISOString()`. */
    timestamp?: string
}

export async function verifyChain(
    source: VleiCredentialSource,
    leafSaid: string,
    trustedRootAid: string,
    opts: VerifyChainOpts = {},
): Promise<VleiVerdict> {
    if (source?.authenticatedCredentials !== true) {
        throw new Error(
            "verifyChain: the credential source must return only KERI-agent-verified credentials and key states and say so with authenticatedCredentials: true",
        )
    }
    const reasons: string[] = []
    const chain: ChainNode[] = []
    const keyStateDigests: Record<string, string> = {}
    const bySaid = new Map<string, ChainNode>()
    // Presented edge operators, checked against the pinned schema rules below.
    const edgeOp = new Map<string, string>()
    // Missing data is retryable; everything else is a contradiction. Reasons that
    // only follow from missing data (an absent parent, an unreached root) are kept
    // apart so they neither read as contradictions nor mask real ones.
    const unresolved: string[] = []
    const unresolvedSaids = new Set<string>()
    const consequential = new Set<string>()
    const pushConsequential = (r: string) => {
        consequential.add(r)
        reasons.push(r)
    }

    const visited = new Set<string>()
    const queue: string[] = [leafSaid]

    while (queue.length) {
        const said = queue.shift()!
        if (visited.has(said)) continue
        visited.add(said)

        let cred: Awaited<ReturnType<VleiCredentialSource["getCredential"]>>
        try {
            cred = await source.getCredential(said)
        } catch {
            const r = `unresolvable credential ${said} (fail-closed)`
            unresolved.push(r)
            unresolvedSaids.add(said)
            reasons.push(r)
            continue
        }

        // The returned ACDC must be the one asked for, and its content must
        // yield that SAID: a different credential (substitution, or a chain
        // wired to an unrelated one) or edited content is dropped and its
        // edges are not walked.
        if (cred?.sad?.d !== said) {
            reasons.push(
                `credential SAID mismatch: source returned '${cred?.sad?.d}' for requested '${said}' (fail-closed)`,
            )
            continue
        }
        if (!hasValidSaid(cred.sad)) {
            reasons.push(`credential ${said} content does not match its SAID (fail-closed)`)
            continue
        }

        const schema = cred.sad.s
        const schemaName = pinnedSchemaName(schema)
        const node: ChainNode = {
            said,
            schema,
            schemaName,
            issuer: cred.sad.i,
            issuee: cred.sad.a?.i,
            status: cred.status?.s,
            attributes: cred.sad.a,
        }

        // Step 4 — revocation, time-of-use, fail closed on anything but issued.
        if (node.status !== "0") {
            reasons.push(`credential ${schemaName ?? schema} status=${node.status ?? "unknown"} (not issued)`)
        }

        // Step 3 — schema SAID must be pinned.
        if (!schemaName) {
            reasons.push(`unpinned/unknown schema ${schema} on ${said}`)
        } else {
            const rule = CHAIN_RULES[schemaName]
            if (rule.isRoot) {
                if (node.issuer !== trustedRootAid) {
                    reasons.push(
                        `${schemaName} root issuer ${node.issuer} != trusted GLEIF root ${trustedRootAid}`,
                    )
                }
            } else {
                // pick the one accepted parent edge the credential actually carries
                const used = (rule.edges ?? []).find(e => cred.sad.e?.[e.name]?.n)
                if (!used) {
                    const names = (rule.edges ?? []).map(e => `'${e.name}'`).join(" | ")
                    reasons.push(`${schemaName} missing a parent edge (${names})`)
                } else {
                    node.edgeName = used.name
                    node.edgeTo = cred.sad.e![used.name].n
                    // Capture the operator the credential PRESENTS (ACDC default is I2I)
                    // so the lineage pass can reject it when it contradicts the pinned one.
                    edgeOp.set(said, cred.sad.e![used.name].o ?? "I2I")
                    queue.push(node.edgeTo!)
                }
            }
        }

        // Step 1/2 — key-state digest for the issuer AID (auditable).
        if (!(node.issuer in keyStateDigests)) {
            keyStateDigests[node.issuer] = keyStateDigest(await keyState(source, node.issuer))
        }

        chain.push(node)
        bySaid.set(said, node)
    }

    // Step 3 (cont.) — edge targets must be present and schema-consistent.
    for (const node of chain) {
        if (!node.schemaName || !node.edgeTo || !node.edgeName) continue
        const edgeRule = CHAIN_RULES[node.schemaName].edges?.find(e => e.name === node.edgeName)
        const parent = bySaid.get(node.edgeTo)
        if (!parent) {
            const r = `${node.schemaName} edge target ${node.edgeTo} not in presented chain`
            if (unresolvedSaids.has(node.edgeTo)) pushConsequential(r)
            else reasons.push(r)
            continue
        }
        if (edgeRule && (!parent.schemaName || !edgeRule.parentSchemas.includes(parent.schemaName))) {
            reasons.push(
                `${node.schemaName} edge '${node.edgeName}' parent schema ${parent.schemaName ?? parent.schema} not in {${edgeRule.parentSchemas.join(",")}}`,
            )
        }
        // Cryptographic lineage. The edge operator is taken from the GOVERNANCE-PINNED
        // rule, never from the presented credential: otherwise a presenter could relabel
        // an issuer-to-issuee edge as NI2I to skip the check below and splice a forged
        // chain onto the trusted root. The operator the credential actually carries must
        // also match the pinned one, or the credential is rejected.
        const pinnedOp = edgeRule?.operator
        const presentedOp = edgeOp.get(node.said) ?? "I2I"
        if (!pinnedOp) {
            reasons.push(`${node.schemaName} edge '${node.edgeName}' is not modelled (fail-closed)`)
        } else {
            if (presentedOp !== pinnedOp) {
                reasons.push(
                    `${node.schemaName} edge '${node.edgeName}' operator '${presentedOp}' contradicts the pinned '${pinnedOp}' (fail-closed)`,
                )
            }
            // I2I: authority was handed down, so this issuer must be the parent's issuee.
            // NI2I references a third party's credential (e.g. the accountable officer's
            // ECR) and deliberately carries no such bond.
            if (pinnedOp === "I2I" && node.issuer !== parent.issuee) {
                reasons.push(
                    `${node.schemaName} edge '${node.edgeName}' is issuer-to-issuee but issuer ${node.issuer} != parent ${parent.schemaName ?? parent.schema} issuee ${parent.issuee ?? "none"}`,
                )
            }
        }
    }

    const aaNode = chain.find(n => n.schemaName && CHAIN_RULES[n.schemaName].isAgentAuthority)
    const accountableOfficer = aaNode?.attributes?.accountableOfficer as string | undefined
    const entityLineage = aaNode ? lineageToLegalEntity(aaNode, bySaid) : undefined
    if (aaNode && entityLineage) {
        const binding = entityBindingReasons(aaNode, entityLineage.le, entityLineage.intermediates)
        // Without the legal entity in hand the binding was never checked, only missed.
        if (!entityLineage.le && unresolvedSaids.size) binding.forEach(pushConsequential)
        else reasons.push(...binding)
    }
    const chainReasonCount = reasons.length

    // Step 2 (full) — delegated agent AID for an agent-authority credential. The
    // expected delegator is the legal entity from the walked lineage, never the AA
    // issuer: the issuer is presenter-controlled, and binding to it would let a
    // self-delegated AID (or an agent re-delegating) satisfy the check.
    let delegation: DelegationCheck | undefined
    if (aaNode && !aaNode.issuee) {
        // An agent-authority credential exists to name the agent it
        // authorises. Without one there is no AID to check delegation or key
        // control against, and passing would attest authority for nobody.
        reasons.push("agent-authority credential names no delegated agent AID (sad.a.i); failing closed")
    } else if (aaNode && aaNode.issuee) {
        let ks: VleiKeyState | undefined
        let ksUnresolvable = false
        try {
            ks = normalizeKeyState(await source.getKeyState(aaNode.issuee))
        } catch {
            ksUnresolvable = true
        }
        // A source may report an unavailable key state by returning nothing
        // rather than throwing; either way nothing has been contradicted yet.
        if (!ks) ksUnresolvable = true
        // A key state for another identifier says nothing about this agent
        if (ks?.i !== undefined && ks.i !== aaNode.issuee) {
            reasons.push(`key state returned for ${ks.i}, not the agent AID ${aaNode.issuee} (fail-closed)`)
            ks = undefined
        }
        keyStateDigests[aaNode.issuee] = keyStateDigest(ks)
        const di = ks?.di
        const entityAid = entityLineage?.le?.issuee
        const ok = !ksUnresolvable && !!di && !!entityAid && di === entityAid
        delegation = { agentAid: aaNode.issuee, delegator: di, expectedDelegator: entityAid ?? "", ok }
        if (ksUnresolvable) {
            const r = `unresolvable key state for agent AID ${aaNode.issuee}`
            unresolved.push(r)
            reasons.push(r)
        } else if (!ok) {
            const r = `agent AID ${aaNode.issuee} is not delegated by the legal entity ${entityAid ?? "(unresolved)"} (di=${di ?? "none"})`
            if (!entityAid && unresolvedSaids.size) pushConsequential(r)
            else reasons.push(r)
        }
    }

    // Step 5 (optional) — evaluate the proposed transaction against authorityScope.
    let scope: VleiVerdict["scope"]
    if (opts.proposedTx) {
        const scopeReasons = aaNode
            ? evaluateScope(aaNode.attributes?.authorityScope, opts.proposedTx)
            : ["no agent-authority credential in chain to evaluate scope against"]
        scope = { tx: opts.proposedTx, ok: scopeReasons.length === 0, reasons: scopeReasons }
        if (!aaNode && unresolvedSaids.size) scopeReasons.forEach(pushConsequential)
        else reasons.push(...scopeReasons)
    }

    // Step 0 (replay protection) — live control of the agent's key over a fresh
    // challenge, bound to THIS transaction.
    let keyControl: VleiVerdict["keyControl"]
    if (opts.keyControl) {
        const kc = opts.keyControl
        const boundToTx = opts.proposedTx ? kc.boundTxDigest === txDigest(opts.proposedTx) : true
        keyControl = { ...kc, boundToTx }
        if (!kc.ok) {
            reasons.push(`agent key-control challenge not satisfied${kc.reason ? `: ${kc.reason}` : ""}`)
        }
        if (!boundToTx) {
            reasons.push("key-control proof not bound to this transaction (replay/mismatch)")
        }
        if (aaNode?.issuee && kc.agentAid !== aaNode.issuee) {
            reasons.push(`key-control proof is for ${kc.agentAid}, not the authorised agent ${aaNode.issuee}`)
        }
    }

    const reachedRoot = chain.some(
        n => n.schemaName && CHAIN_RULES[n.schemaName].isRoot && n.issuer === trustedRootAid,
    )
    if (!reachedRoot) {
        const r = "chain does not terminate at the trusted GLEIF root"
        if (unresolvedSaids.size) pushConsequential(r)
        else reasons.push(r)
    }
    const chainOk = chainReasonCount === 0 && reachedRoot
    const unresolvedSet = new Set(unresolved)
    const contradictions = reasons.filter(r => !unresolvedSet.has(r) && !consequential.has(r))

    const timestamp = opts.timestamp ?? new Date().toISOString()
    const record = stripUndefinedDeep({
        leaf: leafSaid,
        chain,
        keyStateDigests,
        delegation,
        accountableOfficer,
        scope,
        keyControl,
        trustedRootAid,
        timestamp,
    })
    const recordDigest = canonicalDigest(record)

    return {
        leaf: leafSaid,
        ok: reasons.length === 0 && reachedRoot,
        reachedRoot,
        reasons,
        chain,
        keyStateDigests,
        delegation,
        accountableOfficer,
        scope,
        keyControl,
        timestamp,
        recordDigest,
        chainOk,
        unresolved,
        contradictions,
    }
}

/**
 * Recursively drop undefined-valued keys so the strict canonical serializer
 * (which throws on `undefined` anywhere in the graph) accepts the record. The
 * chain nodes carry optional fields (issuee/status/edgeTo/…) that are often
 * undefined; those keys are simply omitted from the digested form.
 */
function stripUndefinedDeep<T>(value: T): T {
    if (Array.isArray(value)) return value.map(v => stripUndefinedDeep(v)) as unknown as T
    if (value && typeof value === "object") {
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            if (v === undefined) continue
            out[k] = stripUndefinedDeep(v)
        }
        return out as T
    }
    return value
}
