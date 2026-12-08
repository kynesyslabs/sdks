/**
 * `verifyMessage` decodes base58, base64 or bech32 input, which is quadratic
 * in its length, and a validator runs it on wallet-link proofs. Input past
 * VERIFY_INPUT_MAX is refused before it is decoded; real proofs still verify.
 */
import { Keypair } from "@solana/web3.js"
import { KeyPair } from "near-api-js"
import nacl from "tweetnacl"
import bs58 from "bs58"

import { APTOS, BTC, EVM, IBC, MULTIVERSX, NEAR, SOLANA, TON, XRPL } from "@/multichain/core"
import { VERIFY_INPUT_MAX, verifyInputWithinBounds } from "@/multichain/core/chainGuards"

const MESSAGE = "demos-xm:v1:solana:x:0xab:1800000000000"
const huge = (n: number) => "z".repeat(n)

describe("verifyInputWithinBounds", () => {
    it("takes each argument up to its bound and refuses one past it", () => {
        const at = [huge(VERIFY_INPUT_MAX.message), huge(VERIFY_INPUT_MAX.signature), huge(VERIFY_INPUT_MAX.publicKey)]
        expect(verifyInputWithinBounds(at[0], at[1], at[2])).toBe(true)
        for (let i = 0; i < 3; i++) {
            const args = [...at]
            args[i] += "z"
            expect(verifyInputWithinBounds(args[0], args[1], args[2])).toBe(false)
        }
        expect(verifyInputWithinBounds(MESSAGE, new Uint8Array(2000), "k")).toBe(false)
    })
})

describe("verifyMessage on every chain", () => {
    const chains = [
        new SOLANA(""),
        new NEAR(""),
        new BTC(""),
        new EVM(""),
        new IBC(""),
        new TON(""),
        new APTOS(""),
        new MULTIVERSX(""),
        new XRPL(""),
    ]

    it("refuses an over-long key, signature or message at once", async () => {
        for (const chain of chains) {
            for (const args of [
                [MESSAGE, "sig", huge(1_000_000)],
                [MESSAGE, huge(1_000_000), "key"],
                [huge(1_000_000), "sig", "key"],
            ]) {
                const start = Date.now()
                expect(await chain.verifyMessage(args[0], args[1], args[2])).toBe(false)
                expect(Date.now() - start).toBeLessThan(100)
            }
        }
    })

    it("still verifies a real Solana and NEAR proof", async () => {
        const solana = Keypair.generate()
        const signature = Buffer.from(
            nacl.sign.detached(new TextEncoder().encode(MESSAGE), solana.secretKey),
        ).toString("base64")
        expect(await new SOLANA("").verifyMessage(MESSAGE, signature, solana.publicKey.toBase58())).toBe(true)

        const near = KeyPair.fromRandom("ed25519")
        const signed = near.sign(new TextEncoder().encode(MESSAGE))
        expect(
            await new NEAR("").verifyMessage(MESSAGE, bs58.encode(signed.signature), near.getPublicKey().toString()),
        ).toBe(true)
    })
})
