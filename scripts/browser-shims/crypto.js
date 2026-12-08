// The part of Node's `crypto` the SDK calls, on @noble and Web Crypto, for the
// browser bundles. Functions not listed stay undefined, as with the empty
// module before, so libraries that feature-detect them keep their fallbacks.
import { gcm } from "@noble/ciphers/aes"
import { sha256, sha512 } from "@noble/hashes/sha2"
import { Buffer } from "buffer"

const HASHES = { sha256, sha512 }
const GCM_TAG_BYTES = 16

const bytes = (data, encoding) => (typeof data === "string" ? Buffer.from(data, encoding ?? "utf8") : Buffer.from(data))
const output = (data, encoding) => (encoding ? Buffer.from(data).toString(encoding) : Buffer.from(data))

function unsupported(name) {
    return () => {
        throw new Error(`crypto.${name} is not available in the browser build of the SDK`)
    }
}

export function createHash(algorithm) {
    const hash = HASHES[String(algorithm).toLowerCase()]
    if (!hash) throw new Error(`createHash: ${algorithm} is not available in the browser build of the SDK`)
    const state = hash.create()
    return {
        update(data, encoding) {
            state.update(bytes(data, encoding))
            return this
        },
        digest: encoding => output(state.digest(), encoding),
    }
}

export function randomBytes(size, callback) {
    const out = Buffer.alloc(size)
    // getRandomValues fills at most 65536 bytes per call.
    for (let i = 0; i < size; i += 65536) globalThis.crypto.getRandomValues(out.subarray(i, Math.min(size, i + 65536)))
    if (callback) {
        queueMicrotask(() => callback(null, out))
        return undefined
    }
    return out
}

export const randomUUID = () => globalThis.crypto.randomUUID()
export const getRandomValues = array => globalThis.crypto.getRandomValues(array)
export const webcrypto = globalThis.crypto
export const subtle = globalThis.crypto?.subtle

function checkGcm(algorithm, key) {
    if (String(algorithm).toLowerCase() !== "aes-256-gcm" || key.length !== 32) {
        throw new Error(`${algorithm} is not available in the browser build of the SDK (only aes-256-gcm)`)
    }
}

/**
 * AES-256-GCM only. GCM authenticates the whole message, so update() collects
 * the input and final() returns all of it; update+final concatenated equals
 * Node's output.
 */
export function createCipheriv(algorithm, key, iv) {
    checkGcm(algorithm, key)
    const parts = []
    let tag
    return {
        update(data, encoding, outputEncoding) {
            parts.push(bytes(data, encoding))
            return output(new Uint8Array(0), outputEncoding)
        },
        final(outputEncoding) {
            const sealed = gcm(bytes(key), bytes(iv)).encrypt(Buffer.concat(parts))
            tag = sealed.subarray(sealed.length - GCM_TAG_BYTES)
            return output(sealed.subarray(0, sealed.length - GCM_TAG_BYTES), outputEncoding)
        },
        getAuthTag: () => Buffer.from(tag),
        setAAD: unsupported("Cipher.setAAD"),
    }
}

export function createDecipheriv(algorithm, key, iv) {
    checkGcm(algorithm, key)
    const parts = []
    let tag
    return {
        setAuthTag(authTag) {
            tag = bytes(authTag)
            return this
        },
        update(data, encoding, outputEncoding) {
            parts.push(bytes(data, encoding))
            return output(new Uint8Array(0), outputEncoding)
        },
        final(outputEncoding) {
            if (!tag) throw new Error("Unsupported state or unable to authenticate data")
            const plain = gcm(bytes(key), bytes(iv)).decrypt(Buffer.concat([...parts, tag]))
            return output(plain, outputEncoding)
        },
        setAAD: unsupported("Decipher.setAAD"),
    }
}

export default {
    createHash,
    randomBytes,
    randomUUID,
    getRandomValues,
    webcrypto,
    subtle,
    createCipheriv,
    createDecipheriv,
}
