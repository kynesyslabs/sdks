/**
 * Poseidon(provider, context) holds no secret: anyone can test candidate
 * accounts against it. The helper that built it refuses, and the exported
 * nullifier helper hashes the secret.
 */
import { describe, expect, it } from "@jest/globals"

import {
    generateAttestationNullifier,
    generateNullifier,
} from "../encryption/zK/identity/CommitmentService"

describe("nullifier helpers", () => {
    it("refuse to build a nullifier without the secret", () => {
        expect(() => generateNullifier("github:12345", "dao_vote_1")).toThrow(
            "generateAttestationNullifier",
        )
    })

    it("build a different nullifier per secret for the same account and context", () => {
        const a = generateAttestationNullifier("github:12345", "secret-a", "dao_vote_1")
        const b = generateAttestationNullifier("github:12345", "secret-b", "dao_vote_1")
        expect(a).not.toBe(b)
    })
})
