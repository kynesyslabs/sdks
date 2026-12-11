/**
 * The domain the inner transaction of an L2PS transfer is signed under: its
 * own L2PS domain by default past the node's `signatureDomain` fork, the L1
 * transaction preimage before it or with `innerSignatureDomain: "l1"`.
 */
import { describe, expect, it, jest } from "@jest/globals"
import { ed25519 } from "@noble/curves/ed25519"
import * as nobleUtils from "@noble/hashes/utils"
import { createHash } from "crypto"

import { UnifiedCrypto } from "@/encryption/unifiedCrypto"
import { Demos } from "@/websdk"
import { buildSettledL2PSTransfer, l2psSettlementMessage, l2psHexToField } from "@/l2ps"
import L2PS from "@/l2ps/l2ps"
import { L2PS_UID_MAX_LENGTH as SETTLEMENT_UID_MAX_LENGTH } from "@/l2ps/settlement"
import type { L2PSInnerSendPayload, Transaction } from "@/types"
import {
    isTransactionSignaturePreimage,
    l2psTxSignaturePreimage,
    L2PS_TX_SIGNATURE_DOMAIN,
    L2PS_UID_MAX_LENGTH,
    txSignaturePreimage,
} from "@/websdk/utils/txSignaturePreimage"

const MNEMONIC = "test test test test test test test test test test test junk"
const TO = "0x" + "ab".repeat(32)
const UID = "inner_domain_subnet"
const CHAIN_ID = 4242
/** Empty, containing `:`, and one character over the limit. */
const INVALID_UIDS = ["", `${UID}:other`, "u".repeat(129)]
const UID_128 = "u".repeat(128)

/**
 * The output of `buildSettledL2PSTransfer` with `innerSignatureDomain: "l1"`
 * for the pinned inputs below: sha256 of its JSON, recorded from the code
 * before `innerSignatureDomain` existed, when it was the default.
 * Taken at base fd3ed9f89c, which reproduces both values for these inputs.
 */
const PINNED_DEFAULT = {
    settled: "947b156cfb61d2e08ba8d2eb81b2e1ee5fa5b156cc6c39f5d5bb9ea77ff53935",
    unsettled: "219169a5c3eb6ff6fe017a4c0c0af52f17e22a391b594a97ff1ccfbabc6b7e32",
}

async function connectedDemos(signatureDomain = true, wallet: Record<string, unknown> = {}) {
    const demos = new Demos()
    jest.spyOn(demos, "getNetworkInfo").mockResolvedValue({
        forks: {
            osDenomination: { activated: true },
            signatureDomain: { activated: signatureDomain },
        },
        chainId: CHAIN_ID,
    } as never)
    jest.spyOn(demos, "getAddressNonce").mockResolvedValue(6)
    jest.spyOn(demos, "getLastBlockNumber").mockResolvedValue(100)
    jest.spyOn(demos, "getL2PSNonce").mockResolvedValue(2)
    const internals = demos as unknown as { _getNetworkParametersCached: () => Promise<unknown> }
    jest.spyOn(internals, "_getNetworkParametersCached").mockResolvedValue({ networkFee: 1, rpcFee: 1 })
    await demos.connectWallet(MNEMONIC, { algorithm: "ed25519", ...wallet })
    return demos
}

const hexBytes = (hex: string) => Uint8Array.from(Buffer.from(hex.replace(/^0x/, ""), "hex"))

/** Whether `tx.signature` is `content.from`'s ed25519 signature over `message`. */
const signedOver = (tx: Transaction, message: Uint8Array) =>
    ed25519.verify(hexBytes(tx.signature.data), message, hexBytes(tx.content.from as string))

/** The L1 preimages of `tx`: domain-bound for `chainId`, and legacy. */
const l1Preimages = (tx: Transaction, chainId = CHAIN_ID) => [
    txSignaturePreimage(tx.hash, chainId, true),
    txSignaturePreimage(tx.hash, 0, false),
]

const build = (demos: Demos, extra: Record<string, unknown> = {}) =>
    buildSettledL2PSTransfer(demos, { to: TO, amount: 1n, l2psUid: UID, ...extra })

/** An unsigned native send from the connected wallet. */
async function nativeTx(demos: Demos) {
    const tx = await demos.tx.prepare()
    tx.content.type = "native"
    tx.content.to = TO
    return tx
}

/** A transfer built with a fixed timestamp and salt, so its bytes repeat. */
async function pinnedTransfer(settle: boolean, extra: Record<string, unknown> = {}) {
    const demos = await connectedDemos()
    const now = jest.spyOn(Date, "now").mockReturnValue(1_700_000_000_000)
    const salt = jest
        .spyOn(nobleUtils, "randomBytes")
        .mockImplementation((n?: number) => new Uint8Array(n ?? 32).fill(0x5a))
    try {
        return await build(demos, { amount: 5_000_000_000n, settle, ...extra })
    } finally {
        now.mockRestore()
        salt.mockRestore()
    }
}

const sha256 = (tx: Transaction) => createHash("sha256").update(JSON.stringify(tx)).digest("hex")

async function subnet(uid = UID) {
    const l2ps = await L2PS.create()
    l2ps.setConfig({ uid, config: { created_at_block: 0, known_rpcs: [] } })
    return l2ps
}

describe("l2psTxSignaturePreimage", () => {
    const HASH = "ab".repeat(32)

    it("is demos-l2ps:v1:<chainId>:<l2psUid>:<hash>, apart from every L1 preimage", () => {
        const bytes = l2psTxSignaturePreimage(HASH, CHAIN_ID, UID)
        expect(new TextDecoder().decode(bytes)).toBe(`demos-l2ps:v1:${CHAIN_ID}:${UID}:${HASH}`)
        expect(L2PS_TX_SIGNATURE_DOMAIN).toBe("demos-l2ps:v1:")
        for (const l1 of [txSignaturePreimage(HASH, CHAIN_ID, true), txSignaturePreimage(HASH, 0, false)]) {
            expect(bytes).not.toEqual(l1)
        }
        expect(l2psTxSignaturePreimage(HASH, CHAIN_ID, "other")).not.toEqual(bytes)
        expect(l2psTxSignaturePreimage(HASH, CHAIN_ID + 1, UID)).not.toEqual(bytes)
    })

    it("refuses an invalid subnet uid and takes one of 128 characters", () => {
        for (const uid of INVALID_UIDS) {
            expect(() => l2psTxSignaturePreimage(HASH, CHAIN_ID, uid)).toThrow("invalid L2PS uid")
        }
        expect(L2PS_UID_MAX_LENGTH).toBe(128)
        expect(SETTLEMENT_UID_MAX_LENGTH).toBe(L2PS_UID_MAX_LENGTH)
        const bytes = l2psTxSignaturePreimage(HASH, CHAIN_ID, UID_128)
        expect(new TextDecoder().decode(bytes)).toBe(`demos-l2ps:v1:${CHAIN_ID}:${UID_128}:${HASH}`)
    })

    it("is a transaction preimage that signMessage signs only with raw: true", async () => {
        const bytes = l2psTxSignaturePreimage(HASH, CHAIN_ID, UID)
        expect(isTransactionSignaturePreimage(bytes)).toBe(true)
        expect(isTransactionSignaturePreimage(new TextEncoder().encode(`demos-l2ps:v1:${CHAIN_ID}:${UID}:x`))).toBe(
            false,
        )

        const demos = await connectedDemos()
        const text = new TextDecoder().decode(bytes)
        await expect(demos.signMessage(text)).rejects.toThrow(/transaction's signing preimage/)
        expect((await demos.signMessage(text, { raw: true })).data).toMatch(/^0x[0-9a-f]{128}$/)
        // The personal prefix keeps the signed bytes apart from it.
        expect((await demos.signMessage(text, { personal: true })).data).toMatch(/^0x[0-9a-f]{128}$/)
    })
})

describe("inner transaction signature, by default", () => {
    for (const settle of [true, false]) {
        it(`is the L2PS form past signatureDomain, valid as no L1 transaction (settle: ${settle})`, async () => {
            const tx = await build(await connectedDemos(), { settle })
            expect(signedOver(tx, l2psTxSignaturePreimage(tx.hash, CHAIN_ID, UID))).toBe(true)
            for (const l1 of l1Preimages(tx)) {
                expect(signedOver(tx, l1)).toBe(false)
            }
        })
    }

    it("is the L1 form on a node before signatureDomain", async () => {
        const tx = await build(await connectedDemos(false), { settle: false })
        expect(signedOver(tx, txSignaturePreimage(tx.hash, 0, false))).toBe(true)
        expect(signedOver(tx, l2psTxSignaturePreimage(tx.hash, CHAIN_ID, UID))).toBe(false)
    })
})

describe('innerSignatureDomain: "l1"', () => {
    for (const settle of [true, false]) {
        it(`is the L1 transaction signature (settle: ${settle})`, async () => {
            const tx = await build(await connectedDemos(), { settle, innerSignatureDomain: "l1" })
            expect(signedOver(tx, txSignaturePreimage(tx.hash, CHAIN_ID, true))).toBe(true)
            expect(signedOver(tx, l2psTxSignaturePreimage(tx.hash, CHAIN_ID, UID))).toBe(false)
        })

        it(`is byte-identical to the pinned output of the old default (settle: ${settle})`, async () => {
            const pinned = PINNED_DEFAULT[settle ? "settled" : "unsettled"]
            expect(sha256(await pinnedTransfer(settle, { innerSignatureDomain: "l1" }))).toBe(pinned)
        })
    }
})

describe('innerSignatureDomain: "l2ps"', () => {
    for (const settle of [true, false]) {
        it(`signs under the L2PS preimage and under no L1 one (settle: ${settle})`, async () => {
            const tx = await build(await connectedDemos(), { settle, innerSignatureDomain: "l2ps" })
            expect(signedOver(tx, l2psTxSignaturePreimage(tx.hash, CHAIN_ID, UID))).toBe(true)
            for (const l1 of l1Preimages(tx)) {
                expect(signedOver(tx, l1)).toBe(false)
            }
        })

        it(`changes only the inner signature, and is the default (settle: ${settle})`, async () => {
            const l1 = await pinnedTransfer(settle, { innerSignatureDomain: "l1" })
            const l2ps = await pinnedTransfer(settle, { innerSignatureDomain: "l2ps" })
            expect(l2ps.hash).toBe(l1.hash)
            expect(l2ps.content).toEqual(l1.content)
            expect(l2ps.signature.data).not.toBe(l1.signature.data)
            expect(await pinnedTransfer(settle)).toEqual(l2ps)
        })
    }

    it("binds the given chain id in both the settlement message and the inner signature", async () => {
        const tx = await build(await connectedDemos(), { chainId: 77, innerSignatureDomain: "l2ps" })
        const settlement = (tx.content.data as [string, L2PSInnerSendPayload])[1].settlement!
        const message = l2psSettlementMessage(77, UID, l2psHexToField(settlement.commitment))
        expect(ed25519.verify(hexBytes(settlement.signature), message, hexBytes(tx.content.from as string))).toBe(
            true,
        )
        expect(signedOver(tx, l2psTxSignaturePreimage(tx.hash, 77, UID))).toBe(true)
        expect(signedOver(tx, l2psTxSignaturePreimage(tx.hash, CHAIN_ID, UID))).toBe(false)
    })

    it("signs both signatures of a dual-signing PQC wallet under the L2PS preimage", async () => {
        const demos = await connectedDemos(true, { algorithm: "ml-dsa", dual_sign: true })
        const tx = await build(demos, { settle: false, innerSignatureDomain: "l2ps" })
        const crypto = UnifiedCrypto.getInstance()
        const verify = (algorithm: "ml-dsa" | "ed25519", signature: string, publicKey: string, message: Uint8Array) =>
            crypto.verify({ algorithm, signature: hexBytes(signature), publicKey: hexBytes(publicKey), message })

        const l2psBytes = l2psTxSignaturePreimage(tx.hash, CHAIN_ID, UID)
        expect(tx.signature.type).toBe("ml-dsa")
        expect(await verify("ml-dsa", tx.signature.data, tx.content.from as string, l2psBytes)).toBe(true)
        expect(await verify("ed25519", tx.ed25519_signature, tx.content.from_ed25519_address, l2psBytes)).toBe(true)
        for (const l1 of l1Preimages(tx)) {
            expect(await verify("ml-dsa", tx.signature.data, tx.content.from as string, l1)).toBe(false)
            expect(await verify("ed25519", tx.ed25519_signature, tx.content.from_ed25519_address, l1)).toBe(false)
        }
        const l2ps = await subnet()
        expect((await l2ps.decryptTx(await l2ps.encryptTx(tx), { chainId: CHAIN_ID })).hash).toBe(tx.hash)
    })

    it("is refused before any nonce is read when the node is not past signatureDomain", async () => {
        for (const settle of [true, false]) {
            const demos = await connectedDemos(false)
            await expect(build(demos, { settle, innerSignatureDomain: "l2ps" })).rejects.toThrow(
                /signatureDomain fork/,
            )
            expect(demos.getL2PSNonce).not.toHaveBeenCalled()
            expect(demos.getAddressNonce).not.toHaveBeenCalled()
        }
    })

    it("refuses a chain id other than the pinned one before any nonce is read", async () => {
        for (const settle of [true, false]) {
            const demos = await connectedDemos()
            ;(demos as unknown as { _expectedChainId?: number })._expectedChainId = CHAIN_ID + 1
            await expect(build(demos, { settle })).rejects.toThrow(/expectedChainId/)
            await expect(build(demos, { settle, chainId: CHAIN_ID })).rejects.toThrow(/expectedChainId/)
            expect(demos.getL2PSNonce).not.toHaveBeenCalled()
            expect(demos.getAddressNonce).not.toHaveBeenCalled()
        }
    })

    it("refuses an unknown domain name", async () => {
        const demos = await connectedDemos()
        for (const name of ["L2PS", "", "l1 "]) {
            await expect(build(demos, { innerSignatureDomain: name })).rejects.toThrow(/innerSignatureDomain/)
        }
        expect(demos.getL2PSNonce).not.toHaveBeenCalled()
    })
})

describe("Demos.sign with options.l2ps", () => {
    it("refuses a target without a valid chain id", async () => {
        const demos = await connectedDemos()
        for (const chainId of [-1, 1.5]) {
            await expect(demos.sign(await nativeTx(demos), { l2ps: { uid: UID, chainId } })).rejects.toThrow(
                /options\.l2ps/,
            )
        }
    })

    it("refuses an invalid subnet uid before anything is signed or changed", async () => {
        const demos = await connectedDemos()
        const signer = jest.spyOn(demos.crypto, "sign")
        for (const l2ps of [...INVALID_UIDS.map(uid => ({ uid, chainId: CHAIN_ID })), null]) {
            const tx = await nativeTx(demos)
            const before = structuredClone(tx)
            await expect(demos.sign(tx, { nonce: 9, l2ps: l2ps as never })).rejects.toThrow("invalid L2PS uid")
            expect(tx).toEqual(before)
        }
        expect(signer).not.toHaveBeenCalled()
    })

    it("refuses to sign for a subnet other than the one the transaction names", async () => {
        const demos = await connectedDemos()
        const signer = jest.spyOn(demos.crypto, "sign")
        const tx = await nativeTx(demos)
        tx.content.data = ["native", { nativeOperation: "send", args: [TO, "1"], l2ps_uid: "subnet_B" }] as never
        const before = structuredClone(tx)
        await expect(demos.sign(tx, { l2ps: { uid: "subnet_A", chainId: CHAIN_ID } })).rejects.toThrow(
            "names subnet subnet_B",
        )
        expect(tx).toEqual(before)
        expect(signer).not.toHaveBeenCalled()

        tx.content.data = ["native", { nativeOperation: "send", args: [TO, "1"], l2ps_uid: "subnet_A" }] as never
        await expect(demos.sign(tx, { l2ps: { uid: "subnet_A", chainId: CHAIN_ID } })).resolves.toBeDefined()
    })

    it("refuses an L2PS target or a node on another chain than the one pinned at connect", async () => {
        const demos = await connectedDemos()
        const internals = demos as unknown as { _expectedChainId?: number }
        const signer = jest.spyOn(demos.crypto, "sign")

        internals._expectedChainId = CHAIN_ID
        const tx = await nativeTx(demos)
        const before = structuredClone(tx)
        await expect(demos.sign(tx, { l2ps: { uid: UID, chainId: CHAIN_ID + 1 } })).rejects.toThrow(
            /expectedChainId/,
        )
        expect(tx).toEqual(before)

        // The node reports CHAIN_ID; a pin on another id refuses even a matching target.
        internals._expectedChainId = CHAIN_ID + 1
        await expect(
            demos.sign(await nativeTx(demos), { l2ps: { uid: UID, chainId: CHAIN_ID + 1 } }),
        ).rejects.toThrow(/expectedChainId/)
        expect(signer).not.toHaveBeenCalled()

        internals._expectedChainId = CHAIN_ID
        const signed = await demos.sign(await nativeTx(demos), { l2ps: { uid: UID, chainId: CHAIN_ID } })
        expect(signedOver(signed, l2psTxSignaturePreimage(signed.hash, CHAIN_ID, UID))).toBe(true)
    })

    it("signs for a subnet uid of 128 characters", async () => {
        const demos = await connectedDemos()
        const tx = await demos.sign(await nativeTx(demos), { l2ps: { uid: UID_128, chainId: CHAIN_ID } })
        expect(signedOver(tx, l2psTxSignaturePreimage(tx.hash, CHAIN_ID, UID_128))).toBe(true)
    })
})

describe("L2PS.decryptTx", () => {
    it("opens an inner transaction signed under either domain when given the chain id", async () => {
        const l2ps = await subnet()
        for (const innerSignatureDomain of ["l1", "l2ps"]) {
            for (const settle of [true, false]) {
                const inner = await build(await connectedDemos(), { settle, innerSignatureDomain })
                const opened = await l2ps.decryptTx(await l2ps.encryptTx(inner), { chainId: CHAIN_ID })
                expect(opened.hash).toBe(inner.hash)
                expect(opened.signature).toEqual(inner.signature)
            }
        }
    })

    it("refuses an L2PS-domain inner transaction without the chain id or for another chain", async () => {
        const l2ps = await subnet()
        const envelope = await l2ps.encryptTx(await build(await connectedDemos(), { innerSignatureDomain: "l2ps" }))
        for (const options of [undefined, { chainId: CHAIN_ID + 1 }]) {
            await expect(l2ps.decryptTx(envelope, options)).rejects.toThrow(
                "Decryption failed: Decrypted transaction signature does not verify",
            )
        }
    })

    it("with requireL2psDomain opens only the L2PS form for this subnet", async () => {
        const l2ps = await subnet()
        const options = { chainId: CHAIN_ID, requireL2psDomain: true }
        for (const settle of [true, false]) {
            const l2psForm = await build(await connectedDemos(), { settle })
            expect((await l2ps.decryptTx(await l2ps.encryptTx(l2psForm), options)).hash).toBe(l2psForm.hash)
            const l1Form = await build(await connectedDemos(), { settle, innerSignatureDomain: "l1" })
            await expect(l2ps.decryptTx(await l2ps.encryptTx(l1Form), options)).rejects.toThrow(
                "Decryption failed: Decrypted transaction signature does not verify",
            )
        }
        const envelope = await l2ps.encryptTx(await build(await connectedDemos()))
        await expect(l2ps.decryptTx(envelope, { requireL2psDomain: true })).rejects.toThrow(
            "requireL2psDomain needs options.chainId",
        )
    })

    it("refuses an L2PS-domain inner transaction signed for another subnet", async () => {
        const other = await subnet("other_subnet")
        const inner = await build(await connectedDemos(), { innerSignatureDomain: "l2ps" })
        await expect(other.decryptTx(await other.encryptTx(inner), { chainId: CHAIN_ID })).rejects.toThrow(
            "Decryption failed: Decrypted transaction signature does not verify",
        )
    })

    describe("for a configured subnet uid that the L2PS form does not take", () => {
        const OLD_UID = "old:subnet"
        const DOES_NOT_VERIFY = "Decryption failed: Decrypted transaction signature does not verify"

        /** A native send signed under the L1 domain, or in the legacy form when `signatureDomain` is off. */
        async function signedNative(signatureDomain: boolean) {
            const demos = await connectedDemos(signatureDomain)
            return demos.sign(await nativeTx(demos))
        }

        it.each([
            ["containing ':'", OLD_UID],
            ["of 129 characters", "u".repeat(129)],
        ])("opens an L1-domain inner transaction with a chain id, and a legacy one without, for a uid %s", async (_label, uid) => {
            const l2ps = await subnet(uid)
            const l1Domain = await signedNative(true)
            const legacy = await signedNative(false)
            expect(signedOver(l1Domain, txSignaturePreimage(l1Domain.hash, CHAIN_ID, true))).toBe(true)
            expect(signedOver(legacy, txSignaturePreimage(legacy.hash, 0, false))).toBe(true)
            const open = async (tx: Transaction, options?: { chainId: number }) =>
                (await l2ps.decryptTx(await l2ps.encryptTx(tx), options)).hash

            expect(await open(l1Domain, { chainId: CHAIN_ID })).toBe(l1Domain.hash)
            expect(await open(legacy)).toBe(legacy.hash)
            // With a chain id only the domain forms are accepted, and without
            // one only the legacy form, for any subnet uid.
            await expect(open(legacy, { chainId: CHAIN_ID })).rejects.toThrow(DOES_NOT_VERIFY)
            await expect(open(l1Domain)).rejects.toThrow(DOES_NOT_VERIFY)
        })

        it("still refuses to build or sign the L2PS form for that uid, and does not accept one", async () => {
            const demos = await connectedDemos()
            expect(() => l2psTxSignaturePreimage("ab".repeat(32), CHAIN_ID, OLD_UID)).toThrow("invalid L2PS uid")
            await expect(
                demos.sign(await nativeTx(demos), { l2ps: { uid: OLD_UID, chainId: CHAIN_ID } }),
            ).rejects.toThrow("invalid L2PS uid")
            for (const settle of [true, false]) {
                await expect(
                    build(demos, { l2psUid: OLD_UID, settle, innerSignatureDomain: "l2ps" }),
                ).rejects.toThrow("invalid L2PS uid")
            }

            // decryptTx takes the L2PS form only for a uid assertL2psUid accepts.
            const tx = await demos.sign(await nativeTx(demos))
            const l2psForm = new TextEncoder().encode(`${L2PS_TX_SIGNATURE_DOMAIN}${CHAIN_ID}:${OLD_UID}:${tx.hash}`)
            const raw = await demos.signMessage(new TextDecoder().decode(l2psForm), { raw: true })
            tx.signature = { ...tx.signature, data: raw.data }
            expect(signedOver(tx, l2psForm)).toBe(true)
            const l2ps = await subnet(OLD_UID)
            await expect(l2ps.decryptTx(await l2ps.encryptTx(tx), { chainId: CHAIN_ID })).rejects.toThrow(
                DOES_NOT_VERIFY,
            )
        })
    })
})
