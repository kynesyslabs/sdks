import forge from "node-forge"
import { L2PS } from "@/l2ps"

// Offline test for issue #329: L2PS.create() stored key/iv strings verbatim.
// The constructor expects forge byte strings (one char per byte), so a hex
// string made encryptTx throw "tmp.length is not a function". create() must
// decode hex input and reject material of the wrong length up front.

const HEX_KEY = "a".repeat(64) // 32 bytes as hex
const HEX_IV = "b".repeat(24) // 12 bytes as hex

describe("L2PS.create — key/iv normalization (#329)", () => {
    test("accepts hex-encoded key and iv and can encrypt a transaction", async () => {
        const l2ps = await L2PS.create(HEX_KEY, HEX_IV)
        // 32-byte forge byte string, not the 64-char hex it came in as.
        expect((l2ps as any).privateKey.length).toBe(32)
        expect((l2ps as any).iv.length).toBe(12)

        const tx: any = {
            content: {
                type: "nativeTransaction",
                from: "0xsender",
                from_ed25519_address: "0xsender",
                nonce: 1,
                transaction_fee: 0,
                data: ["native", { amount: 1 }],
            },
            hash: "deadbeef",
            ed25519_signature: null,
        }
        // The historical failure path: encryptTx threw "tmp.length is not a
        // function" when the key was a hex string stored verbatim.
        await expect((l2ps as any).encryptTx(tx)).resolves.toMatchObject({
            content: { type: "l2psEncryptedTx" },
        })
    })

    test("accepts correct-length forge byte strings", async () => {
        const key = forge.random.getBytesSync(32)
        const iv = forge.random.getBytesSync(12)
        const l2ps = await L2PS.create(key, iv)
        expect((l2ps as any).privateKey).toBe(key)
        expect((l2ps as any).iv).toBe(iv)
    })

    test("generates random material when nothing is provided", async () => {
        const l2ps = await L2PS.create()
        expect((l2ps as any).privateKey.length).toBe(32)
        expect((l2ps as any).iv.length).toBe(12)
    })

    test("rejects a key that is neither valid hex nor the right byte length", async () => {
        await expect(L2PS.create("deadbeef")).rejects.toThrow(
            /privateKey must be a 64-char hex string or a 32-byte forge byte string/,
        )
    })

    test("rejects an iv of the wrong length", async () => {
        await expect(L2PS.create(HEX_KEY, "zz")).rejects.toThrow(
            /iv must be a 24-char hex string or a 12-byte forge byte string/,
        )
    })

    test("rejects a 64-char non-hex key", async () => {
        // Right length for hex but contains non-hex chars, and not 32 bytes.
        await expect(L2PS.create("g".repeat(64))).rejects.toThrow(
            /privateKey must be/,
        )
    })
})
