import { poseidon3 } from "poseidon-lite"
import {
    ZK_ATTESTATION_CONTEXT,
    ZKIdentity,
    attestationContextSignal,
} from "@/encryption/zK/identity"
import { generateAttestationNullifier } from "@/encryption/zK/identity/CommitmentService"
import * as ProofGenerator from "@/encryption/zK/identity/ProofGenerator"

type CircuitInputs = Record<string, string>
type FullProveResult = { proof: Record<string, unknown>; publicSignals: unknown[] }

const fullProve = jest.fn(async (inputs: CircuitInputs): Promise<FullProveResult> => ({
    proof: { pi_a: ["1", "2", "1"], pi_b: [["1", "2"], ["3", "4"], ["1", "0"]], pi_c: ["1", "2", "1"] },
    publicSignals: [
        poseidon3([BigInt(inputs.provider_id), BigInt(inputs.secret), BigInt(inputs.context)]).toString(),
        inputs.context,
        inputs.merkle_root,
    ],
}))
jest.mock("@cryptkeeperzk/snarkjs", () => ({ groth16: { fullProve } }))
jest.mock("@cryptkeeperzk/ffjavascript", () => ({ buildBn128: async () => ({}) }))
jest.mock("@/encryption/zK/identity/artifacts", () => ({
    IDENTITY_ARTIFACTS: { wasm: {}, zkey: {}, vkey: {} },
    loadArtifact: async () => new Uint8Array(),
}))

const PROVIDER = "github:12345"
const SECRET = "a1b2c3"
const NULLIFIER = generateAttestationNullifier(PROVIDER, SECRET, ZK_ATTESTATION_CONTEXT)
const CONTEXT_SIGNAL = attestationContextSignal(ZK_ATTESTATION_CONTEXT)
const MERKLE_ROOT = "7"

function proverReturning(publicSignals: unknown[]): void {
    fullProve.mockImplementationOnce(async () => ({
        proof: { pi_a: ["1", "2", "1"], pi_b: [["1", "2"], ["3", "4"], ["1", "0"]], pi_c: ["1", "2", "1"] },
        publicSignals,
    }))
}

describe("ZKIdentity attestation public signals", () => {
    const realFetch = globalThis.fetch

    beforeEach(() => {
        globalThis.fetch = (async (url: string) => {
            if (url.includes("/zk/merkle/proof/")) {
                return new Response(
                    JSON.stringify({ proof: { siblings: [["0"]], pathIndices: [0], root: MERKLE_ROOT } }),
                )
            }
            if (url.endsWith("/zk/merkle-root")) {
                return new Response(JSON.stringify({ rootHash: MERKLE_ROOT }))
            }
            return new Response(JSON.stringify({ used: false }))
        }) as unknown as typeof fetch
    })

    afterEach(() => {
        globalThis.fetch = realFetch
        fullProve.mockClear()
        jest.restoreAllMocks()
    })

    it("accepts the circuit's [nullifier, context, merkle_root] signals", async () => {
        const payload = await new ZKIdentity(PROVIDER, SECRET).createAttestationTransaction("http://node.test")

        expect(payload.nullifier_hash).toBe(NULLIFIER)
        expect(payload.merkle_root).toBe(MERKLE_ROOT)
        expect(payload.public_signals).toEqual([NULLIFIER, CONTEXT_SIGNAL, MERKLE_ROOT])
    })

    it("accepts the same nullifier and context signals with leading zeroes or as bigints", async () => {
        proverReturning(["000" + NULLIFIER, "0" + CONTEXT_SIGNAL, MERKLE_ROOT])
        await expect(
            new ZKIdentity(PROVIDER, SECRET).createAttestationTransaction("http://node.test"),
        ).resolves.toMatchObject({ merkle_root: MERKLE_ROOT })

        proverReturning([BigInt(NULLIFIER), BigInt(CONTEXT_SIGNAL), BigInt(MERKLE_ROOT)])
        await expect(
            new ZKIdentity(PROVIDER, SECRET).createAttestationTransaction("http://node.test"),
        ).resolves.toMatchObject({ merkle_root: MERKLE_ROOT })
    })

    it("refuses a proof whose nullifier differs from the pre-checked nullifier", async () => {
        const otherNullifier = generateAttestationNullifier(PROVIDER, "other-secret", ZK_ATTESTATION_CONTEXT)
        proverReturning([otherNullifier, CONTEXT_SIGNAL, MERKLE_ROOT])

        await expect(
            new ZKIdentity(PROVIDER, SECRET).createAttestationTransaction("http://node.test"),
        ).rejects.toThrow(/nullifier/i)
    })

    it("refuses a proof whose context signal differs from the requested context", async () => {
        proverReturning([NULLIFIER, attestationContextSignal("dao_vote_123"), MERKLE_ROOT])

        await expect(
            new ZKIdentity(PROVIDER, SECRET).createAttestationTransaction("http://node.test"),
        ).rejects.toThrow(/context/i)
    })

    it.each([
        ["too few", [NULLIFIER, CONTEXT_SIGNAL]],
        ["too many", [NULLIFIER, CONTEXT_SIGNAL, MERKLE_ROOT, "0"]],
        ["empty", []],
        ["non-numeric nullifier", ["not-a-number", CONTEXT_SIGNAL, MERKLE_ROOT]],
        ["empty nullifier", ["", CONTEXT_SIGNAL, MERKLE_ROOT]],
    ])("refuses unexpected public signals (%s)", async (_label, signals) => {
        proverReturning(signals)

        await expect(
            new ZKIdentity(PROVIDER, SECRET).createAttestationTransaction("http://node.test"),
        ).rejects.toThrow(/public signals/i)
    })

    it("refuses a non-array publicSignals result from the proof generator", async () => {
        jest.spyOn(ProofGenerator, "generateIdentityProof").mockResolvedValueOnce({
            proof: { pi_a: [], pi_b: [], pi_c: [], protocol: "groth16" },
            publicSignals: undefined as unknown as string[],
        })

        await expect(
            new ZKIdentity(PROVIDER, SECRET).createAttestationTransaction("http://node.test"),
        ).rejects.toThrow(/public signals/i)
    })
})
