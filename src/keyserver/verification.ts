/**
 * DAHR Attestation Verification Utilities
 *
 * Provides cryptographic verification of Key Server attestations.
 * Allows consuming apps to independently verify that the Key Server
 * actually performed the OAuth verification.
 */

import { Cryptography } from "@/encryption";
import { jcsCanonicalize } from "@/identity/vlei/jcs";
import { bytesToHex } from "@/utils/hex";
import { sha256 } from "@noble/hashes/sha2";
import type {
    DAHRAttestation,
    OAuthUserInfo,
    OAuthVerificationResult,
    WalletBinding,
} from "./types";

/** Domain separation for version 1 OAuth attestation response hashes. */
export const OAUTH_ATTESTATION_DOMAIN_PREFIX = "demos-oauth-attestation:v1:";

const DEFAULT_MAX_AGE = 3600000; // 1 hour
const DEFAULT_MAX_FUTURE_SKEW = 300000; // 5 minutes

/** Claims committed to by a version 1 OAuth attestation response hash. */
export interface OAuthAttestationClaims {
    attestationVersion: "1";
    success: true;
    user: OAuthUserInfo;
    requestHash: string;
    metadata: DAHRAttestation["metadata"];
}

/**
 * Build the response hash signed by the Key Server.
 *
 * The domain prefix and RFC 8785-style canonical JSON representation ensure
 * that the signature cannot be moved to another protocol or claim encoding.
 */
export function createOAuthAttestationResponseHash(
    claims: OAuthAttestationClaims,
): string {
    const envelope = {
        attestationVersion: claims.attestationVersion,
        success: claims.success,
        user: claims.user,
        requestHash: claims.requestHash,
        metadata: claims.metadata,
    };
    if (!hasCanonicalJsonRepresentation(envelope)) {
        throw new Error("OAuth attestation claims must use canonical JSON values");
    }
    const canonicalEnvelope = jcsCanonicalize(envelope);
    const bytes = new TextEncoder().encode(
        OAUTH_ATTESTATION_DOMAIN_PREFIX + canonicalEnvelope,
    );
    return bytesToHex(sha256(bytes));
}

/**
 * Options for attestation verification
 */
export interface VerifyAttestationOptions {
    /**
     * OAuth user whose identity fields must be bound by the attestation.
     * Required by verifyAttestation; verifyOAuthAttestation supplies it from the result.
     */
    oauthUser?: OAuthUserInfo;

    /**
     * Maximum age of attestation in milliseconds (default: 1 hour).
     * Set to 0 to disable expiration validation; future-skew validation remains active.
     */
    maxAge?: number;

    /** Maximum allowed future clock skew in milliseconds (default: 5 minutes). */
    maxFutureSkew?: number;

    /** Expected request hash when verifying a particular request. */
    expectedRequestHash?: string;

    /** Expected session identifier when verifying a particular OAuth session. */
    expectedSessionId?: string;

    /** Expected node public key (optional additional validation). */
    expectedNodePubKey?: string;

    /**
     * Expected wallet binding for this OAuth flow. Use null to require no binding;
     * leave undefined when the caller is not making a wallet-context assertion.
     */
    expectedWalletBinding?: WalletBinding | null;
}

/**
 * Result of attestation verification
 */
export interface AttestationVerificationResult {
    /** Whether the attestation is valid */
    valid: boolean;

    /** Reason for failure (if invalid) */
    reason?: string;

    /** Attestation metadata for logging/auditing */
    metadata?: DAHRAttestation["metadata"];
}

/**
 * Verify a DAHR attestation from Key Server
 *
 * This function verifies:
 * 1. The response hash commits to the complete OAuth result and attestation metadata
 * 2. The Ed25519 signature is valid for that reconstructed response hash
 * 3. The signature was made by the expected Key Server public key
 * 4. The attestation is neither expired nor too far in the future
 * 5. Any expected request, session, node, and wallet context matches
 *
 * @param attestation - The DAHR attestation to verify
 * @param keyServerPubKey - Expected Key Server public key (hex-encoded)
 * @param options - OAuth user and additional verification options
 * @returns Verification result with validity and reason
 *
 * @example
 * ```typescript
 * const result = await client.verifyOAuth("github", { ... });
 *
 * const verification = verifyAttestation(
 *     result.attestation,
 *     KNOWN_KEY_SERVER_PUBKEY,
 *     { oauthUser: result.user },
 * );
 *
 * if (!verification.valid) {
 *     console.error("Attestation invalid:", verification.reason);
 * }
 * ```
 */
export function verifyAttestation(
    attestation: DAHRAttestation,
    keyServerPubKey: string,
    options?: VerifyAttestationOptions,
): AttestationVerificationResult {
    const {
        oauthUser,
        maxAge = DEFAULT_MAX_AGE,
        maxFutureSkew = DEFAULT_MAX_FUTURE_SKEW,
        expectedRequestHash,
        expectedSessionId,
        expectedNodePubKey,
        expectedWalletBinding,
    } = options ?? {};

    if (!hasValidAttestationStructure(attestation)) {
        return {
            valid: false,
            reason: "Invalid attestation structure",
        };
    }

    if (attestation.attestationVersion !== "1") {
        return {
            valid: false,
            reason: `Unsupported attestation version: ${String(attestation.attestationVersion)}`,
        };
    }

    if (attestation.signature.type !== "Ed25519") {
        return {
            valid: false,
            reason: `Unsupported signature type: ${attestation.signature.type}`,
        };
    }

    if (oauthUser === undefined) {
        return {
            valid: false,
            reason: "OAuth user is required for attestation verification",
        };
    }

    if (!isOAuthUserInfo(oauthUser)) {
        return {
            valid: false,
            reason: "Invalid OAuth user for attestation verification",
        };
    }

    if (!isNonNegativeFinite(maxAge) || !isNonNegativeFinite(maxFutureSkew)) {
        return {
            valid: false,
            reason: "Invalid attestation verification time bounds",
        };
    }

    if (!hasValidExpectedContext({
        expectedRequestHash,
        expectedSessionId,
        expectedNodePubKey,
        expectedWalletBinding,
    })) {
        return {
            valid: false,
            reason: "Invalid expected attestation context",
        };
    }

    // Pin the actual verification key before using any embedded claims.
    if (attestation.metadata.keyServerPubKey !== keyServerPubKey) {
        return {
            valid: false,
            reason: "Key Server public key mismatch",
            metadata: attestation.metadata,
        };
    }

    let expectedResponseHash: string;
    try {
        expectedResponseHash = createOAuthAttestationResponseHash({
            attestationVersion: attestation.attestationVersion,
            success: true,
            user: oauthUser,
            requestHash: attestation.requestHash,
            metadata: attestation.metadata,
        });
    } catch {
        return {
            valid: false,
            reason: "Invalid OAuth attestation claims",
            metadata: attestation.metadata,
        };
    }

    if (attestation.responseHash !== expectedResponseHash) {
        return {
            valid: false,
            reason: "Attestation response hash mismatch",
            metadata: attestation.metadata,
        };
    }

    // Verify the Key Server signature over the reconstructed canonical commitment.
    try {
        const isValid = Cryptography.ed25519.verify(
            expectedResponseHash,
            hexToBuffer(attestation.signature.data, 64),
            hexToBuffer(keyServerPubKey, 32),
        );

        if (!isValid) {
            return {
                valid: false,
                reason: "Signature verification failed",
                metadata: attestation.metadata,
            };
        }
    } catch (error) {
        return {
            valid: false,
            reason: `Signature verification error: ${(error as Error).message}`,
            metadata: attestation.metadata,
        };
    }

    if (
        expectedRequestHash !== undefined &&
        attestation.requestHash !== expectedRequestHash
    ) {
        return {
            valid: false,
            reason: "Request hash mismatch",
            metadata: attestation.metadata,
        };
    }

    if (
        expectedSessionId !== undefined &&
        attestation.metadata.sessionId !== expectedSessionId
    ) {
        return {
            valid: false,
            reason: "Session ID mismatch",
            metadata: attestation.metadata,
        };
    }

    if (
        expectedNodePubKey !== undefined &&
        attestation.metadata.nodePubKey !== expectedNodePubKey
    ) {
        return {
            valid: false,
            reason: "Node public key mismatch",
            metadata: attestation.metadata,
        };
    }

    if (
        expectedWalletBinding !== undefined &&
        !matchesExpectedWalletBinding(
            attestation.metadata.walletBinding,
            expectedWalletBinding,
        )
    ) {
        return {
            valid: false,
            reason: "Wallet binding mismatch",
            metadata: attestation.metadata,
        };
    }

    const age = Date.now() - attestation.metadata.timestamp;
    if (age < -maxFutureSkew) {
        return {
            valid: false,
            reason: "Attestation timestamp is too far in the future",
            metadata: attestation.metadata,
        };
    }
    if (maxAge > 0 && age > maxAge) {
        return {
            valid: false,
            reason: `Attestation expired (age: ${Math.round(age / 1000)}s, max: ${Math.round(maxAge / 1000)}s)`,
            metadata: attestation.metadata,
        };
    }

    return {
        valid: true,
        metadata: attestation.metadata,
    };
}

/**
 * Verify attestation from a full OAuth verification result
 *
 * The wrapper binds the result's complete user object into the canonical
 * response hash before applying signature, freshness, and context checks.
 *
 * @param result - The OAuth verification result
 * @param keyServerPubKey - Expected Key Server public key (hex-encoded)
 * @param options - Additional verification options
 * @returns Verification result
 */
export function verifyOAuthAttestation(
    result: OAuthVerificationResult,
    keyServerPubKey: string,
    options?: VerifyAttestationOptions,
): AttestationVerificationResult {
    if (!result?.attestation) {
        return {
            valid: false,
            reason: "No attestation in result",
        };
    }

    if (result.success !== true) {
        return {
            valid: false,
            reason: "OAuth verification was not successful",
        };
    }

    return verifyAttestation(result.attestation, keyServerPubKey, {
        ...options,
        oauthUser: result.user,
    });
}

function hasValidAttestationStructure(attestation: unknown): attestation is DAHRAttestation {
    try {
        if (
            !isPlainObject(attestation) ||
            !hasCanonicalJsonRepresentation(attestation)
        ) {
            return false;
        }
        const signature = attestation.signature;
        const metadata = attestation.metadata;
        return (
            hasOwnProperties(attestation, [
                "attestationVersion",
                "requestHash",
                "responseHash",
                "signature",
                "metadata",
            ]) &&
            typeof attestation.attestationVersion === "string" &&
            isHexOfByteLength(attestation.requestHash, 32) &&
            isHexOfByteLength(attestation.responseHash, 32, false) &&
            isPlainObject(signature) &&
            hasOwnProperties(signature, ["type", "data"]) &&
            typeof signature.type === "string" &&
            isHexOfByteLength(signature.data, 64) &&
            isPlainObject(metadata) &&
            hasOwnProperties(metadata, [
                "sessionId",
                "timestamp",
                "keyServerPubKey",
                "nodePubKey",
                "version",
            ]) &&
            isNonEmptyString(metadata.sessionId) &&
            Number.isSafeInteger(metadata.timestamp) &&
            metadata.timestamp >= 0 &&
            isHexOfByteLength(metadata.keyServerPubKey, 32) &&
            isHexOfByteLength(metadata.nodePubKey, 32) &&
            isNonEmptyString(metadata.version) &&
            (metadata.walletBinding === undefined ||
                (hasOwnProperties(metadata, ["walletBinding"]) &&
                    isWalletBinding(metadata.walletBinding)))
        );
    } catch {
        return false;
    }
}

function isOAuthUserInfo(value: unknown): value is OAuthUserInfo {
    try {
        if (!isPlainObject(value) || !hasCanonicalJsonRepresentation(value)) {
            return false;
        }
        return (
            hasOwnProperties(value, [
                "service",
                "providerId",
                "username",
                "verifiedAt",
            ]) &&
            (value.service === "github" || value.service === "discord") &&
            isNonEmptyString(value.providerId) &&
            isNonEmptyString(value.username) &&
            (value.email === undefined ||
                (hasOwnProperties(value, ["email"]) &&
                    typeof value.email === "string")) &&
            (value.avatarUrl === undefined ||
                (hasOwnProperties(value, ["avatarUrl"]) &&
                    typeof value.avatarUrl === "string")) &&
            Number.isSafeInteger(value.verifiedAt) &&
            value.verifiedAt >= 0
        );
    } catch {
        return false;
    }
}

function isWalletBinding(value: unknown): value is WalletBinding {
    try {
        if (!isPlainObject(value) || !hasCanonicalJsonRepresentation(value)) {
            return false;
        }
        return (
            hasOwnProperties(value, ["address", "signature", "signatureType"]) &&
            isNonEmptyString(value.address) &&
            isNonEmptyString(value.signature) &&
            (value.signatureType === "evm" ||
                value.signatureType === "solana" ||
                value.signatureType === "ed25519")
        );
    } catch {
        return false;
    }
}

function hasValidExpectedContext(options?: VerifyAttestationOptions): boolean {
    try {
        if (!options) return true;
        return (
            (options.expectedRequestHash === undefined ||
                isHexOfByteLength(options.expectedRequestHash, 32)) &&
            (options.expectedSessionId === undefined ||
                isNonEmptyString(options.expectedSessionId)) &&
            (options.expectedNodePubKey === undefined ||
                isHexOfByteLength(options.expectedNodePubKey, 32)) &&
            (options.expectedWalletBinding === undefined ||
                options.expectedWalletBinding === null ||
                isWalletBinding(options.expectedWalletBinding))
        );
    } catch {
        return false;
    }
}

function matchesExpectedWalletBinding(
    actual: WalletBinding | undefined,
    expected: WalletBinding | null,
): boolean {
    if (expected === null) return actual === undefined;
    return (
        actual?.address === expected.address &&
        actual.signature === expected.signature &&
        actual.signatureType === expected.signatureType
    );
}

function isPlainObject(value: unknown): value is Record<string, any> {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function hasCanonicalJsonRepresentation(
    value: unknown,
    seen = new Set<object>(),
): boolean {
    if (value === null || typeof value === "boolean") return true;
    if (typeof value === "string") return value === value.normalize("NFC");
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value !== "object") return false;
    if (seen.has(value)) return false;
    seen.add(value);

    if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index++) {
            if (!(index in value) || !hasCanonicalJsonRepresentation(value[index], seen)) {
                seen.delete(value);
                return false;
            }
        }
        seen.delete(value);
        return true;
    }

    if (!isPlainObject(value) || Object.getOwnPropertySymbols(value).length > 0) {
        seen.delete(value);
        return false;
    }

    const propertyNames = Object.getOwnPropertyNames(value);
    const enumerableKeys = Object.keys(value);
    if (propertyNames.length !== enumerableKeys.length) {
        seen.delete(value);
        return false;
    }

    for (const key in value) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) {
            seen.delete(value);
            return false;
        }
    }

    for (const key of enumerableKeys) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (
            key !== key.normalize("NFC") ||
            !descriptor?.enumerable ||
            !("value" in descriptor) ||
            !hasCanonicalJsonRepresentation(descriptor.value, seen)
        ) {
            seen.delete(value);
            return false;
        }
    }

    seen.delete(value);
    return true;
}

function hasOwnProperties(
    value: Record<string, any>,
    propertyNames: string[],
): boolean {
    return propertyNames.every(propertyName =>
        Object.prototype.hasOwnProperty.call(value, propertyName),
    );
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.length > 0;
}

function isNonNegativeFinite(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isHexOfByteLength(
    value: unknown,
    expectedBytes: number,
    allowPrefix = true,
): value is string {
    if (typeof value !== "string") return false;
    const hasPrefix = value.startsWith("0x") || value.startsWith("0X");
    if (hasPrefix && !allowPrefix) return false;
    const cleanHex = hasPrefix ? value.slice(2) : value;
    return (
        cleanHex.length === expectedBytes * 2 &&
        /^[0-9a-fA-F]+$/.test(cleanHex)
    );
}

/** Convert a validated hex string to a fixed-length Buffer. */
function hexToBuffer(hex: string, expectedBytes: number): Buffer {
    if (!isHexOfByteLength(hex, expectedBytes)) {
        throw new Error(`Expected ${expectedBytes}-byte hex value`);
    }
    const cleanHex = hex.startsWith("0x") || hex.startsWith("0X")
        ? hex.slice(2)
        : hex;
    return Buffer.from(cleanHex, "hex");
}
