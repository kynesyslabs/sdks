import { ed25519 } from "@noble/curves/ed25519"

import { DemosWebAuth } from "@/websdk"
import { personalMessagePreimage } from "@/websdk/utils/personalMessage"

/**
 * The legacy DemosWebAuth signer holds the account key, so a bare signature
 * over a transaction's or another protocol message's preimage is a valid
 * signature for it. It refuses those unless asked for raw, as
 * Demos.signMessage does, and signs a domain-separated preimage on request.
 */
const HASH = "9f".repeat(32)
const FORMS: Record<string, string> = {
    bare: HASH,
    bareUpper: HASH.toUpperCase(),
    l1: `demos-tx:v1:1:${HASH}`,
    l2ps: `demos-l2ps:v1:1:subnet_a:${HASH}`,
    settlement: "l2ps-settlement:v1:anything",
    messaging: "l2ps-im:v1:anything",
    dacs: "dacs-rfq:v1:anything",
    web2: "demos-web2:v1:anything",
    legacyWeb2Proof: "dw2p",
}

async function loaded() {
    const auth = new DemosWebAuth()
    const [ok] = await auth.create()
    expect(ok).toBe(true)
    return auth
}

const verifies = (auth: DemosWebAuth, bytes: Uint8Array, signature: unknown) =>
    ed25519.verify(signature as Uint8Array, bytes, auth.keypair!.publicKey as Uint8Array)

describe("DemosWebAuth.sign", () => {
    it.each(Object.entries(FORMS))("refuses the %s protocol form, as a string and as bytes", async (_name, form) => {
        const auth = await loaded()
        for (const message of [form, new TextEncoder().encode(form)]) {
            const [ok, reason] = await auth.sign(message)
            expect(ok).toBe(false)
            expect(String(reason)).toContain("Refusing to sign")
        }
    })

    it("signs a protocol form only when asked for raw, over the bare bytes", async () => {
        const auth = await loaded()
        const [ok, signature] = await auth.sign(FORMS.l1, { raw: true })
        expect(ok).toBe(true)
        expect(verifies(auth, new TextEncoder().encode(FORMS.l1), signature)).toBe(true)
    })

    it("lets raw override personal", async () => {
        const auth = await loaded()
        const [ok, signature] = await auth.sign(FORMS.bare, { personal: true, raw: true })
        expect(ok).toBe(true)
        expect(verifies(auth, new TextEncoder().encode(FORMS.bare), signature)).toBe(true)
    })

    it("signs the domain-separated preimage with personal, which no transaction signature verifies", async () => {
        const auth = await loaded()
        const [ok, signature] = await auth.sign(FORMS.l1, { personal: true })
        expect(ok).toBe(true)
        expect(verifies(auth, personalMessagePreimage(FORMS.l1), signature)).toBe(true)
        expect(verifies(auth, new TextEncoder().encode(FORMS.l1), signature)).toBe(false)
    })

    it("signs an ordinary challenge over its bare bytes, as before", async () => {
        const auth = await loaded()
        const challenge = "login nonce 7c1e at example.org"
        const [ok, signature] = await auth.sign(challenge)
        expect(ok).toBe(true)
        expect(verifies(auth, new TextEncoder().encode(challenge), signature)).toBe(true)
    })

    it("refuses before login and a message that is neither text nor bytes", async () => {
        expect((await new DemosWebAuth().sign("hello"))[0]).toBe(false)
        const auth = await loaded()
        const [ok, reason] = await auth.sign({ toString: () => HASH } as never)
        expect(ok).toBe(false)
        expect(String(reason)).toContain("string or a Uint8Array")
    })

    it("refuses personal signing of bytes that are not valid UTF-8", async () => {
        const auth = await loaded()
        const [ok, reason] = await auth.sign(new Uint8Array([0xff, 0xfe]), { personal: true })
        expect(ok).toBe(false)
        expect(String(reason)).toContain("valid UTF-8")
    })
})

describe("DemosWebAuth.verify", () => {
    it("verifies a personal signature with the personal option, and only with it", async () => {
        const auth = await loaded()
        const message = "login nonce 7c1e at example.org"
        const [, signature] = await auth.sign(message, { personal: true })
        const publicKey = auth.keypair!.publicKey as Uint8Array
        expect(await auth.verify(message, signature as Uint8Array, publicKey, { personal: true })).toEqual([true, true])
        expect(await auth.verify(new TextEncoder().encode(message), signature as Uint8Array, publicKey, { personal: true })).toEqual([
            true,
            true,
        ])
        expect(await auth.verify(message, signature as Uint8Array, publicKey)).toEqual([true, false])
    })

    it("verifies a plain or raw signature as before, and raw overrides personal", async () => {
        const auth = await loaded()
        const publicKey = auth.keypair!.publicKey as Uint8Array
        const [, plain] = await auth.sign("hello")
        expect(await auth.verify("hello", plain as Uint8Array, publicKey)).toEqual([true, true])
        const [, raw] = await auth.sign(FORMS.l1, { raw: true })
        expect(await auth.verify(FORMS.l1, raw as Uint8Array, publicKey, { personal: true, raw: true })).toEqual([true, true])
        expect(await auth.verify(FORMS.l1, raw as Uint8Array, publicKey, { personal: true })).toEqual([true, false])
    })

    it("answers a message the personal preimage refuses with a failure, not a rejection", async () => {
        const auth = await loaded()
        const [, signature] = await auth.sign("hello", { personal: true })
        const [ok, reason] = await auth.verify(new Uint8Array([0xff]), signature as Uint8Array, auth.keypair!.publicKey as Uint8Array, {
            personal: true,
        })
        expect(ok).toBe(false)
        expect(String(reason)).toContain("[VERIFY ERROR]")
    })
})

