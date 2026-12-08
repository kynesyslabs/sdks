/**
 * Offline spike for RFC-002 (docs/rfcs/rfc-002-signature-domain-chainid-pinning.md).
 *
 * A domain-tagged envelope signer and verifier. The signature covers
 * `<family>:<version>:<chainId>:<protocol>:<scope>:<bodyHash>` and nothing
 * else. Node's built-in Ed25519 does the cryptography. This file does not
 * import the SDK and does not open a socket; production signers are unchanged.
 */
import {
    createHash,
    generateKeyPairSync,
    sign,
    verify,
    type KeyObject,
} from "node:crypto"

const FAMILIES = ["demos-tx", "demos-bridge", "dacs", "demos-xm"] as const

type Family = (typeof FAMILIES)[number]
type PinCode = "missing-chain-id" | "invalid-chain-id" | "invalid-domain" | "non-canonical-body"

/** Context the signer and the verifier both require. `chainId` is loose so a caller can omit it and be rejected. */
interface EnvelopeContext {
    family: string
    version: string
    chainId: number | null | undefined
    protocol: string
    scope: string
}

class DomainPinError extends Error {
    readonly code: PinCode

    constructor(code: PinCode, message: string) {
        super(message)
        this.name = "DomainPinError"
        this.code = code
    }
}

const PROTOCOL = /^[a-z][a-z0-9]{0,15}$/
const SCOPE = /^(?:0x[0-9a-f]{40}|0x[0-9a-f]{64}|[a-z][a-z0-9._-]{0,63})$/

function assertChainId(chainId: number | null | undefined): asserts chainId is number {
    if (chainId === undefined || chainId === null) {
        throw new DomainPinError(
            "missing-chain-id",
            "chainId is required; refusing to sign or verify without one",
        )
    }
    if (typeof chainId !== "number" || !Number.isSafeInteger(chainId) || chainId < 1) {
        throw new DomainPinError(
            "invalid-chain-id",
            "chainId must be a positive safe integer",
        )
    }
}

function assertContext(ctx: EnvelopeContext): asserts ctx is EnvelopeContext & { chainId: number } {
    if (!(FAMILIES as readonly string[]).includes(ctx.family)) {
        throw new DomainPinError("invalid-domain", `unknown family "${ctx.family}"`)
    }
    if (ctx.version !== "v1") {
        throw new DomainPinError("invalid-domain", `unsupported version "${ctx.version}"`)
    }
    assertChainId(ctx.chainId)
    if (!PROTOCOL.test(ctx.protocol)) {
        throw new DomainPinError("invalid-domain", `protocol "${ctx.protocol}" is not canonical`)
    }
    if (!SCOPE.test(ctx.scope)) {
        throw new DomainPinError("invalid-domain", `scope "${ctx.scope}" is not canonical`)
    }
}

function canonicalJson(value: unknown): string {
    const encoded = encodeValue(value, new Set())
    return encoded
}

function encodeValue(value: unknown, seen: Set<object>): string {
    if (value === null) return "null"
    const t = typeof value
    if (t === "string" || t === "boolean") return JSON.stringify(value)
    if (t === "number") {
        const n = value as number
        if (!Number.isFinite(n)) {
            throw new DomainPinError(
                "non-canonical-body",
                "non-finite numbers are rejected so they cannot collapse to null",
            )
        }
        if (!Number.isSafeInteger(n) && Math.trunc(n) === n) {
            throw new DomainPinError(
                "non-canonical-body",
                "integers outside the safe range are rejected",
            )
        }
        return JSON.stringify(n)
    }
    if (t === "undefined" || t === "function" || t === "symbol" || t === "bigint") {
        throw new DomainPinError("non-canonical-body", `non-JSON value: ${t}`)
    }
    if (t !== "object" || value === null) {
        throw new DomainPinError("non-canonical-body", "unsupported body value")
    }
    if (seen.has(value as object)) {
        throw new DomainPinError("non-canonical-body", "circular reference")
    }
    seen.add(value as object)
    try {
        if (Array.isArray(value)) {
            return `[${value.map(item => encodeValue(item, seen)).join(",")}]`
        }
        const proto = Object.getPrototypeOf(value)
        if (proto !== Object.prototype && proto !== null) {
            throw new DomainPinError("non-canonical-body", "only plain objects are canonical")
        }
        const obj = value as Record<string, unknown>
        const keys = Object.keys(obj).sort()
        const parts = keys.map(key => `${JSON.stringify(key)}:${encodeValue(obj[key], seen)}`)
        return `{${parts.join(",")}}`
    } finally {
        seen.delete(value as object)
    }
}

function bodyHash(body: unknown): string {
    return createHash("sha256").update(canonicalJson(body), "utf8").digest("hex")
}

/** UTF-8 of the six-field preimage. Throws on a missing, zero, or illegal context. */
function domainPreimage(ctx: EnvelopeContext, body: unknown): Uint8Array {
    assertContext(ctx)
    const hash = bodyHash(body)
    const text = `${ctx.family}:${ctx.version}:${ctx.chainId}:${ctx.protocol}:${ctx.scope}:${hash}`
    return new TextEncoder().encode(text)
}

function signEnvelope(ctx: EnvelopeContext, body: unknown, privateKey: KeyObject): Buffer {
    return sign(null, domainPreimage(ctx, body), privateKey)
}

/**
 * Rebuilds the preimage from `ctx` and `body`. A bad chain id throws.
 * A signature made for any other context returns false.
 */
function verifyEnvelope(
    ctx: EnvelopeContext,
    body: unknown,
    signature: Buffer,
    publicKey: KeyObject,
): boolean {
    const preimage = domainPreimage(ctx, body)
    return verify(null, preimage, publicKey, signature)
}

const NATIVE: EnvelopeContext = {
    family: "demos-tx",
    version: "v1",
    chainId: 1,
    protocol: "native",
    scope: "tx",
}

const BODY = { to: "0x" + "ab".repeat(32), amount: "1", memo: "pay" }

describe("RFC-002 domain-tagged envelope", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")

    it("verifies a signature against the context it was signed for", () => {
        const signature = signEnvelope(NATIVE, BODY, privateKey)
        expect(verifyEnvelope(NATIVE, BODY, signature, publicKey)).toBe(true)
    })

    it("rejects a cross-chain replay", () => {
        const signature = signEnvelope(NATIVE, BODY, privateKey)
        const otherChain: EnvelopeContext = { ...NATIVE, chainId: 137 }
        expect(verifyEnvelope(otherChain, BODY, signature, publicKey)).toBe(false)
        expect(Buffer.compare(domainPreimage(NATIVE, BODY), domainPreimage(otherChain, BODY))).not.toBe(0)
    })

    it("rejects a cross-domain replay", () => {
        const signature = signEnvelope(NATIVE, BODY, privateKey)
        const asChannel: EnvelopeContext = {
            family: "dacs",
            version: "v1",
            chainId: 1,
            protocol: "l2ps",
            scope: "channelmsg",
        }
        const asTranscript: EnvelopeContext = { ...asChannel, scope: "transcript" }
        const channelSig = signEnvelope(asChannel, BODY, privateKey)

        expect(verifyEnvelope(asChannel, BODY, signature, publicKey)).toBe(false)
        expect(verifyEnvelope(asTranscript, BODY, channelSig, publicKey)).toBe(false)
        expect(verifyEnvelope(asChannel, BODY, channelSig, publicKey)).toBe(true)
    })

    it("rejects a signature over the bare body hash", () => {
        const bare = sign(null, Buffer.from(bodyHash(BODY), "utf8"), privateKey)
        expect(verifyEnvelope(NATIVE, BODY, bare, publicKey)).toBe(false)
    })

    it("fails closed when chainId is missing", () => {
        const signed = signEnvelope(NATIVE, BODY, privateKey)
        for (const chainId of [undefined, null]) {
            const ctx: EnvelopeContext = { ...NATIVE, chainId }
            expect(() => signEnvelope(ctx, BODY, privateKey)).toThrow(DomainPinError)
            expect(() => verifyEnvelope(ctx, BODY, signed, publicKey)).toThrow(DomainPinError)
            try {
                signEnvelope(ctx, BODY, privateKey)
                throw new Error("signEnvelope returned")
            } catch (err) {
                expect(err).toBeInstanceOf(DomainPinError)
                expect((err as DomainPinError).code).toBe("missing-chain-id")
            }
        }
    })

    it("fails closed on chainId 0", () => {
        const ctx: EnvelopeContext = { ...NATIVE, chainId: 0 }
        expect(() => signEnvelope(ctx, BODY, privateKey)).toThrow(DomainPinError)
        expect(() => domainPreimage(ctx, BODY)).toThrow(DomainPinError)
        try {
            verifyEnvelope(ctx, BODY, Buffer.alloc(64), publicKey)
            throw new Error("verifyEnvelope returned")
        } catch (err) {
            expect(err).toBeInstanceOf(DomainPinError)
            expect((err as DomainPinError).code).toBe("invalid-chain-id")
        }
    })

    it("encodes the body deterministically", () => {
        const left = { z: 1, a: { d: true, c: "x" }, m: [1, { k: 2, j: 3 }] }
        const right = { m: [1, { j: 3, k: 2 }], a: { c: "x", d: true }, z: 1 }
        const swappedArray = { m: [{ j: 3, k: 2 }, 1], a: { c: "x", d: true }, z: 1 }

        const preimageLeft = domainPreimage(NATIVE, left)
        const preimageRight = domainPreimage(NATIVE, right)
        expect(Buffer.from(preimageLeft).equals(Buffer.from(preimageRight))).toBe(true)
        expect(Buffer.from(preimageLeft).equals(Buffer.from(domainPreimage(NATIVE, swappedArray)))).toBe(false)

        // Ed25519 is deterministic, so one preimage is one signature.
        expect(
            Buffer.compare(signEnvelope(NATIVE, left, privateKey), signEnvelope(NATIVE, right, privateKey)),
        ).toBe(0)

        const hash = createHash("sha256").update('{"a":2,"b":1}', "utf8").digest("hex")
        const text = new TextDecoder().decode(domainPreimage(NATIVE, { b: 1, a: 2 }))
        expect(text).toBe(`demos-tx:v1:1:native:tx:${hash}`)
    })

    it("rejects a non-finite body that JSON would collapse to null", () => {
        expect(() => canonicalJson({ price: NaN })).toThrow(DomainPinError)
        expect(() => canonicalJson({ price: Infinity })).toThrow(DomainPinError)
        expect(canonicalJson({ price: null })).toBe('{"price":null}')
    })
})
