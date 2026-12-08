/**
 * Offline spike for RFC-005.
 * docs/rfcs/rfc-005-encrypted-key-storage-webcrypto.md
 *
 * Reference behavior for the DKS1 envelope. This file does not import fs or
 * child_process and does not read the process working directory.
 */

import {
    randomBytes as nodeRandomBytes,
    scryptSync,
    webcrypto as nodeWebcrypto,
} from "node:crypto"

const MAGIC = new Uint8Array([0x44, 0x4b, 0x53, 0x31])
const VERSION = 1
const KDF_SCRYPT = 1
const KDF_PBKDF2 = 2
const SALT_LEN = 16
const IV_LEN = 12
const TAG_LEN = 16
const KEY_LEN = 32
const HEADER_LEN = 66

const VERSION_OFFSET = 4
const KDF_OFFSET = 5
const SALT_OFFSET = 6
const IV_OFFSET = 22
const TAG_OFFSET = 34
const PARAMS_OFFSET = 50

const SCRYPT_N = 131072
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_MAXMEM = 268435456
const PBKDF2_ITERATIONS = 600000

class EnvelopeRejected extends Error {
    constructor(message: string) {
        super(message)
        this.name = "EnvelopeRejected"
    }
}

type KdfId = typeof KDF_SCRYPT | typeof KDF_PBKDF2

type CryptoLike = {
    subtle?: SubtleCrypto
    getRandomValues?: (array: Uint8Array) => Uint8Array
} | null | undefined

// DOM `Crypto` and `node:crypto` `webcrypto` both satisfy this at runtime.
// Their `SubtleCrypto` declarations disagree (Ed25519 overloads), so the
// boundary casts. `selectSubtle` still returns the original `subtle` reference.
function asCryptoLike(value: unknown): CryptoLike {
    return value as CryptoLike
}

const wiped: Uint8Array[] = []
let deriveCalls = 0

function zeroize(bytes: Uint8Array): void {
    bytes.fill(0)
    wiped.push(bytes)
}

function writeU32(buf: Uint8Array, offset: number, value: number): void {
    buf[offset] = (value >>> 24) & 0xff
    buf[offset + 1] = (value >>> 16) & 0xff
    buf[offset + 2] = (value >>> 8) & 0xff
    buf[offset + 3] = value & 0xff
}

function readU32(buf: Uint8Array, offset: number): number {
    return (
        ((buf[offset] << 24) |
            (buf[offset + 1] << 16) |
            (buf[offset + 2] << 8) |
            buf[offset + 3]) >>>
        0
    )
}

function selectSubtle(primary: CryptoLike, secondary: CryptoLike): SubtleCrypto {
    if (primary?.subtle) return primary.subtle
    if (secondary?.subtle) return secondary.subtle
    throw new EnvelopeRejected("no SubtleCrypto implementation available")
}

function getSubtle(): SubtleCrypto {
    return selectSubtle(asCryptoLike(globalThis.crypto), asCryptoLike(nodeWebcrypto))
}

function randomBytesFrom(primary: CryptoLike, length: number): Uint8Array {
    const bytes = new Uint8Array(length)
    if (primary?.getRandomValues) {
        primary.getRandomValues(bytes)
        return bytes
    }
    bytes.set(nodeRandomBytes(length))
    return bytes
}

function randomBytes(length: number): Uint8Array {
    return randomBytesFrom(asCryptoLike(globalThis.crypto), length)
}

function hasMagic(buf: Uint8Array): boolean {
    return (
        buf.length >= MAGIC.length &&
        buf[0] === MAGIC[0] &&
        buf[1] === MAGIC[1] &&
        buf[2] === MAGIC[2] &&
        buf[3] === MAGIC[3]
    )
}

/** Header with the 16-byte tag removed. The IV is included. */
function associatedData(header: Uint8Array): Uint8Array {
    const aad = new Uint8Array(HEADER_LEN - TAG_LEN)
    aad.set(header.subarray(0, TAG_OFFSET), 0)
    aad.set(header.subarray(PARAMS_OFFSET, HEADER_LEN), TAG_OFFSET)
    return aad
}

async function importAesKey(
    raw: Uint8Array,
    usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
    const local = Uint8Array.from(raw)
    try {
        return await getSubtle().importKey(
            "raw",
            local,
            { name: "AES-GCM" },
            false,
            [usage],
        )
    } finally {
        zeroize(local)
    }
}

async function aesEncrypt(
    key: Uint8Array,
    iv: Uint8Array,
    plaintext: Uint8Array,
    aad: Uint8Array,
): Promise<{ ciphertext: Uint8Array; tag: Uint8Array }> {
    const cryptoKey = await importAesKey(key, "encrypt")
    const packed = new Uint8Array(
        await getSubtle().encrypt(
            {
                name: "AES-GCM",
                iv: Uint8Array.from(iv),
                additionalData: Uint8Array.from(aad),
                tagLength: 128,
            },
            cryptoKey,
            Uint8Array.from(plaintext),
        ),
    )
    const ciphertext = Uint8Array.from(packed.subarray(0, packed.length - TAG_LEN))
    const tag = Uint8Array.from(packed.subarray(packed.length - TAG_LEN))
    packed.fill(0)
    return { ciphertext, tag }
}

async function aesDecrypt(
    key: Uint8Array,
    iv: Uint8Array,
    ciphertext: Uint8Array,
    tag: Uint8Array,
    aad: Uint8Array,
): Promise<Uint8Array> {
    const cryptoKey = await importAesKey(key, "decrypt")
    const packed = new Uint8Array(ciphertext.length + TAG_LEN)
    packed.set(ciphertext, 0)
    packed.set(tag, ciphertext.length)
    try {
        const plain = await getSubtle().decrypt(
            {
                name: "AES-GCM",
                iv: Uint8Array.from(iv),
                additionalData: Uint8Array.from(aad),
                tagLength: 128,
            },
            cryptoKey,
            packed,
        )
        return new Uint8Array(plain)
    } catch {
        throw new EnvelopeRejected("authentication failed")
    } finally {
        packed.fill(0)
    }
}

async function deriveKey(
    passphrase: string,
    salt: Uint8Array,
    kdf: KdfId,
): Promise<Uint8Array> {
    deriveCalls += 1
    const passBytes = new TextEncoder().encode(passphrase)
    try {
        if (kdf === KDF_SCRYPT) {
            const derived = scryptSync(passBytes, salt, KEY_LEN, {
                N: SCRYPT_N,
                r: SCRYPT_R,
                p: SCRYPT_P,
                maxmem: SCRYPT_MAXMEM,
            })
            const key = Uint8Array.from(derived)
            zeroize(derived)
            return key
        }
        const baseKey = await getSubtle().importKey(
            "raw",
            Uint8Array.from(passBytes),
            "PBKDF2",
            false,
            ["deriveBits"],
        )
        const bits = await getSubtle().deriveBits(
            {
                name: "PBKDF2",
                hash: "SHA-256",
                salt: Uint8Array.from(salt),
                iterations: PBKDF2_ITERATIONS,
            },
            baseKey,
            KEY_LEN * 8,
        )
        const view = new Uint8Array(bits)
        const key = Uint8Array.from(view)
        zeroize(view)
        return key
    } finally {
        zeroize(passBytes)
    }
}

function assertProfile(kdf: number, header: Uint8Array): KdfId {
    const n = readU32(header, PARAMS_OFFSET)
    const r = readU32(header, PARAMS_OFFSET + 4)
    const p = readU32(header, PARAMS_OFFSET + 8)
    const iterations = readU32(header, PARAMS_OFFSET + 12)
    if (kdf === KDF_SCRYPT) {
        if (n !== SCRYPT_N || r !== SCRYPT_R || p !== SCRYPT_P || iterations !== 0) {
            throw new EnvelopeRejected("unsupported kdf parameters")
        }
        return KDF_SCRYPT
    }
    if (kdf === KDF_PBKDF2) {
        if (iterations !== PBKDF2_ITERATIONS || n !== 0 || r !== 0 || p !== 0) {
            throw new EnvelopeRejected("unsupported kdf parameters")
        }
        return KDF_PBKDF2
    }
    throw new EnvelopeRejected("unsupported kdf")
}

async function seal(
    plaintext: Uint8Array,
    passphrase: string,
    kdf: KdfId = KDF_SCRYPT,
): Promise<Uint8Array> {
    if (passphrase.length === 0) {
        throw new EnvelopeRejected("empty passphrase")
    }
    if (kdf !== KDF_SCRYPT && kdf !== KDF_PBKDF2) {
        throw new EnvelopeRejected("unsupported kdf")
    }
    const salt = randomBytes(SALT_LEN)
    const iv = randomBytes(IV_LEN)
    const header = new Uint8Array(HEADER_LEN)
    header.set(MAGIC, 0)
    header[VERSION_OFFSET] = VERSION
    header[KDF_OFFSET] = kdf
    header.set(salt, SALT_OFFSET)
    header.set(iv, IV_OFFSET)
    if (kdf === KDF_SCRYPT) {
        writeU32(header, PARAMS_OFFSET, SCRYPT_N)
        writeU32(header, PARAMS_OFFSET + 4, SCRYPT_R)
        writeU32(header, PARAMS_OFFSET + 8, SCRYPT_P)
        writeU32(header, PARAMS_OFFSET + 12, 0)
    } else {
        writeU32(header, PARAMS_OFFSET, 0)
        writeU32(header, PARAMS_OFFSET + 4, 0)
        writeU32(header, PARAMS_OFFSET + 8, 0)
        writeU32(header, PARAMS_OFFSET + 12, PBKDF2_ITERATIONS)
    }
    const key = await deriveKey(passphrase, salt, kdf)
    try {
        const { ciphertext, tag } = await aesEncrypt(
            key,
            iv,
            plaintext,
            associatedData(header),
        )
        const envelope = new Uint8Array(HEADER_LEN + ciphertext.length)
        envelope.set(header, 0)
        envelope.set(tag, TAG_OFFSET)
        envelope.set(ciphertext, HEADER_LEN)
        return envelope
    } finally {
        zeroize(key)
    }
}

async function open(envelope: Uint8Array, passphrase: string): Promise<Uint8Array> {
    if (passphrase.length === 0) {
        throw new EnvelopeRejected("empty passphrase")
    }
    if (envelope.length < HEADER_LEN) {
        throw new EnvelopeRejected("truncated envelope")
    }
    if (!hasMagic(envelope)) {
        throw new EnvelopeRejected("unrecognized envelope")
    }
    if (envelope[VERSION_OFFSET] !== VERSION) {
        throw new EnvelopeRejected("unsupported envelope version")
    }
    const kdf = assertProfile(envelope[KDF_OFFSET], envelope)
    const salt = envelope.subarray(SALT_OFFSET, SALT_OFFSET + SALT_LEN)
    const iv = envelope.subarray(IV_OFFSET, IV_OFFSET + IV_LEN)
    const tag = envelope.subarray(TAG_OFFSET, TAG_OFFSET + TAG_LEN)
    const ciphertext = envelope.subarray(HEADER_LEN)
    const key = await deriveKey(passphrase, salt, kdf)
    try {
        return await aesDecrypt(key, iv, ciphertext, tag, associatedData(envelope))
    } finally {
        zeroize(key)
    }
}

const passphrase = "rfc-005-passphrase"
const plaintext = Uint8Array.from([
    ...new TextEncoder().encode("SENTINEL-rfc005"),
    0,
    255,
    16,
])

describe("RFC-005 DKS1 envelope", () => {
    beforeEach(() => {
        wiped.length = 0
        deriveCalls = 0
    })

    it("round-trips binary plaintext under the scrypt profile", async () => {
        const envelope = await seal(plaintext, passphrase)
        expect(envelope.subarray(0, 4)).toEqual(MAGIC)
        expect(envelope[VERSION_OFFSET]).toBe(VERSION)
        expect(envelope[KDF_OFFSET]).toBe(KDF_SCRYPT)
        expect(readU32(envelope, PARAMS_OFFSET)).toBe(SCRYPT_N)
        expect(readU32(envelope, PARAMS_OFFSET + 4)).toBe(SCRYPT_R)
        expect(readU32(envelope, PARAMS_OFFSET + 8)).toBe(SCRYPT_P)
        expect(readU32(envelope, PARAMS_OFFSET + 12)).toBe(0)
        expect(envelope.length).toBe(HEADER_LEN + plaintext.length)
        await expect(open(envelope, passphrase)).resolves.toEqual(plaintext)
    })

    it("round-trips binary plaintext under PBKDF2-SHA-256", async () => {
        const envelope = await seal(plaintext, passphrase, KDF_PBKDF2)
        expect(envelope[KDF_OFFSET]).toBe(KDF_PBKDF2)
        expect(readU32(envelope, PARAMS_OFFSET)).toBe(0)
        expect(readU32(envelope, PARAMS_OFFSET + 4)).toBe(0)
        expect(readU32(envelope, PARAMS_OFFSET + 8)).toBe(0)
        expect(readU32(envelope, PARAMS_OFFSET + 12)).toBe(PBKDF2_ITERATIONS)
        await expect(open(envelope, passphrase)).resolves.toEqual(plaintext)
    })

    it("rejects a tampered authentication tag", async () => {
        const envelope = await seal(plaintext, passphrase)
        const tampered = Uint8Array.from(envelope)
        tampered[TAG_OFFSET] ^= 0x01
        await expect(open(tampered, passphrase)).rejects.toMatchObject({
            name: "EnvelopeRejected",
            message: "authentication failed",
        })
    })

    it("rejects a tampered ciphertext byte", async () => {
        const envelope = await seal(plaintext, passphrase)
        const tampered = Uint8Array.from(envelope)
        tampered[HEADER_LEN] ^= 0x01
        await expect(open(tampered, passphrase)).rejects.toMatchObject({
            name: "EnvelopeRejected",
            message: "authentication failed",
        })
    })

    it("rejects the wrong passphrase", async () => {
        const envelope = await seal(plaintext, passphrase)
        await expect(open(envelope, "wrong-passphrase")).rejects.toMatchObject({
            name: "EnvelopeRejected",
            message: "authentication failed",
        })
    })

    it("draws a fresh IV and salt on every seal", async () => {
        const ivs: string[] = []
        const salts: string[] = []
        for (let i = 0; i < 3; i++) {
            const envelope = await seal(plaintext, passphrase)
            ivs.push(Buffer.from(envelope.subarray(IV_OFFSET, IV_OFFSET + IV_LEN)).toString("hex"))
            salts.push(
                Buffer.from(envelope.subarray(SALT_OFFSET, SALT_OFFSET + SALT_LEN)).toString("hex"),
            )
            await expect(open(envelope, passphrase)).resolves.toEqual(plaintext)
        }
        expect(new Set(ivs).size).toBe(ivs.length)
        expect(new Set(salts).size).toBe(salts.length)
    })

    it("rejects an unknown version before key derivation", async () => {
        const envelope = await seal(plaintext, passphrase)
        const flipped = Uint8Array.from(envelope)
        flipped[VERSION_OFFSET] = 2
        const callsBeforeOpen = deriveCalls
        await expect(open(flipped, passphrase)).rejects.toMatchObject({
            name: "EnvelopeRejected",
            message: "unsupported envelope version",
        })
        expect(deriveCalls).toBe(callsBeforeOpen)
    })

    it("rejects kdf ids and parameters outside the v1 profile before key derivation", async () => {
        const envelope = await seal(plaintext, passphrase)
        const callsAfterSeal = deriveCalls

        const lowered = Uint8Array.from(envelope)
        writeU32(lowered, PARAMS_OFFSET, 1024)
        await expect(open(lowered, passphrase)).rejects.toMatchObject({
            name: "EnvelopeRejected",
            message: "unsupported kdf parameters",
        })

        const unknown = Uint8Array.from(envelope)
        unknown[KDF_OFFSET] = 9
        await expect(open(unknown, passphrase)).rejects.toMatchObject({
            name: "EnvelopeRejected",
            message: "unsupported kdf",
        })

        expect(deriveCalls).toBe(callsAfterSeal)
    })

    it("rejects a truncated buffer and a non-DKS1 blob before key derivation", async () => {
        await expect(open(new Uint8Array(8), passphrase)).rejects.toMatchObject({
            name: "EnvelopeRejected",
            message: "truncated envelope",
        })
        const legacy = new Uint8Array(80).fill(0x61)
        await expect(open(legacy, passphrase)).rejects.toMatchObject({
            name: "EnvelopeRejected",
            message: "unrecognized envelope",
        })
        expect(deriveCalls).toBe(0)
    })

    it("rejects an empty passphrase before key derivation", async () => {
        await expect(seal(plaintext, "")).rejects.toMatchObject({
            name: "EnvelopeRejected",
            message: "empty passphrase",
        })
        expect(deriveCalls).toBe(0)
        const envelope = await seal(plaintext, passphrase)
        const callsAfterSeal = deriveCalls
        await expect(open(envelope, "")).rejects.toMatchObject({
            name: "EnvelopeRejected",
            message: "empty passphrase",
        })
        expect(deriveCalls).toBe(callsAfterSeal)
    })

    it("zeroes derived key bytes after seal and open", async () => {
        const envelope = await seal(plaintext, passphrase)
        await open(envelope, passphrase)
        const keys = wiped.filter(buf => buf.length === KEY_LEN)
        expect(keys.length).toBeGreaterThan(0)
        for (const key of keys) {
            expect(Array.from(key)).toEqual(new Array(KEY_LEN).fill(0))
        }
    })

    it("prefers globalThis.crypto and falls back to node:crypto", () => {
        expect(selectSubtle(asCryptoLike(globalThis.crypto), undefined)).toBe(
            globalThis.crypto.subtle,
        )
        expect(selectSubtle(undefined, asCryptoLike(nodeWebcrypto))).toBe(nodeWebcrypto.subtle)
        expect(() => selectSubtle(undefined, undefined)).toThrow(
            "no SubtleCrypto implementation available",
        )

        const fromGlobal = randomBytesFrom(asCryptoLike(globalThis.crypto), 16)
        const fromNode = randomBytesFrom(undefined, 16)
        expect(fromGlobal).toHaveLength(16)
        expect(fromNode).toHaveLength(16)
        expect(fromGlobal).not.toEqual(new Uint8Array(16))
    })
})
