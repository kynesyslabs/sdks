/* LICENSE

© 2023 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/

import * as crypto from "crypto"
import * as path from "path"
import forge from "node-forge"

// Helper to dynamically import fs (Node.js only) - avoids bundling fs for browser builds
const getFs = async () => (await import("fs")).promises

import * as bip39 from "@scure/bip39"
import { HexToForge } from "@/utils/dataManipulation"
import { Hashing } from "./Hashing"
import { warnLegacySeedPath } from "./legacySeedWarning"
import { writePrivateFile } from "./privateFile"

/** Authenticated private-key file: scrypt (N=16384, r=8, p=1) and AES-256-GCM. */
const ENCRYPTED_KEY_VERSION = 1
const ENCRYPTED_KEY_AAD = Buffer.from("demos-encrypted-key-v1")
const ENCRYPTED_KEY_SALT_BYTES = 16
const ENCRYPTED_KEY_IV_BYTES = 12
const ENCRYPTED_KEY_TAG_BYTES = 16
const ENCRYPTED_KEY_LENGTH = 64
const SCRYPT_KEY_BYTES = 32
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const

interface EncryptedKeyEnvelope {
    v: typeof ENCRYPTED_KEY_VERSION
    salt: string
    iv: string
    tag: string
    ct: string
}

function privateKeyBytes(privateKey: unknown): Buffer {
    if (typeof privateKey === "string") {
        const hex = privateKey.startsWith("0x") ? privateKey.slice(2) : privateKey
        if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) {
            throw new Error("Private key hex is invalid")
        }
        return Buffer.from(hex, "hex")
    }
    if (Buffer.isBuffer(privateKey) || privateKey instanceof Uint8Array) {
        return Buffer.from(privateKey)
    }
    throw new Error("Private key must be 64 bytes")
}

function isEncryptedKeyEnvelope(value: unknown): value is EncryptedKeyEnvelope {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false
    }
    const record = value as Record<string, unknown>
    return (
        record.v === ENCRYPTED_KEY_VERSION &&
        typeof record.salt === "string" &&
        typeof record.iv === "string" &&
        typeof record.tag === "string" &&
        typeof record.ct === "string"
    )
}

function decodeEnvelopeField(value: string, expectedLength: number): Buffer | null {
    const bytes = Buffer.from(value, "base64")
    return bytes.length === expectedLength ? bytes : null
}

function encryptPrivateKey(plaintext: Buffer, password: string): string {
    const salt = crypto.randomBytes(ENCRYPTED_KEY_SALT_BYTES)
    const iv = crypto.randomBytes(ENCRYPTED_KEY_IV_BYTES)
    const key = crypto.scryptSync(password, salt, SCRYPT_KEY_BYTES, SCRYPT_PARAMS)
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv)
    cipher.setAAD(ENCRYPTED_KEY_AAD)
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const envelope: EncryptedKeyEnvelope = {
        v: ENCRYPTED_KEY_VERSION,
        salt: salt.toString("base64"),
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        ct: ciphertext.toString("base64"),
    }
    return JSON.stringify(envelope)
}

function decryptPrivateKey(encoded: string, password: string): Buffer {
    let parsed: unknown
    try {
        parsed = JSON.parse(encoded)
    } catch {
        throw new Error("Encrypted key file is not valid")
    }
    if (!isEncryptedKeyEnvelope(parsed)) {
        throw new Error("Encrypted key file is not valid")
    }

    const salt = decodeEnvelopeField(parsed.salt, ENCRYPTED_KEY_SALT_BYTES)
    const iv = decodeEnvelopeField(parsed.iv, ENCRYPTED_KEY_IV_BYTES)
    const tag = decodeEnvelopeField(parsed.tag, ENCRYPTED_KEY_TAG_BYTES)
    const ciphertext = Buffer.from(parsed.ct, "base64")
    if (!salt || !iv || !tag || ciphertext.length === 0) {
        throw new Error("Encrypted key file is not valid")
    }

    const key = crypto.scryptSync(password, salt, SCRYPT_KEY_BYTES, SCRYPT_PARAMS)
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv)
    decipher.setAAD(ENCRYPTED_KEY_AAD)
    decipher.setAuthTag(tag)
    let plaintext: Buffer
    try {
        plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    } catch {
        throw new Error("Failed to decrypt key: wrong password or tampered ciphertext")
    }
    if (plaintext.length !== ENCRYPTED_KEY_LENGTH) {
        throw new Error("Failed to decrypt key: wrong password or tampered ciphertext")
    }
    return plaintext
}

/** @internal Shared legacy derivation, including its existing warning behavior. */
export function deriveKeyPairFromSeed(seed: string | Buffer | Uint8Array) {
    // UnifiedCrypto supplies a 32-byte HKDF result, not a mnemonic/BIP39 seed.
    if (typeof seed === "string" || seed.length === 64) {
        warnLegacySeedPath("legacy")
    }
    if (typeof seed === "string") {
        seed = bip39.mnemonicToSeedSync(seed)
    }

    const stringSeed = seed.toString()
    // "raw" keeps keys derived from a Buffer seed (whose toString is
    // not ASCII) the same as before Hashing.sha256 switched to UTF-8
    const hashedSeed = Hashing.sha256(stringSeed, "raw")
    const bufferSeed = Buffer.from(hashedSeed, "hex")

    return forge.pki.ed25519.generateKeyPair({ seed: bufferSeed })
}

export class Cryptography {
    /**
     * Validates and sanitizes file paths to prevent path traversal attacks
     * @param filePath The file path to validate
     * @returns The sanitized absolute path
     * @throws Error if the path contains dangerous characters or patterns
     */
    private static validateFilePath(filePath: string): string {
        // Check for null bytes which can be used in path injection attacks
        if (filePath.includes('\0')) {
            throw new Error('Invalid file path: null byte detected')
        }

        const safeBaseDir = path.resolve(process.cwd())
        const resolvedPath = path.resolve(safeBaseDir, filePath)

        // Verify the resolved path is within the safe base directory
        if (!resolvedPath.startsWith(safeBaseDir + path.sep) && resolvedPath !== safeBaseDir) {
            throw new Error('Path traversal attempt detected. Access is restricted.')
        }

        return resolvedPath
    }
    static new() {
        const seed = forge.random.getBytesSync(32)
        const keys = forge.pki.ed25519.generateKeyPair({ seed })
        return keys
    }

    // INFO Method to generate a new key pair from a seed
    /**
     * Creates a new keypair from a phrase or seed bytes.
     * @deprecated For new wallets, use Demos.connectWallet(mnemonic).
     * Both phrase and byte inputs use this low-level legacy derivation. Raw derived
     * seeds are still used internally by UnifiedCrypto; do not change their encoding.
     * @param seed White-space separated words or seed bytes.
     * @returns A new keypair
     */
    static newFromSeed(seed: string | Buffer | Uint8Array) {
        return deriveKeyPairFromSeed(seed)
    }

    // TODO Eliminate the old legacy compatibility
    // The file holds the plaintext private key, so it is written owner-only.
    static async save(keypair: forge.pki.KeyPair, path: string, mode = "hex") {
        if (mode === "hex") {
            await writePrivateFile(path, Cryptography.saveToHex(keypair.privateKey))
        } else {
            await writePrivateFile(path, JSON.stringify(keypair.privateKey))
        }
    }

    static saveToHex(forgeBuffer: forge.pki.PrivateKey): string {
        //console.log(forgeBuffer) // REVIEW if it is like this
        let stringBuffer = forgeBuffer.toString("hex")
        return "0x" + stringBuffer
    }

    // SECTION Encrypted save and load
    static async saveEncrypted(
        keypair: forge.pki.KeyPair,
        path: string,
        password: string,
    ) {
        const safePath = Cryptography.validateFilePath(path)
        const plaintext = privateKeyBytes(keypair.privateKey)
        if (plaintext.length !== ENCRYPTED_KEY_LENGTH) {
            throw new Error("Private key must be 64 bytes")
        }
        await writePrivateFile(safePath, encryptPrivateKey(plaintext, password))
    }

    static async loadEncrypted(path: string, password: string) {
        const fs = await getFs()
        // Validate and sanitize the file path to prevent path traversal attacks
        const safePath = Cryptography.validateFilePath(path)
        const encoded = await fs.readFile(safePath, "utf8")
        const privateKey = decryptPrivateKey(encoded, password)
        const publicKey = forge.pki.ed25519.publicKeyFromPrivateKey({ privateKey })
        return { privateKey, publicKey }
    }
    // !SECTION Encrypted save and load

    // NOTE Accepts both file paths and strings being either hex or buffer strings
    static async load(path: string, isFile = true): Promise<forge.pki.KeyPair> {
        let keypair: forge.pki.KeyPair = {
            privateKey: null,
            publicKey: null,
        }
        let content: string
        if (isFile) {
            const fs = await getFs()
            // Validate and sanitize the file path to prevent path traversal attacks
            const safePath = Cryptography.validateFilePath(path)
            content = await fs.readFile(safePath, "utf8")
        } else {
            content = path
        }
        if (content.includes("{")) {
            keypair = Cryptography.loadFromBufferString(content)
        } else {
            keypair = Cryptography.loadFromHex(content)
        }
        return keypair
    }

    static loadFromHex(content: string): forge.pki.KeyPair {
        let keypair = { publicKey: null, privateKey: null }
        content = content.slice(2)
        let finalArray = new Uint8Array(64)
        for (let i = 0; i < content.length; i += 2) {
            const hexValue = content.substr(i, 2)
            const decimalValue = parseInt(hexValue, 16)
            finalArray[i / 2] = decimalValue
        }

        keypair.privateKey = Buffer.from(finalArray)
        keypair.publicKey = forge.pki.ed25519.publicKeyFromPrivateKey({
            privateKey: keypair.privateKey,
        })
        return keypair
    }

    static loadFromBufferString(content: string): forge.pki.KeyPair {
        let keypair = { publicKey: null, privateKey: null }
        keypair.privateKey = Buffer.from(JSON.parse(content))
        keypair.publicKey = forge.pki.ed25519.publicKeyFromPrivateKey({
            privateKey: keypair.privateKey,
        })
        return keypair
    }

    static sign(
        message: string | Uint8Array,
        privateKey: forge.pki.ed25519.BinaryBuffer | any,
    ) {
        // REVIEW Test HexToForge support
        if (privateKey.type == "string") {
            privateKey = HexToForge(privateKey)
        }

        // A string is signed as its UTF-8 bytes, a byte array as given
        if (typeof message !== "string") {
            return forge.pki.ed25519.sign({ message, privateKey })
        }
        return forge.pki.ed25519.sign({
            message,
            encoding: "utf8",
            privateKey,
        })
    }

    static verify(
        signed: string | Uint8Array,
        signature: any | forge.pki.ed25519.BinaryBuffer,
        publicKey: any | forge.pki.ed25519.BinaryBuffer,
    ) {
        // REVIEW Test HexToForge support
        if (signature.type == "string") {
            signature = HexToForge(signature)
        }
        if (publicKey.type == "string") {
            publicKey = HexToForge(publicKey)
        }

        // Also, we have to sanitize buffers so that they are forge compatible
        if (signature.type == "Buffer") {
            signature = Buffer.from(signature) // REVIEW Does not work in bun
        }
        if (publicKey.type == "Buffer") {
            publicKey = Buffer.from(publicKey) // REVIEW Does not work in bun
        }

        if (typeof signed !== "string") {
            return forge.pki.ed25519.verify({
                message: signed,
                signature: signature,
                publicKey: publicKey,
            })
        }
        return forge.pki.ed25519.verify({
            message: signed,
            encoding: "utf8",
            signature: signature,
            publicKey: publicKey,
        })
    }

    static ed25519 = {
        sign: (
            message: string,
            privateKey: forge.pki.ed25519.BinaryBuffer | any,
        ) => {
            // REVIEW Test HexToForge support
            if (privateKey.type == "string") {
                console.log("[HexToForge] Deriving a buffer from privateKey...")
                privateKey = HexToForge(privateKey)
            }

            return forge.pki.ed25519.sign({
                message,
                encoding: "utf8",
                privateKey,
            })
        },

        verify: (
            signed: string,
            signature: any | forge.pki.ed25519.BinaryBuffer,
            publicKey: any | forge.pki.ed25519.BinaryBuffer,
        ) => {
            // REVIEW Test HexToForge support
            if (signature.type == "string") {
                signature = HexToForge(signature)
            }
            if (publicKey.type == "string") {
                publicKey = HexToForge(publicKey)
            }

            // Also, we have to sanitize buffers so that they are forge compatible
            if (signature.type == "Buffer") {
                signature = Buffer.from(signature) // REVIEW Does not work in bun
            }
            if (publicKey.type == "Buffer") {
                publicKey = Buffer.from(publicKey) // REVIEW Does not work in bun
            }

            return forge.pki.ed25519.verify({
                message: signed,
                encoding: "utf8",
                signature: signature,
                publicKey: publicKey,
            })
        },
    }

    static rsa = {
        // INFO Encryption method using the public key
        encrypt: (
            message: string,
            publicKey: any | forge.pki.rsa.PublicKey,
        ): [boolean, any] => {
            // NOTE Supporting "fake buffers" from web browsers
            if (publicKey.type == "Buffer") {
                publicKey = Buffer.from(publicKey)
            }
            // Converting the message and decrypting it
            let based = forge.util.encode64(message)
            const encrypted = publicKey.encrypt(based)
            return [true, encrypted]
        },

        // INFO Decryption method using the private key
        decrypt: (
            message: string,
            privateKey: any | forge.pki.rsa.PrivateKey = null,
        ): [boolean, any] => {
            // NOTE Supporting "fake buffers" from web browsers
            try {
                if (privateKey.type == "Buffer") {
                    privateKey = Buffer.from(privateKey)
                }
            } catch (e) {
                console.error(
                    "[DECRYPTION] Looks like there is nothing to normalize here, let's proceed\n",
                )
                console.error(e)
            }
            // Converting back the message and decrypting it
            // NOTE If no private key is provided, we try to use our one
            if (!privateKey) {
                return [false, "No private key found"]
            }
            let debased = forge.util.decode64(message)
            const decrypted = privateKey.decrypt(debased)
            return [true, decrypted.toString()]
        },
    }
}
