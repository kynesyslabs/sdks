import forge from "node-forge"
import { L2PS } from "@/l2ps"

// Offline test for issue #329: L2PS.create() stored key/iv strings verbatim.
// The constructor expects forge byte strings (one char per byte), so a hex
// string made encryptTx throw "tmp.length is not a function". create() must
// decode a hex key and reject a key of the wrong length up front. The iv is
// kept as given: the node's subnet setup writes 16-byte ivs.

const HEX_KEY = "a".repeat(64) // 32 bytes as hex
const NODE_IV = forge.util.hexToBytes("b".repeat(32)) // 16 bytes, as the node writes

describe("L2PS.create — key/iv normalization (#329)", () => {
    test("accepts a hex-encoded key and a 16-byte iv and can encrypt a transaction", async () => {
        const l2ps = await L2PS.create(HEX_KEY, NODE_IV)
        // 32-byte forge byte string, not the 64-char hex it came in as.
        expect((l2ps as any).privateKey.length).toBe(32)
        expect((l2ps as any).iv).toBe(NODE_IV)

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

    test("rejects an empty iv", async () => {
        await expect(L2PS.create(HEX_KEY, "")).rejects.toThrow(/iv must not be empty/)
    })

    test("still opens a legacy payload sealed with a subnet's 16-byte iv", async () => {
        const key = forge.util.hexToBytes(HEX_KEY)
        const l2ps = await L2PS.create(HEX_KEY, NODE_IV)
        l2ps.setConfig({ uid: "legacy_subnet", config: { created_at_block: 0, known_rpcs: [] } } as any)
        // Legacy encryptTx: the instance iv, no AAD, no nonce on the wire.
        const cipher = forge.cipher.createCipher("AES-GCM", key)
        cipher.start({ iv: NODE_IV })
        cipher.update(forge.util.createBuffer(JSON.stringify({ hash: "h", content: {} })))
        cipher.finish()
        const sealed: any = {
            content: {
                type: "l2psEncryptedTx",
                data: [
                    "l2psEncryptedTx",
                    {
                        l2ps_uid: "legacy_subnet",
                        encrypted_data: forge.util.encode64(cipher.output.getBytes()),
                        tag: forge.util.encode64(cipher.mode.tag.getBytes()),
                        original_hash: "h",
                    },
                ],
            },
        }
        // The payload opens; what fails is the inner transaction, which is
        // unsigned here, not the AES-GCM tag.
        const failure = await l2ps.decryptTx(sealed).catch((e: Error) => e.message)
        expect(failure).toMatch(/Decryption failed/)
        expect(failure).not.toMatch(/authentication failed/)
    })

    test("rejects a 64-char non-hex key", async () => {
        // Right length for hex but contains non-hex chars, and not 32 bytes.
        await expect(L2PS.create("g".repeat(64))).rejects.toThrow(
            /privateKey must be/,
        )
    })
})
