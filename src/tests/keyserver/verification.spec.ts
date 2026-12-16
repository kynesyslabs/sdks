/**
 * Attestation Verification Tests
 *
 * Tests for the DAHR attestation verification utilities.
 */

import {
    createOAuthAttestationResponseHash,
    verifyAttestation,
    verifyOAuthAttestation,
} from "@/keyserver/verification";
import type {
    DAHRAttestation,
    OAuthUserInfo,
    OAuthVerificationResult,
    VerifyAttestationOptions,
    WalletBinding,
} from "@/keyserver";
import { Cryptography } from "@/encryption";
import * as crypto from "crypto";

describe("Attestation Verification", () => {
    const seed = crypto.randomBytes(32);
    const testKeypair = Cryptography.newFromSeed(seed);
    const keyServerPubKey = Buffer.from(testKeypair.publicKey).toString("hex");
    const keyServerPrivKey = testKeypair.privateKey;
    const requestHash = "ab".repeat(32);
    const nodePubKey = "cd".repeat(32);
    const sessionId = "session123";
    const walletBinding: WalletBinding = {
        address: "0x1234567890abcdef",
        signature: "0xwalletsignature",
        signatureType: "evm",
    };

    function createUser(overrides: Partial<OAuthUserInfo> = {}): OAuthUserInfo {
        return {
            service: "github",
            providerId: "12345",
            username: "testuser",
            email: "test@example.com",
            avatarUrl: "https://example.com/avatar.png",
            verifiedAt: Date.now(),
            ...overrides,
        };
    }

    function createMetadata(
        overrides: Partial<DAHRAttestation["metadata"]> = {},
    ): DAHRAttestation["metadata"] {
        return {
            sessionId,
            timestamp: Date.now(),
            keyServerPubKey,
            nodePubKey,
            version: "1.0.0",
            walletBinding: { ...walletBinding },
            ...overrides,
        };
    }

    function createValidOAuthResult(
        values: {
            user?: OAuthUserInfo;
            metadata?: DAHRAttestation["metadata"];
            requestHash?: string;
        } = {},
    ): OAuthVerificationResult {
        const user = values.user ?? createUser();
        const metadata = values.metadata ?? createMetadata();
        const signedRequestHash = values.requestHash ?? requestHash;
        const responseHash = createOAuthAttestationResponseHash({
            attestationVersion: "1",
            success: true,
            user,
            requestHash: signedRequestHash,
            metadata,
        });
        const signature = Cryptography.ed25519.sign(
            responseHash,
            keyServerPrivKey,
        );

        return {
            success: true,
            user,
            attestation: {
                attestationVersion: "1",
                requestHash: signedRequestHash,
                responseHash,
                signature: {
                    type: "Ed25519",
                    data: Buffer.from(signature).toString("hex"),
                },
                metadata,
            },
        };
    }

    describe("verifyAttestation", () => {
        test("returns valid for an untampered canonical attestation", () => {
            const oauthResult = createValidOAuthResult();

            const result = verifyAttestation(
                oauthResult.attestation,
                keyServerPubKey,
                { oauthUser: oauthResult.user },
            );

            expect(result.valid).toBe(true);
            expect(result.metadata?.sessionId).toBe(sessionId);
        });

        test("requires the OAuth user for raw attestation verification", () => {
            const oauthResult = createValidOAuthResult();

            const result = verifyAttestation(
                oauthResult.attestation,
                keyServerPubKey,
            );

            expect(result.valid).toBe(false);
            expect(result.reason).toBe(
                "OAuth user is required for attestation verification",
            );
        });

        test("returns invalid for mismatched key server public key", () => {
            const oauthResult = createValidOAuthResult();

            const result = verifyAttestation(
                oauthResult.attestation,
                "11".repeat(32),
                { oauthUser: oauthResult.user },
            );

            expect(result.valid).toBe(false);
            expect(result.reason).toBe("Key Server public key mismatch");
        });

        test("returns invalid for tampered signature", () => {
            const oauthResult = createValidOAuthResult();
            oauthResult.attestation.signature.data = "0".repeat(128);

            const result = verifyAttestation(
                oauthResult.attestation,
                keyServerPubKey,
                { oauthUser: oauthResult.user },
            );

            expect(result.valid).toBe(false);
            expect(result.reason).toBe("Signature verification failed");
        });

        test("returns invalid for tampered response hash", () => {
            const oauthResult = createValidOAuthResult();
            oauthResult.attestation.responseHash = "12".repeat(32);

            const result = verifyAttestation(
                oauthResult.attestation,
                keyServerPubKey,
                { oauthUser: oauthResult.user },
            );

            expect(result.valid).toBe(false);
            expect(result.reason).toBe("Attestation response hash mismatch");
        });

        test("returns invalid for expired signed attestation", () => {
            const oauthResult = createValidOAuthResult({
                metadata: createMetadata({ timestamp: Date.now() - 7200000 }),
            });

            const result = verifyAttestation(
                oauthResult.attestation,
                keyServerPubKey,
                {
                    oauthUser: oauthResult.user,
                    maxAge: 3600000,
                },
            );

            expect(result.valid).toBe(false);
            expect(result.reason).toContain("expired");
        });

        test("keeps future-skew validation when expiration is disabled", () => {
            const oauthResult = createValidOAuthResult({
                metadata: createMetadata({ timestamp: Date.now() + 600000 }),
            });

            const result = verifyAttestation(
                oauthResult.attestation,
                keyServerPubKey,
                {
                    oauthUser: oauthResult.user,
                    maxAge: 0,
                    maxFutureSkew: 300000,
                },
            );

            expect(result.valid).toBe(false);
            expect(result.reason).toContain("future");
        });

        test("accepts a signed timestamp within the future-skew bound", () => {
            const oauthResult = createValidOAuthResult({
                metadata: createMetadata({ timestamp: Date.now() + 60000 }),
            });

            const result = verifyAttestation(
                oauthResult.attestation,
                keyServerPubKey,
                {
                    oauthUser: oauthResult.user,
                    maxFutureSkew: 300000,
                },
            );

            expect(result.valid).toBe(true);
        });

        test("allows old signed attestations when expiration is explicitly disabled", () => {
            const oauthResult = createValidOAuthResult({
                metadata: createMetadata({ timestamp: Date.now() - 86400000 }),
            });

            const result = verifyAttestation(
                oauthResult.attestation,
                keyServerPubKey,
                {
                    oauthUser: oauthResult.user,
                    maxAge: 0,
                },
            );

            expect(result.valid).toBe(true);
        });

        test("returns invalid for unsupported signature type", () => {
            const oauthResult = createValidOAuthResult();
            (oauthResult.attestation.signature as any).type = "RSA";

            const result = verifyAttestation(
                oauthResult.attestation,
                keyServerPubKey,
                { oauthUser: oauthResult.user },
            );

            expect(result.valid).toBe(false);
            expect(result.reason).toContain("Unsupported signature type");
        });

        test("returns invalid for null attestation", () => {
            const result = verifyAttestation(null as any, keyServerPubKey, {
                oauthUser: createUser(),
            });

            expect(result.valid).toBe(false);
            expect(result.reason).toBe("Invalid attestation structure");
        });

        test("rejects an opaque genuinely signed legacy response hash", () => {
            const oauthResult = createValidOAuthResult();
            const legacyResponseHash = "34".repeat(32);
            oauthResult.attestation.responseHash = legacyResponseHash;
            oauthResult.attestation.signature.data = Buffer.from(
                Cryptography.ed25519.sign(
                    legacyResponseHash,
                    keyServerPrivKey,
                ),
            ).toString("hex");

            const result = verifyAttestation(
                oauthResult.attestation,
                keyServerPubKey,
                { oauthUser: oauthResult.user },
            );

            expect(result.valid).toBe(false);
            expect(result.reason).toBe("Attestation response hash mismatch");
        });
    });

    describe("canonical claim binding", () => {
        type ResultMutation = (result: OAuthVerificationResult) => void;

        const userMutations: Array<[string, ResultMutation]> = [
            ["service", result => {
                result.user.service = "discord";
            }],
            ["provider ID", result => {
                result.user.providerId = "67890";
            }],
            ["username", result => {
                result.user.username = "attacker";
            }],
            ["email", result => {
                result.user.email = "attacker@example.com";
            }],
            ["avatar URL", result => {
                result.user.avatarUrl = "https://evil.example/avatar";
            }],
            ["verification timestamp", result => {
                result.user.verifiedAt += 1;
            }],
        ];

        test.each(userMutations)(
            "rejects a mutated OAuth user %s",
            (_field, mutate) => {
                const oauthResult = createValidOAuthResult();
                mutate(oauthResult);

                const result = verifyOAuthAttestation(
                    oauthResult,
                    keyServerPubKey,
                );

                expect(result.valid).toBe(false);
                expect(result.reason).toBe("Attestation response hash mismatch");
            },
        );

        test("binds additional OAuth user fields present in the signed result", () => {
            const user = createUser() as OAuthUserInfo & { displayName: string };
            user.displayName = "Trusted Name";
            const oauthResult = createValidOAuthResult({ user });
            user.displayName = "Attacker Name";

            const result = verifyOAuthAttestation(
                oauthResult,
                keyServerPubKey,
            );

            expect(result.valid).toBe(false);
            expect(result.reason).toBe("Attestation response hash mismatch");
        });

        test("rejects non-canonical Unicode claim encodings", () => {
            const oauthResult = createValidOAuthResult({
                user: createUser({ username: "caf\u00e9" }),
            });
            oauthResult.user.username = "cafe\u0301";

            const result = verifyOAuthAttestation(
                oauthResult,
                keyServerPubKey,
            );

            expect(result.valid).toBe(false);
            expect(result.reason).toBe(
                "Invalid OAuth user for attestation verification",
            );
        });

        const metadataMutations: Array<[string, ResultMutation]> = [
            ["session ID", result => {
                result.attestation.metadata.sessionId = "other-session";
            }],
            ["timestamp", result => {
                result.attestation.metadata.timestamp += 1;
            }],
            ["Key Server key", result => {
                result.attestation.metadata.keyServerPubKey = "11".repeat(32);
            }],
            ["node key", result => {
                result.attestation.metadata.nodePubKey = "22".repeat(32);
            }],
            ["server version", result => {
                result.attestation.metadata.version = "2.0.0";
            }],
            ["wallet binding presence", result => {
                delete result.attestation.metadata.walletBinding;
            }],
            ["wallet address", result => {
                result.attestation.metadata.walletBinding!.address = "0xattacker";
            }],
            ["wallet signature", result => {
                result.attestation.metadata.walletBinding!.signature = "0xforged";
            }],
            ["wallet signature type", result => {
                result.attestation.metadata.walletBinding!.signatureType = "solana";
            }],
        ];

        test.each(metadataMutations)(
            "rejects mutated attestation %s",
            (_field, mutate) => {
                const oauthResult = createValidOAuthResult();
                mutate(oauthResult);

                const result = verifyOAuthAttestation(
                    oauthResult,
                    keyServerPubKey,
                );

                expect(result.valid).toBe(false);
            },
        );

        test("rejects a mutated request hash", () => {
            const oauthResult = createValidOAuthResult();
            oauthResult.attestation.requestHash = "56".repeat(32);

            const result = verifyOAuthAttestation(
                oauthResult,
                keyServerPubKey,
            );

            expect(result.valid).toBe(false);
            expect(result.reason).toBe("Attestation response hash mismatch");
        });

        test("rejects a legacy unversioned attestation", () => {
            const oauthResult = createValidOAuthResult();
            delete (oauthResult.attestation as any).attestationVersion;

            const result = verifyOAuthAttestation(
                oauthResult,
                keyServerPubKey,
            );

            expect(result.valid).toBe(false);
            expect(result.reason).toBe("Invalid attestation structure");
        });

        test("rejects an unsuccessful result carrying a valid attestation", () => {
            const oauthResult = createValidOAuthResult();
            oauthResult.success = false;

            const result = verifyOAuthAttestation(
                oauthResult,
                keyServerPubKey,
            );

            expect(result.valid).toBe(false);
            expect(result.reason).toBe("OAuth verification was not successful");
        });
    });

    describe("expected OAuth context", () => {
        test("accepts matching request, session, node, and wallet context", () => {
            const oauthResult = createValidOAuthResult();

            const result = verifyOAuthAttestation(
                oauthResult,
                keyServerPubKey,
                {
                    expectedRequestHash: requestHash,
                    expectedSessionId: sessionId,
                    expectedNodePubKey: nodePubKey,
                    expectedWalletBinding: walletBinding,
                },
            );

            expect(result.valid).toBe(true);
        });

        const contextMismatches: Array<[
            string,
            VerifyAttestationOptions,
            string,
        ]> = [
            [
                "request hash",
                { expectedRequestHash: "78".repeat(32) },
                "Request hash mismatch",
            ],
            [
                "session ID",
                { expectedSessionId: "other-session" },
                "Session ID mismatch",
            ],
            [
                "node key",
                { expectedNodePubKey: "90".repeat(32) },
                "Node public key mismatch",
            ],
            [
                "wallet binding",
                {
                    expectedWalletBinding: {
                        ...walletBinding,
                        address: "0xother",
                    },
                },
                "Wallet binding mismatch",
            ],
            [
                "unexpected wallet binding",
                { expectedWalletBinding: null },
                "Wallet binding mismatch",
            ],
        ];

        test.each(contextMismatches)(
            "rejects a cross-context %s replay",
            (_context, options, reason) => {
                const oauthResult = createValidOAuthResult();

                const result = verifyOAuthAttestation(
                    oauthResult,
                    keyServerPubKey,
                    options,
                );

                expect(result.valid).toBe(false);
                expect(result.reason).toBe(reason);
            },
        );

        test("accepts an explicitly unbound wallet context", () => {
            const metadata = createMetadata();
            delete metadata.walletBinding;
            const oauthResult = createValidOAuthResult({ metadata });

            const result = verifyOAuthAttestation(
                oauthResult,
                keyServerPubKey,
                { expectedWalletBinding: null },
            );

            expect(result.valid).toBe(true);
        });
    });

    describe("verifyOAuthAttestation", () => {
        test("returns invalid when result has no attestation", () => {
            const oauthResult = {
                success: true,
                user: createUser(),
            } as OAuthVerificationResult;

            const result = verifyOAuthAttestation(
                oauthResult,
                keyServerPubKey,
            );

            expect(result.valid).toBe(false);
            expect(result.reason).toBe("No attestation in result");
        });

        test("uses the result user instead of a caller-supplied override", () => {
            const oauthResult = createValidOAuthResult();

            const result = verifyOAuthAttestation(
                oauthResult,
                keyServerPubKey,
                { oauthUser: createUser({ username: "attacker" }) },
            );

            expect(result.valid).toBe(true);
        });
    });
});
