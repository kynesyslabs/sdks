/**
 * ZKIdentity - User-facing API for ZK identity system
 *
 * REVIEW: Phase 9 - SDK Integration
 *
 * Provides a simple interface for users to:
 * 1. Create identity commitments
 * 2. Generate ZK attestation proofs
 * 3. Interact with node RPC endpoints
 */

import * as CommitmentService from './CommitmentService'
import * as ProofGenerator from './ProofGenerator'
import {
    ZK_ATTESTATION_CONTEXT,
    attestationContextSignal,
} from './attestationContext'
import { hideSecretFields, INSPECT_CUSTOM, redactedInspect } from '../../secretFields'

export interface IdentityCommitmentPayload {
    commitment_hash: string
    provider: string
    timestamp: number
}

export interface IdentityAttestationPayload {
    nullifier_hash: string
    merkle_root: string
    proof: ProofGenerator.ZKProof
    public_signals: string[]
    provider: string
}

const ZK_RPC_TIMEOUT_MS = 10_000

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSiblingList(value: unknown): value is Array<Array<string | number>> {
    return (
        Array.isArray(value) &&
        value.every(
            row =>
                Array.isArray(row) &&
                row.every(item => typeof item === 'string' || typeof item === 'number'),
        )
    )
}

function isPathIndices(value: unknown): value is number[] {
    return (
        Array.isArray(value) &&
        value.every(index => typeof index === 'number' && Number.isInteger(index))
    )
}

function parsePublicSignal(value: unknown): bigint {
    if (typeof value === 'bigint') {
        return value
    }
    if (typeof value === 'number' && Number.isInteger(value)) {
        return BigInt(value)
    }
    if (typeof value === 'string' && /^\d+$/.test(value)) {
        return BigInt(value)
    }
    throw new Error('Identity circuit public signals must be decimal integers')
}

/**
 * Fetch one ZK RPC URL and return its JSON body.
 * A timeout, a non-2xx status, or a body that is not JSON fails closed.
 */
async function fetchZkJson(url: string): Promise<unknown> {
    let response: Response
    try {
        response = await fetch(url, { signal: AbortSignal.timeout(ZK_RPC_TIMEOUT_MS) })
    } catch (error) {
        const timedOut =
            error instanceof Error &&
            (error.name === 'TimeoutError' || error.name === 'AbortError')
        if (timedOut) {
            throw new Error(`ZK identity request timed out after ${ZK_RPC_TIMEOUT_MS}ms`)
        }
        throw error
    }

    if (!response.ok) {
        throw new Error(`ZK identity request failed (${response.status})`)
    }

    try {
        return await response.json()
    } catch {
        throw new Error('ZK identity response was not JSON')
    }
}

function merkleProofFromResponse(
    body: unknown,
    commitment: string,
): ProofGenerator.MerkleProof {
    const proof = isRecord(body) && isRecord(body.proof) ? body.proof : null
    const siblings = proof?.siblings
    if (!isSiblingList(siblings)) {
        throw new Error('Merkle proof response is missing proof.siblings')
    }

    const pathIndices = proof?.pathIndices
    if (!isPathIndices(pathIndices) || pathIndices.length !== siblings.length) {
        throw new Error('Merkle proof response is missing proof.pathIndices')
    }

    const root = proof?.root
    if (typeof root !== 'string' || root.length === 0) {
        throw new Error('Merkle proof response is missing proof.root')
    }

    const leaf = proof?.leaf
    if (leaf !== undefined && typeof leaf !== 'string') {
        throw new Error('Merkle proof response has an invalid proof.leaf')
    }

    return {
        siblings: siblings.map(row => row.map(String)),
        pathIndices,
        root,
        leaf: typeof leaf === 'string' && leaf.length > 0 ? leaf : commitment,
    }
}

function merkleRootFromResponse(body: unknown): string {
    if (!isRecord(body) || typeof body.rootHash !== 'string' || body.rootHash.length === 0) {
        throw new Error('Merkle root response is missing rootHash')
    }
    return body.rootHash
}

function assertNullifierFresh(body: unknown, context: string): void {
    if (!isRecord(body) || typeof body.used !== 'boolean') {
        throw new Error('Nullifier response is missing used')
    }
    if (body.used) {
        throw new Error(
            `Nullifier already used for context "${context}". Each identity can only attest once per context.`,
        )
    }
}

/**
 * ZKIdentity class for privacy-preserving identity attestations
 *
 * @example
 * ```typescript
 * // Create identity
 * const identity = new ZKIdentity('github:12345')
 *
 * // Get commitment (safe to share publicly)
 * const commitment = identity.getCommitment()
 *
 * // Create commitment transaction
 * const commitmentTx = await identity.createCommitmentTransaction('http://localhost:3000')
 *
 * // Later: Create anonymous attestation
 * const attestationTx = await identity.createAttestationTransaction(
 *     'http://localhost:3000',
 *     'dao_vote_123'
 * )
 * ```
 */
export class ZKIdentity {
    private providerId: string
    private secret: string

    /**
     * Create a new ZK identity
     *
     * @param providerId - Provider identifier (e.g., "github:12345", "discord:67890")
     * @param secret - Optional secret (will be generated if not provided)
     *
     * WARNING: Keep the secret secure! Store it encrypted in local storage.
     * If lost, you cannot create attestations for this commitment.
     */
    constructor(providerId: string, secret?: string) {
        hideSecretFields(this, ['secret'])
        this.providerId = providerId
        this.secret = secret || CommitmentService.generateSecret()
    }

    /** Serialises without the secret. Use export() for a backup that includes it. */
    toJSON() {
        return { providerId: this.providerId }
    }

    [INSPECT_CUSTOM]() {
        return redactedInspect('ZKIdentity', this.toJSON())
    }

    /**
     * Get the identity commitment hash
     *
     * This is safe to share publicly and will be stored in the Merkle tree.
     *
     * @returns Commitment hash as string
     */
    getCommitment(): string {
        return CommitmentService.generateCommitment(this.providerId, this.secret)
    }

    /**
     * Get the provider name from provider ID
     *
     * @returns Provider name (e.g., "github", "discord")
     */
    getProvider(): string {
        return this.providerId.split(':')[0]
    }

    /**
     * Get the secret (use with caution!)
     *
     * @returns The secret value
     *
     * WARNING: Never transmit this over the network!
     */
    getSecret(): string {
        return this.secret
    }

    /**
     * Create a commitment transaction to submit to the node
     *
     * This adds your commitment to the global Merkle tree.
     * You must submit this transaction before you can create attestations.
     *
     * @param rpcUrl - Node RPC URL
     * @returns Commitment transaction payload
     */
    async createCommitmentTransaction(
        rpcUrl: string,
    ): Promise<IdentityCommitmentPayload> {
        const commitment = this.getCommitment()

        const payload: IdentityCommitmentPayload = {
            commitment_hash: commitment,
            provider: this.getProvider(),
            timestamp: Date.now(),
        }

        return payload
    }

    /**
     * Create an anonymous attestation transaction
     *
     * This proves you have a valid identity commitment in the Merkle tree
     * without revealing which one. Uses ZK-SNARKs for privacy.
     *
     * @param rpcUrl - Node RPC URL
     * @param context - Context to prove under. Defaults to
     *   `ZK_ATTESTATION_CONTEXT`, the only one nodes accept: any other
     *   context would mint a fresh nullifier, and points, for the same
     *   identity.
     * @returns Attestation transaction payload
     *
     * NOTE: Each context can only be used once per identity (nullifier prevents reuse)
     */
    async createAttestationTransaction(
        rpcUrl: string,
        context: string = ZK_ATTESTATION_CONTEXT,
    ): Promise<IdentityAttestationPayload> {
        // 1. Check if commitment exists in Merkle tree
        const commitment = this.getCommitment()

        // 2. Fetch Merkle proof for our commitment
        const proofData = await fetchZkJson(`${rpcUrl}/zk/merkle/proof/${commitment}`)
        const merkleProof = merkleProofFromResponse(proofData, commitment)

        // 3. Fetch current Merkle root
        const rootData = await fetchZkJson(`${rpcUrl}/zk/merkle-root`)
        const merkleRoot = merkleRootFromResponse(rootData)

        // 4. Check if nullifier has been used for this context.
        // A non-2xx or unreadable body fails closed: skipping the check would
        // let an already-used nullifier through.
        const nullifier = CommitmentService.generateAttestationNullifier(
            this.providerId,
            this.secret,
            context,
        )
        const nullifierData = await fetchZkJson(`${rpcUrl}/zk/nullifier/${nullifier}`)
        assertNullifierFresh(nullifierData, context)

        // 5. Generate ZK proof
        const { proof, publicSignals } =
            await ProofGenerator.generateIdentityProof(
                this.providerId,
                this.secret,
                context,
                merkleProof,
                merkleRoot,
            )

        // Circuit public signals are [nullifier, context, merkle_root]: the
        // output first, then public inputs in declaration order. Refuse a
        // prover result that does not prove the nullifier we just pre-checked
        // and the context we asked for.
        if (!Array.isArray(publicSignals) || publicSignals.length !== 3) {
            throw new Error('Unexpected public signals from identity circuit')
        }
        if (parsePublicSignal(publicSignals[0]) !== BigInt(nullifier)) {
            throw new Error(
                'Circuit nullifier does not match the locally computed nullifier',
            )
        }
        if (parsePublicSignal(publicSignals[1]) !== BigInt(attestationContextSignal(context))) {
            throw new Error('Circuit context does not match the requested context')
        }

        // 6. Create attestation payload
        const payload: IdentityAttestationPayload = {
            nullifier_hash: publicSignals[0],
            merkle_root: publicSignals[2],
            proof,
            public_signals: publicSignals,
            provider: this.getProvider(),
        }

        return payload
    }

    /**
     * Verify an attestation locally (optional - for testing)
     *
     * @param attestation - Attestation payload to verify
     * @returns True if valid
     *
     * NOTE: Node will verify proofs server-side, this is mainly for debugging
     */
    static async verifyAttestation(
        attestation: IdentityAttestationPayload,
    ): Promise<boolean> {
        return await ProofGenerator.verifyProof(
            attestation.proof,
            attestation.public_signals,
        )
    }

    /**
     * Export identity for backup
     *
     * @returns Object containing provider ID and secret
     *
     * WARNING: Store this securely! Anyone with this data can create
     * attestations as you.
     */
    export(): { providerId: string; secret: string } {
        return {
            providerId: this.providerId,
            secret: this.secret,
        }
    }

    /**
     * Import identity from backup
     *
     * @param data - Exported identity data
     * @returns New ZKIdentity instance
     */
    static import(data: { providerId: string; secret: string }): ZKIdentity {
        return new ZKIdentity(data.providerId, data.secret)
    }

    /**
     * Generate a fresh identity with random secret
     *
     * @param providerId - Provider identifier
     * @returns New ZKIdentity instance
     */
    static generate(providerId: string): ZKIdentity {
        return new ZKIdentity(providerId)
    }
}
