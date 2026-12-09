import { IBC } from "@/multichain/core"

/**
 * Offline regression test for #322.
 *
 * signMessage returns `${base64Signature}|${base64PublicKey}`. verifyMessage
 * must base64-decode only the signature part (before the "|"), otherwise the
 * whole string fails to decode and a valid signature never verifies.
 */
describe("IBC signMessage / verifyMessage (offline, #322)", () => {
    // Arbitrary valid secp256k1 private key for local signing only.
    const privateKey =
        "c87509a1c067bbde78beb793e6fa76530b6382a4c0241e5e4a9ec0a0f44dc0d3"
    const message = "hello demos"

    let instance: IBC

    beforeAll(() => {
        instance = new IBC("")
    })

    test("verifyMessage accepts the full `signature|publicKey` string", async () => {
        const signed = await instance.signMessage(message, { privateKey })
        expect(signed).toContain("|")

        const publicKey = signed.split("|")[1]

        // Passing the whole signMessage output as the signature must verify.
        const ok = await instance.verifyMessage(message, signed, publicKey)
        expect(ok).toBe(true)
    })

    test("verifyMessage still accepts a bare signature (no delimiter)", async () => {
        const signed = await instance.signMessage(message, { privateKey })
        const [signature, publicKey] = signed.split("|")

        const ok = await instance.verifyMessage(message, signature, publicKey)
        expect(ok).toBe(true)
    })

    test("verifyMessage rejects a tampered message", async () => {
        const signed = await instance.signMessage(message, { privateKey })
        const publicKey = signed.split("|")[1]

        const ok = await instance.verifyMessage(
            "a different message",
            signed,
            publicKey,
        )
        expect(ok).toBe(false)
    })
})
