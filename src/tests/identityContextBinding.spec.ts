/**
 * A node verifies an identity proof by `method` and stores the record under
 * `context`. GCRGeneration takes the context from the method and refuses a
 * transaction that names another one, so a cheap proof cannot be stored as
 * a different kind of identity.
 */
import { GCRGeneration, identityContextOf } from "@/websdk/GCRGeneration"
import type { Transaction } from "@/types"

const SENDER = "0x" + "11".repeat(32)
const XM_REMOVE = { chain: "eth", subchain: "mainnet", targetAddress: "0x" + "ab".repeat(20), isEVM: true }

const identityTx = (method: string, context: unknown, payload: unknown = XM_REMOVE) =>
    ({
        hash: "h",
        content: {
            type: "identity",
            from: SENDER,
            from_ed25519_address: SENDER,
            to: SENDER,
            amount: 0,
            nonce: 1,
            data: ["identity", { method, context, payload }],
            gcr_edits: [],
            transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0 },
        },
    }) as unknown as Transaction

describe("identity context", () => {
    it("is the method's own for every method", () => {
        const methods = [
            "xm", "web2", "pqc", "ud", "nomis", "humanpassport", "ethos", "tlsn",
        ].flatMap(c => [`${c}_identity_assign`, `${c}_identity_remove`])
        for (const method of methods) {
            expect(identityContextOf(method as never)).toBe(method.split("_identity_")[0])
        }
        expect(identityContextOf("zk_commitmentadd")).toBe("zk")
        expect(identityContextOf("zk_attestationadd")).toBe("zk")
    })

    it("refuses a transaction whose context is not its method's", async () => {
        for (const context of ["humanpassport", "points", "__proto__", undefined]) {
            await expect(GCRGeneration.generate(identityTx("xm_identity_remove", context))).rejects.toThrow(
                `identity method xm_identity_remove stores under context "xm", not ${JSON.stringify(context ?? null)}`,
            )
        }
    })

    it("stores a matching transaction under the method's context", async () => {
        const edits = await GCRGeneration.generate(identityTx("xm_identity_remove", "xm"))
        const identity = edits.filter(e => e.type === "identity") as Array<{ context: string }>
        expect(identity.map(e => e.context)).toEqual(["xm"])
    })
})
