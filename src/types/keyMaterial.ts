/**
 * Public key-material shapes.
 *
 * These match the byte and RSA values the SDK already returns, without
 * importing `node-forge`. A packed consumer therefore does not need
 * `@types/node-forge`.
 */

/** Ed25519 key or signature bytes. A Node Buffer is a Uint8Array. */
export type Ed25519Bytes = Uint8Array

/**
 * Ed25519 material that may be raw bytes or a binary string.
 * This is the public shape of node-forge's BinaryBuffer.
 */
export type Ed25519Material = Uint8Array | string

export interface RsaPublicKey {
    encrypt(data: string, scheme?: string, schemeOptions?: unknown): string
    verify(digest: string, signature: string, scheme?: string): boolean
}

export interface RsaComponent {
    toString(radix?: number): string
}

export interface RsaPrivateKey {
    decrypt(data: string, scheme?: string, schemeOptions?: unknown): string
    /** RSA private exponent. Present so callers can read it without node-forge types. */
    d: RsaComponent
}

export interface RsaKeyPair {
    publicKey: RsaPublicKey
    privateKey: RsaPrivateKey
}

/** PRNG surface returned by the web RSA helper. */
export interface SeededPrng {
    seedFileSync(needed?: number): string
}

/** Block proposer: raw key bytes, a binary string, or an RSA public key. */
export type BlockProposer = Ed25519Material | RsaPublicKey
