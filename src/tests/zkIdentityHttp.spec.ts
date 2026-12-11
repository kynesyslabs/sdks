import { poseidon3 } from "poseidon-lite"
import { ZKIdentity } from "@/encryption/zK/identity"

const fullProve = jest.fn(async (inputs: Record<string, string>) => ({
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

const realFetch = globalThis.fetch

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
    })
}

const validProof = { proof: { siblings: [["0"]], pathIndices: [0], root: "7" } }

function route(overrides: Record<string, () => Response> = {}) {
    const signals: AbortSignal[] = []
    const urls: string[] = []
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        urls.push(url)
        if (init?.signal) signals.push(init.signal)
        if (url.includes("/zk/merkle/proof/")) {
            return (overrides.proof ?? (() => jsonResponse(validProof)))()
        }
        if (url.endsWith("/zk/merkle-root")) {
            return (overrides.root ?? (() => jsonResponse({ rootHash: "7" })))()
        }
        return (overrides.nullifier ?? (() => jsonResponse({ used: false })))()
    }) as unknown as typeof fetch
    return { signals, urls }
}

describe("ZKIdentity HTTP responses", () => {
    const identity = new ZKIdentity("github:12345", "a1b2c3")

    afterEach(() => {
        globalThis.fetch = realFetch
        fullProve.mockClear()
    })

    it("accepts a proof with siblings and sends each request with a timeout", async () => {
        const { signals } = route()

        await expect(identity.createAttestationTransaction("http://node.test")).resolves.toMatchObject({
            merkle_root: "7",
        })

        expect(fullProve).toHaveBeenCalledTimes(1)
        expect(signals).toHaveLength(3)
        for (const signal of signals) {
            expect(signal).toBeInstanceOf(AbortSignal)
            expect(signal.aborted).toBe(false)
        }
    })

    it("fails closed when the merkle proof is not 2xx or has no siblings", async () => {
        route({ proof: () => jsonResponse({ error: "missing" }, 404) })
        await expect(identity.createAttestationTransaction("http://node.test")).rejects.toThrow(
            /failed \(404\)/,
        )

        route({ proof: () => new Response("down", { status: 500 }) })
        await expect(identity.createAttestationTransaction("http://node.test")).rejects.toThrow(
            /failed \(500\)/,
        )

        route({ proof: () => jsonResponse({ proof: { pathIndices: [0], root: "7" } }) })
        await expect(identity.createAttestationTransaction("http://node.test")).rejects.toThrow(
            /proof\.siblings/,
        )

        route({
            proof: () => jsonResponse({ proof: { siblings: ["0"], pathIndices: [0], root: "7" } }),
        })
        await expect(identity.createAttestationTransaction("http://node.test")).rejects.toThrow(
            /proof\.siblings/,
        )

        route({ proof: () => new Response("not-json", { status: 200 }) })
        await expect(identity.createAttestationTransaction("http://node.test")).rejects.toThrow(
            /not JSON/,
        )

        expect(fullProve).not.toHaveBeenCalled()
    })

    it("fails closed when the merkle root or the nullifier response is unusable", async () => {
        route({ root: () => jsonResponse({ root: "7" }, 503) })
        await expect(identity.createAttestationTransaction("http://node.test")).rejects.toThrow(
            /failed \(503\)/,
        )

        route({ root: () => jsonResponse({ root: "7" }) })
        await expect(identity.createAttestationTransaction("http://node.test")).rejects.toThrow(
            /rootHash/,
        )

        route({ nullifier: () => jsonResponse({ used: false }, 404) })
        await expect(identity.createAttestationTransaction("http://node.test")).rejects.toThrow(
            /failed \(404\)/,
        )

        route({ nullifier: () => jsonResponse({ used: "false" }) })
        await expect(identity.createAttestationTransaction("http://node.test")).rejects.toThrow(
            /missing used/,
        )

        route({ nullifier: () => jsonResponse({ used: true }) })
        await expect(identity.createAttestationTransaction("http://node.test")).rejects.toThrow(
            /already used/,
        )

        expect(fullProve).not.toHaveBeenCalled()
    })
})
