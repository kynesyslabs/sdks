import { Demos, DemosWebAuth } from "@/websdk"
import { demosClaimRefForAddress, type ClaimReference } from "@/identity/cci"
import { StorageProgram } from "@/storage/StorageProgram"
import {
    AGENT_AUTHORITY_SCHEMA,
    VLEI_SCHEMAS,
    ATTESTATION_DOMAIN_PREFIX,
    anchorAttestation,
    AnchorBroadcastError,
    attestationProgramName,
    attestationSigningBytes,
    buildAttestation,
    resolveAttestation,
    signAttestation,
    txDigest,
    verifyAttestation,
    verifyChain as verifyChainRaw,
    acdcSaid,
    saidify,
    attestationRefFor,
    toVerifyResult,
    signVerifyResult,
    verifyVerifyResultSignature,
    verifyResultSigningBytes,
    type AttestationRef,
    type ProposedTx,
    type VleiAttestation,
    type VleiCredential,
    type VleiCredentialSource,
    type VleiKeyState,
    type VleiVerdict,
} from "@/identity/vlei"
import { jcsCanonicalize } from "@/identity/vlei/jcs"

// ── Synthetic KERI identities + a real vLEI chain (agent-authority) ──────────
const aid = (c: string) => `E${c.repeat(43)}`
const GLEIF_ROOT = aid("G")
const QVI_AID = aid("Q")
const LE_AID = aid("L")
const AGENT_AID = aid("A")
const OFFICER_AID = aid("O")
const LE_LEI = "875500ELOZEL05BVXV37"
const QVI_LEI = "254900OPPU84GM83MG36"

const QVI_SAID = "EqviSaid"
const LE_SAID = "EleSaid"
const AA_SAID = "EaaSaid"

const AUTHORITY_SCOPE = {
    transactionTypes: ["treasury-payment", "fx-spot"],
    corridors: ["EUR-USD", "EUR-SEK"],
    perTransactionLimit: { amount: "1000000", currency: "USD" },
    relyingNetworks: ["demos-testnet"],
}
const IN_SCOPE_TX: ProposedTx = {
    type: "treasury-payment",
    corridor: "EUR-USD",
    amount: "250000",
    currency: "USD",
    network: "demos-testnet",
}
const FIXED_TS = "2026-01-01T00:00:00.000Z"

function baseCreds(): Record<string, VleiCredential> {
    return {
        [QVI_SAID]: { sad: { d: QVI_SAID, s: VLEI_SCHEMAS.QVI, i: GLEIF_ROOT, a: { i: QVI_AID, LEI: QVI_LEI } }, status: { s: "0" } },
        [LE_SAID]: { sad: { d: LE_SAID, s: VLEI_SCHEMAS.LE, i: QVI_AID, a: { i: LE_AID, LEI: LE_LEI }, e: { qvi: { n: QVI_SAID } } }, status: { s: "0" } },
        [AA_SAID]: { sad: { d: AA_SAID, s: AGENT_AUTHORITY_SCHEMA, i: LE_AID, a: { i: AGENT_AID, authorityScope: AUTHORITY_SCOPE, accountableOfficer: OFFICER_AID }, e: { le: { n: LE_SAID } } }, status: { s: "0" } },
    }
}
const KEY_STATES: Record<string, VleiKeyState> = {
    [GLEIF_ROOT]: { d: "ksG" },
    [QVI_AID]: { d: "ksQVI" },
    [LE_AID]: { d: "ksLE" },
    [AGENT_AID]: { d: "ksA", di: LE_AID }, // delegated by LE → delegation ok
}

const ECR_SAID = "EecrSaid"
const ECR_AUTH_SAID = "EecrAuthSaid"
type EcrVariant = "direct" | "authorised"

/**
 * Flow 2: AA ─ecr▶ ECR, where the ECR is either issued by the LE itself (─le▶ LE)
 * or by the QVI under an LE-issued ECR_AUTH (─auth▶ ECR_AUTH ─le▶ LE).
 */
function flow2Creds(variant: EcrVariant): Record<string, VleiCredential> {
    const creds = baseCreds()
    creds[ECR_AUTH_SAID] = {
        sad: {
            d: ECR_AUTH_SAID, s: VLEI_SCHEMAS.ECR_AUTH, i: LE_AID,
            a: { i: QVI_AID, AID: OFFICER_AID, LEI: LE_LEI }, e: { le: { n: LE_SAID } },
        },
        status: { s: "0" },
    }
    creds[ECR_SAID] = {
        sad: {
            d: ECR_SAID, s: VLEI_SCHEMAS.ECR,
            i: variant === "direct" ? LE_AID : QVI_AID,
            a: { i: OFFICER_AID, LEI: LE_LEI },
            e: variant === "direct" ? { le: { n: LE_SAID } } : { auth: { n: ECR_AUTH_SAID } },
        },
        status: { s: "0" },
    }
    creds[AA_SAID].sad.e = { ecr: { n: ECR_SAID, o: "NI2I" } }
    return creds
}

/**
 * The fixtures name credentials by short labels ("EleSaid") so tests can edit
 * them; a real source serves content-addressed ACDCs. `sealed` gives every
 * credential the SAID its content (with edges pointing at its parents' SAIDs)
 * yields, computed from the fixtures as they stand at the call. A fixture whose
 * `sad.d` is not its own label stays mismatched on purpose.
 */
function sealed(creds: Record<string, VleiCredential>) {
    const real = new Map<string, string>()
    const served = new Map<string, VleiCredential>()
    const sealing = new Set<string>()
    const realOf = (label: string): string => {
        const known = real.get(label)
        if (known) return known
        const cred = creds[label]
        if (!cred || sealing.has(label)) return label
        sealing.add(label)
        const e = cred.sad.e
            ? Object.fromEntries(Object.entries(cred.sad.e).map(([k, edge]) => [k, { ...edge, n: realOf(edge.n) }]))
            : undefined
        const sad = { ...cred.sad, ...(e ? { e } : {}) }
        let said: string
        if (cred.sad.d === label) {
            const s = saidify(sad)
            said = s.d
            served.set(said, { ...cred, sad: s })
        } else {
            said = acdcSaid({ ...sad, d: label })
            served.set(said, { ...cred, sad })
        }
        sealing.delete(label)
        real.set(label, said)
        return said
    }
    for (const label of Object.keys(creds)) realOf(label)
    return { realOf, served, labels: new Map([...real].map(([label, said]) => [said, label])) }
}

const SEAL = Symbol("sealed fixtures")

function mockSource(
    creds: Record<string, VleiCredential>,
    keyStates: Record<string, VleiKeyState> = KEY_STATES,
): VleiCredentialSource {
    const source = {
        authenticatedCredentials: true as const,
        async getCredential(said: string) {
            const c = sealed(creds).served.get(said)
            if (!c) throw new Error(`mockSource: unresolvable ${said}`)
            return c
        },
        async getKeyState(a: string) {
            return keyStates[a]
        },
        [SEAL]: () => sealed(creds),
    }
    return source
}

/** Every SAID in a verdict back to its fixture label, so tests read in labels. */
function relabel<T>(value: T, labels: Map<string, string>): T {
    if (typeof value === "string") {
        let out: string = value
        for (const [said, label] of labels) out = out.split(said).join(label)
        return out as T
    }
    if (Array.isArray(value)) return value.map(v => relabel(v, labels)) as T
    if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, relabel(v, labels)])) as T
    }
    return value
}

/** verifyChain over sealed fixtures, the leaf named and the verdict read by label. */
const verifyChain: typeof verifyChainRaw = async (source, leaf, root, opts) => {
    const seal = (source as { [SEAL]?: () => ReturnType<typeof sealed> })[SEAL]?.()
    if (!seal) return verifyChainRaw(source, leaf, root, opts)
    const verdict = await verifyChainRaw(source, seal.realOf(leaf), root, opts)
    return relabel(verdict, seal.labels)
}

async function newConnectedDemos(): Promise<Demos> {
    const auth = new DemosWebAuth()
    await auth.create()
    const d = new Demos()
    await d.connectWallet(auth.keypair.privateKey as Uint8Array)
    return d
}

const keyControl = (tx: ProposedTx) => ({
    agentAid: AGENT_AID,
    ok: true,
    challengeDigest: "ch".repeat(16),
    boundTxDigest: txDigest(tx),
})

describe("vLEI verifyChain (injected source)", () => {
    it("passes a valid agent-authority chain to the trusted root", async () => {
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, {
            proposedTx: IN_SCOPE_TX,
            keyControl: keyControl(IN_SCOPE_TX),
            timestamp: FIXED_TS,
        })
        expect(v.ok).toBe(true)
        expect(v.reachedRoot).toBe(true)
        expect(v.reasons).toEqual([])
        expect(v.delegation?.ok).toBe(true)
        expect(v.scope?.ok).toBe(true)
        expect(v.keyControl?.boundToTx).toBe(true)
        expect(v.chain.map(n => n.schemaName)).toEqual(["AGENT_AUTHORITY", "LE", "QVI"])
    })

    it("fails closed on an agent-authority credential that names no agent", async () => {
        const creds = baseCreds()
        const { i: _dropped, ...attributes } = (creds[AA_SAID].sad as any).a
        ;(creds[AA_SAID].sad as any).a = attributes
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, {
            proposedTx: IN_SCOPE_TX,
            keyControl: keyControl(IN_SCOPE_TX),
            timestamp: FIXED_TS,
        })
        expect(v.ok).toBe(false)
        expect(v.delegation).toBeUndefined()
        expect(v.reasons.some(r => r.includes("names no delegated agent AID"))).toBe(true)
    })

    it("fails against a WRONG trusted root", async () => {
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, aid("Z"), { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reachedRoot).toBe(false)
    })

    it("fails closed on a revoked credential (TEL status 1)", async () => {
        const creds = baseCreds()
        creds[LE_SAID].status = { s: "1" }
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reasons.some(r => r.includes("status=1"))).toBe(true)
    })

    it("rejects an over-limit tx via authorityScope", async () => {
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, {
            proposedTx: { ...IN_SCOPE_TX, amount: "9999999" },
            timestamp: FIXED_TS,
        })
        expect(v.ok).toBe(false)
        expect(v.scope?.ok).toBe(false)
    })

    it("rejects a replayed key-control proof (bound to a different tx)", async () => {
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, {
            proposedTx: { ...IN_SCOPE_TX, amount: "500000" },
            keyControl: keyControl(IN_SCOPE_TX), // bound to the 250000 tx
            timestamp: FIXED_TS,
        })
        expect(v.ok).toBe(false)
        expect(v.keyControl?.boundToTx).toBe(false)
    })

    it("is deterministic — same inputs, same recordDigest", async () => {
        const a = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, { proposedTx: IN_SCOPE_TX, timestamp: FIXED_TS })
        const b = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, { proposedTx: IN_SCOPE_TX, timestamp: FIXED_TS })
        expect(a.recordDigest).toBe(b.recordDigest)
    })

    it("fails closed when the source substitutes a credential (SAID mismatch)", async () => {
        // The source answers getCredential(LE_SAID) with an ACDC whose own sad.d
        // is something else — a substituted / disconnected chain.
        const creds = baseCreds()
        creds[LE_SAID] = { ...creds[LE_SAID], sad: { ...creds[LE_SAID].sad, d: aid("X") } }
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reasons.some(r => r.includes("SAID mismatch"))).toBe(true)
    })

    it("fails closed on broken issuer→issuee lineage (I2I edge)", async () => {
        // LE claims a different issuer than QVI's issuee: the authority was never
        // actually delegated QVI → LE, even though every SAID and schema lines up.
        const creds = baseCreds()
        creds[LE_SAID] = { ...creds[LE_SAID], sad: { ...creds[LE_SAID].sad, i: aid("X") } }
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reasons.some(r => r.includes("issuer-to-issuee"))).toBe(true)
    })

    it("fails closed on a malformed authorityScope limit (no silent skip)", async () => {
        const creds = baseCreds()
        const aa = creds[AA_SAID]
        aa.sad.a = {
            ...aa.sad.a,
            authorityScope: { ...AUTHORITY_SCOPE, perTransactionLimit: { amount: "not-a-number", currency: "USD" } },
        }
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { proposedTx: IN_SCOPE_TX, timestamp: FIXED_TS })
        expect(v.scope?.ok).toBe(false)
        expect(v.reasons.some(r => r.includes("unparseable amount"))).toBe(true)
    })

    it("fails closed when a presenter relabels an I2I edge as NI2I to forge lineage", async () => {
        // The forgery the pinned-operator rule blocks: an attacker who is NOT the QVI's
        // issuee mints an LE credential pointing at the real QVI credential and marks the
        // `qvi` edge NI2I so the issuer→issuee check would be skipped. The operator is
        // pinned by governance (I2I), so this is rejected, not accepted.
        const creds = baseCreds()
        creds[LE_SAID] = {
            ...creds[LE_SAID],
            sad: { ...creds[LE_SAID].sad, i: aid("X"), e: { qvi: { n: QVI_SAID, o: "NI2I" } } },
        }
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reasons.some(r => r.includes("contradicts the pinned"))).toBe(true)
        expect(v.reasons.some(r => r.includes("issuer-to-issuee"))).toBe(true)
    })

    it("fails closed when the scope sets a limit but the transaction omits the amount", async () => {
        const { amount: _amount, ...noAmountTx } = IN_SCOPE_TX
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, {
            proposedTx: noAmountTx,
            timestamp: FIXED_TS,
        })
        expect(v.scope?.ok).toBe(false)
        expect(v.reasons.some(r => r.includes("declares no amount"))).toBe(true)
    })

    it("fails closed when the scope restricts corridors but the transaction omits one", async () => {
        const { corridor: _corridor, ...noCorridorTx } = IN_SCOPE_TX
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, {
            proposedTx: noCorridorTx,
            timestamp: FIXED_TS,
        })
        expect(v.scope?.ok).toBe(false)
        expect(v.reasons.some(r => r.includes("restricts corridors but the transaction declares no corridor"))).toBe(true)
    })

    it("fails closed when the scope restricts networks but the transaction omits one", async () => {
        const { network: _network, ...noNetworkTx } = IN_SCOPE_TX
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, {
            proposedTx: noNetworkTx,
            timestamp: FIXED_TS,
        })
        expect(v.scope?.ok).toBe(false)
        expect(v.reasons.some(r => r.includes("relying networks but the transaction declares no network"))).toBe(true)
    })

    it("rejects forged lineage even when the presenter declares NI2I", async () => {
        const creds = baseCreds()
        creds[LE_SAID].sad.i = aid("X")
        creds[LE_SAID].sad.e!.qvi.o = "NI2I"
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.reachedRoot).toBe(true)
        expect(v.delegation?.ok).toBe(true)
        expect(v.ok).toBe(false)
        expect(v.reasons.some(r => r.includes("operator"))).toBe(true)
    })

    it.each([
        [LE_SAID, "qvi"],
        [AA_SAID, "le"],
    ])("rejects an unexpected NI2I operator on %s's %s edge", async (said, edge) => {
        const creds = baseCreds()
        creds[said].sad.e![edge].o = "NI2I"
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
    })

    it("rejects an operator outside the modelled I2I/NI2I set", async () => {
        const creds = baseCreds()
        creds[LE_SAID].sad.e!.qvi.o = "XYZ"
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reasons.some(r => r.includes("operator 'XYZ' contradicts the pinned 'I2I'"))).toBe(true)
    })

    it.each(["direct", "authorised"] as const)("preserves Flow 2 with a %s ECR and checks LE revocation", async variant => {
        const creds = flow2Creds(variant)
        const source = mockSource(creds)
        const valid = await verifyChain(source, AA_SAID, GLEIF_ROOT, { proposedTx: IN_SCOPE_TX, timestamp: FIXED_TS })
        expect(valid.ok).toBe(true)
        expect(valid.reasons).toEqual([])
        expect(valid.chain.some(n => n.said === LE_SAID)).toBe(true)
        creds[LE_SAID].status = { s: "1" }
        const revoked = await verifyChain(source, AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(revoked.ok).toBe(false)
        expect(revoked.reasons.some(r => r.includes("status=1"))).toBe(true)
    })

    it.each(["corridor", "network", "amount", "currency"] as const)("rejects a restricted tx with omitted %s", async field => {
        const tx = { ...IN_SCOPE_TX }
        delete tx[field]
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, { proposedTx: tx, timestamp: FIXED_TS })
        expect(v.scope?.ok).toBe(false)
        expect(v.ok).toBe(false)
        expect(v.scope?.reasons.some(r => r.includes(field))).toBe(true)
    })

    it("rejects a type-only tx when amount, corridor and network are restricted", async () => {
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, {
            proposedTx: { type: IN_SCOPE_TX.type }, timestamp: FIXED_TS,
        })
        expect(v.scope?.ok).toBe(false)
        expect(v.ok).toBe(false)
        for (const field of ["amount", "corridor", "network", "currency"]) {
            expect(v.scope?.reasons.some(r => r.includes(field))).toBe(true)
        }
    })

    it("keeps absent scope restrictions unconstrained", async () => {
        const creds = baseCreds()
        creds[AA_SAID].sad.a!.authorityScope = { transactionTypes: AUTHORITY_SCOPE.transactionTypes }
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, {
            proposedTx: { type: IN_SCOPE_TX.type }, timestamp: FIXED_TS,
        })
        expect(v.scope?.ok).toBe(true)
        expect(v.ok).toBe(true)
    })
})

describe("vLEI agent-authority is bound to the legal entity", () => {
    const ATTACKER_AID = aid("X")
    const ROGUE_AGENT_AID = aid("Y")
    const OTHER_LEI = "5493001KJTIIGC8Y1R12"
    const notTheEntity = (issuer: string, entity: string) => (r: string) =>
        r.includes(`agent-authority issuer ${issuer} is not the legal entity ${entity}`)

    /** An AID the attacker controls, issuing to an agent it delegated itself. */
    function forgeAa(creds: Record<string, VleiCredential>, issuer: string, agent: string, delegator: string) {
        creds[AA_SAID].sad.i = issuer
        creds[AA_SAID].sad.a = {
            ...creds[AA_SAID].sad.a,
            i: agent,
            authorityScope: { ...AUTHORITY_SCOPE, perTransactionLimit: { amount: "999999999999", currency: "USD" } },
        }
        return { ...KEY_STATES, [issuer]: { d: `ks-${issuer}` }, [agent]: { d: `ks-${agent}`, di: delegator } }
    }

    it("passes a legitimate Flow 1 chain with the delegator bound to the legal entity", async () => {
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, {
            proposedTx: IN_SCOPE_TX, keyControl: keyControl(IN_SCOPE_TX), timestamp: FIXED_TS,
        })
        expect(v.reasons).toEqual([])
        expect(v.ok).toBe(true)
        expect(v.delegation).toEqual({ agentAid: AGENT_AID, delegator: LE_AID, expectedDelegator: LE_AID, ok: true })
    })

    it.each(["direct", "authorised"] as const)("passes a legitimate Flow 2 chain with a %s ECR", async variant => {
        const v = await verifyChain(mockSource(flow2Creds(variant)), AA_SAID, GLEIF_ROOT, {
            proposedTx: IN_SCOPE_TX, keyControl: keyControl(IN_SCOPE_TX), timestamp: FIXED_TS,
        })
        expect(v.reasons).toEqual([])
        expect(v.ok).toBe(true)
        expect(v.delegation).toEqual({ agentAid: AGENT_AID, delegator: LE_AID, expectedDelegator: LE_AID, ok: true })
    })

    it.each(["direct", "authorised"] as const)(
        "rejects a Flow 2 agent-authority issued by an unrelated AID against a real %s ECR",
        async variant => {
            const creds = flow2Creds(variant)
            const keyStates = forgeAa(creds, ATTACKER_AID, ROGUE_AGENT_AID, ATTACKER_AID)
            const v = await verifyChain(mockSource(creds, keyStates), AA_SAID, GLEIF_ROOT, {
                proposedTx: { ...IN_SCOPE_TX, amount: "999999999" }, timestamp: FIXED_TS,
            })
            expect(v.ok).toBe(false)
            expect(v.reasons.some(notTheEntity(ATTACKER_AID, LE_AID))).toBe(true)
            expect(v.delegation).toMatchObject({ delegator: ATTACKER_AID, expectedDelegator: LE_AID, ok: false })
        },
    )

    it("rejects sub-delegation: the entity's own agent issuing authority to an AID it delegated", async () => {
        const SUB_AGENT_AID = aid("S")
        const creds = flow2Creds("direct")
        const keyStates = forgeAa(creds, AGENT_AID, SUB_AGENT_AID, AGENT_AID)
        const v = await verifyChain(mockSource(creds, keyStates), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reasons.some(notTheEntity(AGENT_AID, LE_AID))).toBe(true)
        expect(v.delegation).toMatchObject({ delegator: AGENT_AID, expectedDelegator: LE_AID, ok: false })
    })

    it("rejects a Flow 1 agent-authority issued by a non-entity AID over an `le` edge", async () => {
        const creds = baseCreds()
        const keyStates = forgeAa(creds, ATTACKER_AID, ROGUE_AGENT_AID, ATTACKER_AID)
        const v = await verifyChain(mockSource(creds, keyStates), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reasons.some(notTheEntity(ATTACKER_AID, LE_AID))).toBe(true)
        expect(v.delegation).toMatchObject({ expectedDelegator: LE_AID, ok: false })
    })

    it("rejects an agent delegated by someone other than the legal entity, even when the entity issued the AA", async () => {
        const keyStates = { ...KEY_STATES, [AGENT_AID]: { d: "ksA", di: ATTACKER_AID } }
        const v = await verifyChain(mockSource(flow2Creds("direct"), keyStates), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.delegation).toMatchObject({ delegator: ATTACKER_AID, expectedDelegator: LE_AID, ok: false })
    })

    it.each(["direct", "authorised"] as const)("rejects a %s ECR whose LEI is not the legal entity's", async variant => {
        const creds = flow2Creds(variant)
        creds[ECR_SAID].sad.a!.LEI = OTHER_LEI
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reasons.some(r => r.includes(`ECR LEI ${OTHER_LEI} != legal entity LEI ${LE_LEI}`))).toBe(true)
    })

    it("rejects an ECR_AUTH whose LEI is not the legal entity's", async () => {
        const creds = flow2Creds("authorised")
        creds[ECR_AUTH_SAID].sad.a!.LEI = OTHER_LEI
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reasons.some(r => r.includes(`ECR_AUTH LEI ${OTHER_LEI} != legal entity LEI ${LE_LEI}`))).toBe(true)
    })

    it("rejects an ECR that carries no LEI (fail-closed)", async () => {
        const creds = flow2Creds("direct")
        delete creds[ECR_SAID].sad.a!.LEI
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reasons.some(r => r.includes(`ECR LEI none != legal entity LEI ${LE_LEI}`))).toBe(true)
    })

    it("rejects an agent-authority that names a different LEI than its legal entity", async () => {
        const creds = baseCreds()
        creds[AA_SAID].sad.a!.LEI = OTHER_LEI
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reasons.some(r => r.includes(`AGENT_AUTHORITY LEI ${OTHER_LEI} != legal entity LEI ${LE_LEI}`))).toBe(true)
    })

    it("rejects an entity's authority pointing at another legal entity's officer ECR", async () => {
        // Entity A issues the AA, but references an ECR that lives under entity B:
        // the LE reached through the ECR is B, so A is not the granting entity.
        const OTHER_LE_AID = aid("M")
        const OTHER_LE_SAID = "EotherLeSaid"
        const creds = flow2Creds("direct")
        creds[OTHER_LE_SAID] = {
            sad: {
                d: OTHER_LE_SAID, s: VLEI_SCHEMAS.LE, i: QVI_AID,
                a: { i: OTHER_LE_AID, LEI: OTHER_LEI }, e: { qvi: { n: QVI_SAID } },
            },
            status: { s: "0" },
        }
        creds[ECR_SAID].sad.i = OTHER_LE_AID
        creds[ECR_SAID].sad.a!.LEI = OTHER_LEI
        creds[ECR_SAID].sad.e = { le: { n: OTHER_LE_SAID } }
        const keyStates = { ...KEY_STATES, [OTHER_LE_AID]: { d: "ksM" } }
        const v = await verifyChain(mockSource(creds, keyStates), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reasons.some(notTheEntity(LE_AID, OTHER_LE_AID))).toBe(true)
        expect(v.delegation).toMatchObject({ delegator: LE_AID, expectedDelegator: OTHER_LE_AID, ok: false })
    })

    it("rejects an agent-authority whose lineage never reaches a legal-entity vLEI", async () => {
        const creds = flow2Creds("direct")
        delete creds[LE_SAID]
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reasons.some(r => r.includes("does not chain to a legal-entity vLEI"))).toBe(true)
        expect(v.delegation?.ok).toBe(false)
    })
})

describe("JCS canonicalization (NFC hardening)", () => {
    it("rejects objects whose keys collide under NFC normalisation", () => {
        // U+00E9 (precomposed) and U+0065 U+0301 (decomposed) NFC-normalise
        // to the same key, so this object carries two keys that collide.
        const k1 = "\u00E9"
        const k2 = "e\u0301"
        const collide: Record<string, number> = { [k1]: 2, [k2]: 3 }
        expect(Object.keys(collide)).toHaveLength(2)
        expect(k1.normalize("NFC")).toBe(k2.normalize("NFC"))
        expect(() => jcsCanonicalize(collide)).toThrow(/collision/)
    })

    it("still canonicalises ordinary objects (keys sorted)", () => {
        expect(jcsCanonicalize({ b: 1, a: 2 })).toBe("{\"a\":2,\"b\":1}")
    })
})

describe("vLEI attestation (build / sign / verify)", () => {
    let demos: Demos
    let attesterClaim: ClaimReference
    let verdict: VleiVerdict

    beforeAll(async () => {
        demos = await newConnectedDemos()
        attesterClaim = demosClaimRefForAddress(await demos.getEd25519Address())
        verdict = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, {
            proposedTx: IN_SCOPE_TX,
            keyControl: keyControl(IN_SCOPE_TX),
            timestamp: FIXED_TS,
        })
    })

    it("signing bytes carry the domain prefix and a 64-char digest", () => {
        const unsigned = buildAttestation(verdict, attesterClaim, { boundAt: 1700000000000 })
        const str = new TextDecoder().decode(attestationSigningBytes(unsigned))
        expect(str.startsWith(ATTESTATION_DOMAIN_PREFIX)).toBe(true)
        expect(str.length).toBe(ATTESTATION_DOMAIN_PREFIX.length + 64)
    })

    it("builds a signed positive attestation that verifies", async () => {
        const att = await signAttestation(buildAttestation(verdict, attesterClaim, { boundAt: 1700000000000 }), demos)
        expect(att.subjectClaim).toBe(`vlei:${LE_LEI}`)
        expect(att.agentClaim).toBe(`keri:${AGENT_AID}`)
        expect(att.attesterClaim).toBe(attesterClaim)
        expect(att.verified).toBe(true)
        expect(att.scopeOk).toBe(true)
        expect(att.txDigest).toBe(txDigest(IN_SCOPE_TX))
        expect(att.signature.startsWith("0x")).toBe(true)
        expect(verifyAttestation(att)).toBe(true)
        // digest-only: no raw credential contents leak into the attestation
        expect(JSON.stringify(att)).not.toContain("authorityScope")
        expect(JSON.stringify(att)).not.toContain("personLegalName")
    })

    it("rejects a demos-scheme mismatch on attesterClaim", () => {
        expect(() => buildAttestation(verdict, "eip155:0x1234" as ClaimReference)).toThrow(/demos:/)
    })

    describe("anchorAttestation", () => {
        function stubChain(broadcastResult: unknown) {
            const d = demos as any
            const saved = {
                sign: d.sign,
                confirm: d.confirm,
                broadcast: d.broadcast,
                getAddressNonce: d.getAddressNonce,
                _nonceReserver: d._nonceReserver,
            }
            const seen: { nonce?: number } = {}
            d.getAddressNonce = async () => 4
            d.sign = async (tx: any) => {
                seen.nonce = tx.content.nonce
                return { ...tx, hash: "0xanchor" }
            }
            d.confirm = async () => ({ result: 200, response: { data: { valid: true } } })
            d.broadcast = async () => broadcastResult
            return { seen, restore: () => Object.assign(d, saved) }
        }

        it("throws a refusal when the node says no, instead of reporting it anchored", async () => {
            const att = await signAttestation(buildAttestation(verdict, attesterClaim, { boundAt: 1700000000000 }), demos)
            const chain = stubChain({ result: 400, response: "Nonce already used" })
            try {
                const err = await anchorAttestation(att, demos).catch(e => e)
                expect(err).toBeInstanceOf(AnchorBroadcastError)
                expect(err.outcome).toBe("refused")
                expect(err.txHash).toBe("0xanchor")
                expect(err.message).toContain("Nonce already used")
            } finally {
                chain.restore()
            }
        })

        it("reports an unknown outcome, with the hash, when the broadcast may still have landed", async () => {
            const att = await signAttestation(buildAttestation(verdict, attesterClaim, { boundAt: 1700000000000 }), demos)
            for (const reply of [
                { result: 500, response: new Error("socket hang up") },
                { result: 502, response: "Bad Gateway" },
                undefined,
            ]) {
                const chain = stubChain(reply)
                try {
                    const err = await anchorAttestation(att, demos).catch(e => e)
                    expect(err).toBeInstanceOf(AnchorBroadcastError)
                    expect(err.outcome).toBe("unknown")
                    expect(err.txHash).toBe("0xanchor")
                    expect(err.storageAddress).toBeTruthy()
                } finally {
                    chain.restore()
                }
            }
        })

        it("returns the anchor once the node accepts it", async () => {
            const att = await signAttestation(buildAttestation(verdict, attesterClaim, { boundAt: 1700000000000 }), demos)
            const chain = stubChain({ result: 200, response: { message: "ok" } })
            try {
                const res = await anchorAttestation(att, demos)
                expect(res.txHash).toBe("0xanchor")
                expect(chain.seen.nonce).toBe(5)
            } finally {
                chain.restore()
            }
        })

        it("draws the nonce from the auto-nonce reserver when it is on", async () => {
            const att = await signAttestation(buildAttestation(verdict, attesterClaim, { boundAt: 1700000000000 }), demos)
            const chain = stubChain({ result: 200, response: {} })
            ;(demos as any)._nonceReserver = () => async () => 42
            try {
                await anchorAttestation(att, demos)
                expect(chain.seen.nonce).toBe(42)
            } finally {
                chain.restore()
            }
        })
    })

    describe("tamper detection", () => {
        let att: VleiAttestation
        beforeAll(async () => {
            att = await signAttestation(buildAttestation(verdict, attesterClaim, { boundAt: 1700000000000 }), demos)
        })
        it("accepts the untampered baseline", () => expect(verifyAttestation(att)).toBe(true))
        it("rejects tampered subjectClaim", () => expect(verifyAttestation({ ...att, subjectClaim: "vlei:000000000000000000FF" })).toBe(false))
        it("rejects tampered recordDigest", () => expect(verifyAttestation({ ...att, recordDigest: "deadbeef" })).toBe(false))
        it("rejects a flipped verified flag", () => expect(verifyAttestation({ ...att, verified: !att.verified })).toBe(false))
        it("rejects tampered boundAt", () => expect(verifyAttestation({ ...att, boundAt: att.boundAt + 1 })).toBe(false))
        it("rejects a swapped attesterClaim (different key)", async () => {
            const other = await newConnectedDemos()
            const otherClaim = demosClaimRefForAddress(await other.getEd25519Address())
            expect(verifyAttestation({ ...att, attesterClaim: otherClaim })).toBe(false)
        })
        it("rejects a zero signature", () => expect(verifyAttestation({ ...att, signature: "0x" + "00".repeat(64) })).toBe(false))
    })

    it("builds a valid NEGATIVE attestation from a failed verdict", async () => {
        const failed = await verifyChain(mockSource(baseCreds()), AA_SAID, aid("Z"), { timestamp: FIXED_TS })
        expect(failed.ok).toBe(false)
        const att = await signAttestation(buildAttestation(failed, attesterClaim, { boundAt: 1700000000000 }), demos)
        expect(att.verified).toBe(false)
        expect(verifyAttestation(att)).toBe(true)
    })
})

describe("attestationProgramName injectivity", () => {
    it("does not collide when subjectClaim or recordDigest contains a colon", () => {
        expect(attestationProgramName("vlei:a:b" as ClaimReference, "c")).not.toBe(
            attestationProgramName("vlei:a" as ClaimReference, "b:c"),
        )
    })
})

describe("resolveAttestation (mocked substrate)", () => {
    const RPC = "https://rpc.test"
    let demos: Demos
    let attesterClaim: ClaimReference
    let att: VleiAttestation

    beforeAll(async () => {
        demos = await newConnectedDemos()
        attesterClaim = demosClaimRefForAddress(await demos.getEd25519Address())
        const verdict = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, { proposedTx: IN_SCOPE_TX, timestamp: FIXED_TS })
        att = await signAttestation(buildAttestation(verdict, attesterClaim, { boundAt: 1700000000000 }), demos)
    })
    afterEach(() => jest.restoreAllMocks())

    const spItem = (storageAddress: string) => ({ storageAddress, programName: "", encoding: "json", sizeBytes: 0, storageLocation: "onchain", createdAt: "", updatedAt: "" })
    const spRecord = (owner: string, data: Record<string, unknown>) => ({ storageAddress: "x", owner, programName: "", encoding: "json", data, metadata: null, storageLocation: "onchain", sizeBytes: 0, createdAt: "", updatedAt: "" })

    it("returns the anchored attestation when signature + owner check pass", async () => {
        const ownerHex = await demos.getEd25519Address()
        jest.spyOn(StorageProgram, "searchByName").mockResolvedValue([spItem("stor-valid")] as any)
        jest.spyOn(StorageProgram, "getByAddress").mockResolvedValue(spRecord(ownerHex, att as unknown as Record<string, unknown>) as any)
        const resolved = await resolveAttestation(att.subjectClaim, att.recordDigest, RPC, { trustedAttesters: [attesterClaim] })
        expect(resolved?.subjectClaim).toBe(att.subjectClaim)
    })

    it("rejects a candidate whose SP owner is not the attester", async () => {
        const other = await newConnectedDemos()
        jest.spyOn(StorageProgram, "searchByName").mockResolvedValue([spItem("stor-impostor")] as any)
        jest.spyOn(StorageProgram, "getByAddress").mockResolvedValue(spRecord(await other.getEd25519Address(), att as unknown as Record<string, unknown>) as any)
        const resolved = await resolveAttestation(att.subjectClaim, att.recordDigest, RPC, { trustedAttesters: [attesterClaim] })
        expect(resolved).toBeNull()
    })

    it("skips a malformed candidate and keeps iterating (DoS resistance)", async () => {
        const ownerHex = await demos.getEd25519Address()
        jest.spyOn(StorageProgram, "searchByName").mockResolvedValue([spItem("stor-bad"), spItem("stor-good")] as any)
        jest.spyOn(StorageProgram, "getByAddress").mockImplementation(async (_rpc: string, addr: string) => {
            if (addr === "stor-bad") return spRecord("not-a-hex-address", att as unknown as Record<string, unknown>) as any
            return spRecord(ownerHex, att as unknown as Record<string, unknown>) as any
        })
        const resolved = await resolveAttestation(att.subjectClaim, att.recordDigest, RPC, { trustedAttesters: [attesterClaim] })
        expect(resolved?.subjectClaim).toBe(att.subjectClaim)
    })

    it("never returns a validly anchored attestation from an untrusted attester", async () => {
        // A self-consistent squatter: own key signs, own wallet owns the SP.
        const squatter = await newConnectedDemos()
        const squatterClaim = demosClaimRefForAddress(await squatter.getEd25519Address())
        const verdict = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, { proposedTx: IN_SCOPE_TX, timestamp: FIXED_TS })
        const forged = await signAttestation(buildAttestation(verdict, squatterClaim, { boundAt: 1700000000000 }), squatter)
        expect(verifyAttestation(forged)).toBe(true)
        const ownerHex = await demos.getEd25519Address()
        const squatterHex = await squatter.getEd25519Address()
        jest.spyOn(StorageProgram, "searchByName").mockResolvedValue([spItem("stor-squat"), spItem("stor-real")] as any)
        jest.spyOn(StorageProgram, "getByAddress").mockImplementation(async (_rpc: string, addr: string) => {
            if (addr === "stor-squat") return spRecord(squatterHex, forged as unknown as Record<string, unknown>) as any
            return spRecord(ownerHex, att as unknown as Record<string, unknown>) as any
        })
        const resolved = await resolveAttestation(att.subjectClaim, att.recordDigest, RPC, { trustedAttesters: [attesterClaim] })
        expect(resolved?.attesterClaim).toBe(attesterClaim)

        jest.spyOn(StorageProgram, "searchByName").mockResolvedValue([spItem("stor-squat")] as any)
        await expect(
            resolveAttestation(att.subjectClaim, att.recordDigest, RPC, { trustedAttesters: [attesterClaim] }),
        ).resolves.toBeNull()
    })

    it("accepts a trusted attester given as a bare (0x-prefixed, mixed-case) address", async () => {
        const ownerHex = await demos.getEd25519Address()
        jest.spyOn(StorageProgram, "searchByName").mockResolvedValue([spItem("stor-valid")] as any)
        jest.spyOn(StorageProgram, "getByAddress").mockResolvedValue(spRecord(ownerHex, att as unknown as Record<string, unknown>) as any)
        const bare = "0x" + ownerHex.replace(/^0x/i, "").toUpperCase()
        const resolved = await resolveAttestation(att.subjectClaim, att.recordDigest, RPC, { trustedAttesters: [bare] })
        expect(resolved?.subjectClaim).toBe(att.subjectClaim)
    })

    it("refuses to resolve without a trusted attester set", async () => {
        await expect(
            resolveAttestation(att.subjectClaim, att.recordDigest, RPC, { trustedAttesters: [] }),
        ).rejects.toThrow(/trustedAttesters/)
    })

    it("returns null when no candidate exists", async () => {
        jest.spyOn(StorageProgram, "searchByName").mockResolvedValue([] as any)
        await expect(resolveAttestation(att.subjectClaim, att.recordDigest, RPC, { trustedAttesters: [attesterClaim] })).resolves.toBeNull()
    })
})

describe("DACS-2 VerifyResult mapping (vet recipe output)", () => {
    let demos: Demos
    let attesterClaim: ClaimReference
    const ref: AttestationRef = {
        anchor: { kind: "storage-program", locator: "0xSTORAGE" },
        contentHash: "a".repeat(64),
    }

    beforeAll(async () => {
        demos = await newConnectedDemos()
        attesterClaim = demosClaimRefForAddress(await demos.getEd25519Address())
    })

    it("maps a passing verdict to a DACS-2 VerifyResult (§7.5)", async () => {
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, { proposedTx: IN_SCOPE_TX, timestamp: FIXED_TS })
        const vr = toVerifyResult(v, ref, { verifiedAt: 1700000000000 })
        expect(vr.resultVersion).toBe("1")
        expect(vr.scheme).toBe("vlei")
        expect(vr.identifier).toBe(LE_LEI)
        expect(vr.method).toBe("verifiable-credential")
        expect(vr.decision).toBe("pass")
        expect(vr.data?.lei).toBe(LE_LEI)
        expect(vr.data?.agentAuthorityValid).toBe(true)
        expect(vr.data?.scopeOk).toBe(true)
        // §7.5 public-anchor minimisation: predicate outcomes + public GLEIF data only
        expect(JSON.stringify(vr.data)).not.toContain("authorityScope")
        expect(JSON.stringify(vr.data)).not.toContain("personLegalName")
    })

    it("maps a wrong-root verdict to decision 'fail'", async () => {
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, aid("Z"), { timestamp: FIXED_TS })
        expect(toVerifyResult(v, ref, { verifiedAt: 1700000000000 }).decision).toBe("fail")
    })

    it("treats a key state the source returns as missing like one it failed to fetch", async () => {
        // No key states at all: the agent's delegation cannot be judged yet.
        const v = await verifyChain(mockSource(baseCreds(), {}), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reasons.some(r => r.includes("unresolvable key state"))).toBe(true)
        expect(toVerifyResult(v, ref, { verifiedAt: 1700000000000 }).decision).toBe("error")
    })

    it("maps an unresolvable-leaf verdict to decision 'error'", async () => {
        const v = await verifyChain(mockSource({}), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        // chain is empty on a transport error → the caller supplies the vetted LEI
        expect(toVerifyResult(v, ref, { verifiedAt: 1700000000000, subjectLei: LE_LEI }).decision).toBe("error")
    })

    it("signs + verifies the VerifyResult (dacs-verifyresult:v1, Base64URL)", async () => {
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        const vr = toVerifyResult(v, ref, { verifiedAt: 1700000000000 })
        const signed = await signVerifyResult(vr, attesterClaim, demos)
        expect(signed.signature?.algorithm).toBe("ed25519")
        expect(signed.signature?.signer).toBe(attesterClaim)
        expect(signed.signature?.value).not.toMatch(/[+/=]/) // Base64URL, unpadded
        expect(verifyVerifyResultSignature(signed)).toBe(true)
        // tamper the decision → signature no longer verifies
        expect(verifyVerifyResultSignature({ ...signed, decision: "fail" })).toBe(false)
    })

    it("attestationRefFor builds a §7.5.2 storage-program ref", async () => {
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        const signedAtt = await signAttestation(buildAttestation(v, attesterClaim, { boundAt: 1700000000000 }), demos)
        const r = attestationRefFor(signedAtt, { storageAddress: "0xABC" })
        expect(r.anchor).toEqual({ kind: "storage-program", locator: "0xABC" })
        expect(r.contentHash).toMatch(/^[0-9a-f]{64}$/)
        expect(r.signer).toBe(attesterClaim)
    })

    // Conformance vs DACS-Standard/conformance goldens (read at authoring time):
    it("VerifyResult field set matches the §7.5 golden shape", async () => {
        // vectors/security/claim-requirement-qualification-v0.3.json golden keys
        const golden = new Set([
            "resultVersion", "scheme", "identifier", "recipeVersion", "method",
            "decision", "reason", "attestation", "data", "fetchedAt", "verifiedAt",
            "validUntil", "signature",
        ])
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, { proposedTx: IN_SCOPE_TX, timestamp: FIXED_TS })
        const vr = await signVerifyResult(
            toVerifyResult(v, ref, { verifiedAt: 1700000000000, validUntil: 1700000060000 }),
            attesterClaim,
            demos,
        )
        for (const k of Object.keys(vr)) expect(golden.has(k)).toBe(true)
        // AttestationRef nested shape (§7.5.2)
        expect(Object.keys(vr.attestation).sort()).toEqual(["anchor", "contentHash"].sort())
        expect(Object.keys(vr.attestation.anchor).sort()).toEqual(["kind", "locator"])
        expect(Object.keys(vr.signature!).sort()).toEqual(["algorithm", "signer", "value"])
    })

    it("canonical form is NFC-normalised (CORE §B.2 CF-1)", async () => {
        // Same legal name, precomposed (NFC) vs decomposed (NFD) — must hash identically.
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        const base = toVerifyResult(v, ref, { verifiedAt: 1700000000000 })
        const precomposed = { ...base, data: { ...base.data, legalName: "M\u00FCller GmbH" } } // U+00FC
        const decomposed = { ...base, data: { ...base.data, legalName: "Mu\u0308ller GmbH" } } // u + U+0308
        expect(precomposed.data!.legalName).not.toBe(decomposed.data!.legalName) // different bytes in
        const a = Buffer.from(verifyResultSigningBytes(precomposed)).toString()
        const b = Buffer.from(verifyResultSigningBytes(decomposed)).toString()
        expect(a).toBe(b) // ...identical canonical/signing bytes out
    })
})

// ─────────────────────────────────────────────────────────────────────────────
// DACS conformance — checked against DACS-Standard/conformance goldens.
// AttestationRef cases vendored verbatim from
// vectors/security/artifact-reference-shapes-v0.1 (set hash
// 155ef1e2ab1aa0dbb4dba23d1e1ee20b854bab8034029b4ebd0c87ad4014f858); re-vendor
// if §7.5.2 changes. Contents are 32-byte hex placeholders, so 64 'a'/'b'/… is
// the golden's own value, not a stand-in.
// ─────────────────────────────────────────────────────────────────────────────
describe("DACS conformance (§7.5.2 AttestationRef / §7.5 VerifyResult)", () => {
    // The closed VerificationMethod registry (DACS-2-VET §7).
    const DACS2_METHOD_KINDS = new Set([
        "verifiable-credential", "tlsnotary", "zktls", "consensus-backed-proxy",
        "oauth-attested", "evm-rpc", "domain-tls-control", "self-signed", "demos-gcr-domain",
    ])

    const GOLDEN_ATTESTATION_REFS: Array<{ name: string; expected: "pass" | "fail"; value: unknown }> = [
        { name: "storage-program", expected: "pass", value: { anchor: { kind: "storage-program", locator: "dacs4:evidence:job-308:rail:0" }, contentHash: "a".repeat(64), signer: "did:demos:orchestrator" } },
        { name: "ipfs", expected: "pass", value: { anchor: { kind: "ipfs", locator: "bafybeigdyrzt" }, contentHash: "b".repeat(64) } },
        { name: "https", expected: "pass", value: { anchor: { kind: "https", locator: "https://example.test/dacs/evidence/308" }, contentHash: "c".repeat(64) } },
        { name: "legacy-flat-kind-id-rejected", expected: "fail", value: { kind: "dacs-4-evidence", name: "evidence-job-308", contentHash: "d".repeat(64) } },
    ]

    const ATTESTATION_ANCHOR_KINDS = new Set(["storage-program", "ipfs", "https"])
    // §7.5.2 wire shape: exactly { anchor:{kind,locator}, contentHash, signer? } —
    // the legacy flat { kind, name, contentHash } MUST NOT satisfy it.
    function isValidAttestationRef(v: unknown): boolean {
        if (typeof v !== "object" || v === null) return false
        const o = v as Record<string, unknown>
        if (!Object.keys(o).every(k => k === "anchor" || k === "contentHash" || k === "signer")) return false
        if (typeof o.contentHash !== "string" || !/^[0-9a-f]{64}$/.test(o.contentHash)) return false
        if ("signer" in o && typeof o.signer !== "string") return false
        if (typeof o.anchor !== "object" || o.anchor === null) return false
        const a = o.anchor as Record<string, unknown>
        if (Object.keys(a).sort().join(",") !== "kind,locator") return false
        return ATTESTATION_ANCHOR_KINDS.has(a.kind as string) && typeof a.locator === "string" && a.locator.length > 0
    }

    let demos: Demos
    let attesterClaim: ClaimReference
    const anchoredRef = async (v: VleiVerdict) =>
        attestationRefFor(await signAttestation(buildAttestation(v, attesterClaim, { boundAt: 1700000000000 }), demos), { storageAddress: "dacs:stor:0xABC" })

    beforeAll(async () => {
        demos = await newConnectedDemos()
        attesterClaim = demosClaimRefForAddress(await demos.getEd25519Address())
    })

    it.each(GOLDEN_ATTESTATION_REFS)("golden AttestationRef $name → $expected", ({ expected, value }) => {
        expect(isValidAttestationRef(value)).toBe(expected === "pass")
    })

    it("attestationRefFor emits the §7.5.2 shape, not the rejected legacy flat one", async () => {
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, { proposedTx: IN_SCOPE_TX, timestamp: FIXED_TS })
        const ref = await anchoredRef(v)
        expect(isValidAttestationRef(ref)).toBe(true)
        expect(ref.anchor.kind).toBe("storage-program")
        expect(ref).not.toHaveProperty("name") // legacy shape markers absent
        expect(ref).not.toHaveProperty("kind")
    })

    it("VerifyResult.method is a member of the closed DACS-2 method registry (§7)", async () => {
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, { proposedTx: IN_SCOPE_TX, timestamp: FIXED_TS })
        const vr = toVerifyResult(v, await anchoredRef(v), { verifiedAt: 1700000000000 })
        expect(DACS2_METHOD_KINDS.has(vr.method)).toBe(true)
        expect(vr.method).toBe("verifiable-credential") // the §7.3.2 method for VC/vLEI claims
    })

    it("decision is one of the §7.5.1 four values across pass/fail/error paths", async () => {
        const FOUR = new Set(["pass", "fail", "indeterminate", "error"])
        const pass = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, { proposedTx: IN_SCOPE_TX, timestamp: FIXED_TS })
        const fail = await verifyChain(mockSource(baseCreds()), AA_SAID, aid("Z"), { timestamp: FIXED_TS })
        const err = await verifyChain(mockSource({}), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        const ref = await anchoredRef(pass)
        expect(toVerifyResult(pass, ref, { verifiedAt: 1 }).decision).toBe("pass")
        expect(toVerifyResult(fail, ref, { verifiedAt: 1, subjectLei: LE_LEI }).decision).toBe("fail")
        expect(toVerifyResult(err, ref, { verifiedAt: 1, subjectLei: LE_LEI }).decision).toBe("error")
        for (const vd of [pass, fail, err]) {
            expect(FOUR.has(toVerifyResult(vd, ref, { verifiedAt: 1, subjectLei: LE_LEI }).decision)).toBe(true)
        }
    })
})

// A chain that reaches the trusted root with every credential issued, but whose
// agent-authority credential was minted by an AID that is not the legal entity.
function forgedAgentAuthorityCreds(): Record<string, VleiCredential> {
    const creds = baseCreds()
    creds[AA_SAID].sad.i = aid("X")
    return creds
}

describe("VerifyResult positive fields never outrun the verdict", () => {
    const ref: AttestationRef = { anchor: { kind: "storage-program", locator: "0xSTORAGE" }, contentHash: "a".repeat(64) }

    it("a forged agent-authority chain claims neither entity nor agent authority", async () => {
        const v = await verifyChain(mockSource(forgedAgentAuthorityCreds()), AA_SAID, GLEIF_ROOT, { proposedTx: IN_SCOPE_TX, timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reachedRoot).toBe(true)
        expect(v.chain.every(n => n.status === "0")).toBe(true)
        const vr = toVerifyResult(v, ref, { verifiedAt: 1, subjectLei: LE_LEI })
        expect(vr.data?.legalEntityVerified).toBe(false)
        expect(vr.data?.agentAuthorityValid).toBe(false)
        expect(vr.data?.scopeOk).toBe(false)
    })

    it("a broken I2I edge (LE not issued by the QVI's issuee) is not a verified legal entity", async () => {
        const creds = baseCreds()
        creds[LE_SAID].sad.i = aid("Y")
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reachedRoot).toBe(true)
        expect(toVerifyResult(v, ref, { verifiedAt: 1, subjectLei: LE_LEI }).data?.legalEntityVerified).toBe(false)
    })

    it("an out-of-scope tx on a genuine chain keeps the entity + authority facts", async () => {
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, {
            proposedTx: { ...IN_SCOPE_TX, corridor: "EUR-JPY" },
            timestamp: FIXED_TS,
        })
        expect(v.ok).toBe(false)
        const vr = toVerifyResult(v, ref, { verifiedAt: 1 })
        expect(vr.decision).toBe("fail")
        expect(vr.data?.legalEntityVerified).toBe(true)
        expect(vr.data?.agentAuthorityValid).toBe(true)
        expect(vr.data?.scopeOk).toBe(false)
    })

    it("a verdict without the chain-level flag claims success only when ok", async () => {
        const v = await verifyChain(mockSource(forgedAgentAuthorityCreds()), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        const { chainOk: _chainOk, ...legacy } = v
        const vr = toVerifyResult(legacy as VleiVerdict, ref, { verifiedAt: 1, subjectLei: LE_LEI })
        expect(vr.data?.legalEntityVerified).toBe(false)
        expect(vr.data?.agentAuthorityValid).toBe(false)
    })
})

describe("DACS-2 decision: contradictions fail, only missing data errors", () => {
    const ref: AttestationRef = { anchor: { kind: "storage-program", locator: "0xSTORAGE" }, contentHash: "a".repeat(64) }
    const decide = (v: VleiVerdict) => toVerifyResult(v, ref, { verifiedAt: 1, subjectLei: LE_LEI })

    it("entity-binding impersonation is a definite 'fail', not a retryable 'error'", async () => {
        const v = await verifyChain(mockSource(forgedAgentAuthorityCreds()), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.reasons.join(" ")).toMatch(/fail-closed/)
        const vr = decide(v)
        expect(vr.decision).toBe("fail")
        expect(vr.reason).toMatch(/not the legal entity|issuer-to-issuee/)
    })

    it("SAID substitution by the source is a definite 'fail'", async () => {
        const creds = baseCreds()
        creds[LE_SAID] = { ...creds[LE_SAID], sad: { ...creds[LE_SAID].sad, d: "EotherSaid" } }
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(decide(v).decision).toBe("fail")
        expect(decide(v).reason).toMatch(/SAID mismatch/)
    })

    it("a scope restriction the tx cannot meet is a definite 'fail'", async () => {
        const { corridor: _corridor, ...noCorridor } = IN_SCOPE_TX
        const v = await verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, { proposedTx: noCorridor, timestamp: FIXED_TS })
        expect(v.reasons.join(" ")).toMatch(/fail-closed/)
        expect(decide(v).decision).toBe("fail")
    })

    it("an unresolvable parent credential is 'error' (the chain was never seen)", async () => {
        const creds = baseCreds()
        delete creds[LE_SAID]
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        const vr = decide(v)
        expect(vr.decision).toBe("error")
        expect(vr.reason).toMatch(/unresolvable/)
    })

    it("an unresolvable agent key state is 'error', not a delegation failure", async () => {
        const src = mockSource(baseCreds())
        src.getKeyState = async (a: string) => {
            if (a === AGENT_AID) throw new Error("KERIA down")
            return KEY_STATES[a]
        }
        const v = await verifyChain(src, AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(decide(v).decision).toBe("error")
    })

    it("a contradiction alongside missing data is still a definite 'fail'", async () => {
        const creds = forgedAgentAuthorityCreds()
        delete creds[QVI_SAID]
        const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
        const vr = decide(v)
        expect(vr.decision).toBe("fail")
        expect(vr.reason).not.toMatch(/unresolvable/)
    })
})

describe("verifyChain: prototype-named schema SAIDs", () => {
    it.each(["constructor", "__proto__", "toString", "hasOwnProperty"])(
        "sad.s = %s yields a failing verdict, not a throw",
        async (s) => {
            const creds = baseCreds()
            creds[AA_SAID].sad.s = s
            const v = await verifyChain(mockSource(creds), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
            expect(v.ok).toBe(false)
            expect(v.reasons.join(" ")).toMatch(new RegExp(`unpinned/unknown schema ${s}`))
        },
    )
})

describe("vLEI credential source authentication", () => {
    it("computes ACDC SAIDs as KERI does", () => {
        // Values cross-checked against signify-ts Saider.saidify
        expect(acdcSaid({ d: "", s: "x", i: "y", a: { name: "Ünïcode ☃", n: 1 } })).toBe(
            "ELUeTZJuy_BlHKMR-Den7MkvbiRIGOisC14tfdw8riqp",
        )
        const acdc = saidify({
            v: "ACDC10JSON000000_",
            d: "",
            i: aid("Q"),
            ri: aid("R"),
            s: VLEI_SCHEMAS.QVI,
            a: { d: "", i: aid("L"), dt: "2024-01-01T00:00:00.000000+00:00", LEI: LE_LEI },
            e: { d: "", qvi: { n: aid("N"), s: "x" } },
        })
        expect(acdc.d).toBe("EImKJBu8FWoLgTimgHMiZzJ4T56Ml6k6Nb94fsa2BKwb")
        expect(acdc.v).toBe("ACDC10JSON0001bb_")
        expect(acdcSaid(acdc)).toBe(acdc.d)
    })

    it("refuses a source that does not say it returns agent-verified credentials", async () => {
        const { authenticatedCredentials: _flag, ...unverified } = mockSource(baseCreds()) as VleiCredentialSource & Record<symbol, unknown>
        await expect(
            verifyChainRaw(unverified as unknown as VleiCredentialSource, AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS }),
        ).rejects.toThrow(/authenticatedCredentials/)
    })

    it("refuses credentials whose SAIDs are free text", async () => {
        const raw: VleiCredentialSource = {
            authenticatedCredentials: true,
            async getCredential(said) {
                const c = baseCreds()[said]
                if (!c) throw new Error(`unresolvable ${said}`)
                return c
            },
            async getKeyState(a) {
                return KEY_STATES[a]
            },
        }
        const v = await verifyChainRaw(raw, AA_SAID, GLEIF_ROOT, { proposedTx: IN_SCOPE_TX, timestamp: FIXED_TS })
        expect(v.ok).toBe(false)
        expect(v.reasons.join(" ")).toMatch(/content does not match its SAID/)
    })

    it("refuses a credential edited after its SAID was set", async () => {
        const seal = sealed(baseCreds())
        const leSaid = seal.realOf(LE_SAID)
        const served = new Map(seal.served)
        const le = served.get(leSaid)!
        served.set(leSaid, { ...le, sad: { ...le.sad, a: { ...le.sad.a, LEI: "5493001KJTIIGC8Y1R12" } } })
        const source: VleiCredentialSource = {
            authenticatedCredentials: true,
            async getCredential(said) {
                const c = served.get(said)
                if (!c) throw new Error(`unresolvable ${said}`)
                return c
            },
            async getKeyState(a) {
                return KEY_STATES[a]
            },
        }
        const intact = await verifyChainRaw(
            { ...source, getCredential: async said => seal.served.get(said)! },
            seal.realOf(AA_SAID),
            GLEIF_ROOT,
            { timestamp: FIXED_TS },
        )
        expect(intact.ok).toBe(true)
        const edited = await verifyChainRaw(source, seal.realOf(AA_SAID), GLEIF_ROOT, { timestamp: FIXED_TS })
        expect(edited.ok).toBe(false)
        expect(edited.reasons).toContain(`credential ${leSaid} content does not match its SAID (fail-closed)`)
    })

    it("does not take a key state for another identifier as the agent's", async () => {
        const v = await verifyChain(
            mockSource(baseCreds(), { ...KEY_STATES, [AGENT_AID]: { i: aid("Z"), d: "ksZ", di: LE_AID } }),
            AA_SAID,
            GLEIF_ROOT,
            { timestamp: FIXED_TS },
        )
        expect(v.ok).toBe(false)
        expect(v.delegation?.ok).toBe(false)
        expect(v.reasons.join(" ")).toMatch(/key state returned for/)
    })
})

describe("vLEI subject LEI binding", () => {
    const OTHER_LEI = "5493001KJTIIGC8Y1R12"
    const attester = "demos:ed25519:0x" + "11".repeat(32) as ClaimReference
    const ref: AttestationRef = { anchor: { kind: "storage-program", locator: "stor-1" }, contentHash: "00", signer: attester }
    const passing = () => verifyChain(mockSource(baseCreds()), AA_SAID, GLEIF_ROOT, { timestamp: FIXED_TS })
    const empty = (ok: boolean): VleiVerdict => ({
        leaf: AA_SAID, ok, reachedRoot: false, reasons: ok ? [] : ["unresolvable credential (fail-closed)"],
        chain: [], keyStateDigests: {}, timestamp: FIXED_TS, recordDigest: "rd",
        unresolved: ok ? [] : ["unresolvable credential (fail-closed)"], contradictions: [],
    })

    it("refuses an attestation for another legal entity than the chain names", async () => {
        const v = await passing()
        expect(v.ok).toBe(true)
        expect(() => buildAttestation(v, attester, { boundAt: 1, subjectLei: OTHER_LEI })).toThrow(/is not the LEI/)
        expect(() => toVerifyResult(v, ref, { verifiedAt: 1, subjectLei: OTHER_LEI })).toThrow(/is not the LEI/)
    })

    it("signs the chain's own LEI as subject and as chainLei", async () => {
        const v = await passing()
        const att = buildAttestation(v, attester, { boundAt: 1, subjectLei: LE_LEI })
        expect(att.subjectClaim).toBe(`vlei:${LE_LEI}`)
        expect(att.chainLei).toBe(LE_LEI)
        expect(attestationSigningBytes(att)).not.toEqual(attestationSigningBytes({ ...att, chainLei: OTHER_LEI }))
        expect(toVerifyResult(v, ref, { verifiedAt: 1, subjectLei: LE_LEI }).identifier).toBe(LE_LEI)
    })

    it("names the requested LEI only on a failed verdict whose chain names none", () => {
        const att = buildAttestation(empty(false), attester, { boundAt: 1, subjectLei: OTHER_LEI })
        expect(att.subjectClaim).toBe(`vlei:${OTHER_LEI}`)
        expect(att.verified).toBe(false)
        expect(att.chainLei).toBeUndefined()
        expect(toVerifyResult(empty(false), ref, { verifiedAt: 1, subjectLei: OTHER_LEI }).decision).not.toBe("pass")
        expect(() => buildAttestation(empty(true), attester, { boundAt: 1, subjectLei: OTHER_LEI })).toThrow(/passing verdict/)
        expect(() => toVerifyResult(empty(true), ref, { verifiedAt: 1, subjectLei: OTHER_LEI })).toThrow(/passing verdict/)
    })
})
