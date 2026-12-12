/**
 * Offline edge cases for L2PS canonical envelopes, settlement and binding
 * checks, encryption round-trips, and D402 payload and header bounds.
 *
 * Every key is generated in this process and thrown away. Nothing here
 * opens a socket: the D402 node is a fetch stub that refuses any other URL.
 */
import * as crypto from "crypto"
import * as util from "util"
import { generateMnemonic } from "@scure/bip39"
import { wordlist } from "@scure/bip39/wordlists/english.js"
import forge from "node-forge"

import { D402Client } from "@/d402/client/D402Client"
import { d402Memo } from "@/d402/memo"
import {
    D402Server,
    _normalizeD402AmountToOsBigint,
    memoNamesResource,
} from "@/d402/server/D402Server"
import { d402Required } from "@/d402/server/middleware"
import type {
    D402PaymentRequirement,
    D402VerificationResult,
} from "@/d402/server/types"
import { Cryptography, Hashing } from "@/encryption"
import {
    hideSecretFields,
    INSPECT_CUSTOM,
    redactedInspect,
} from "@/encryption/secretFields"
import {
    hexToUint8Array,
    uint8ArrayToHex,
} from "@/encryption/unifiedCrypto"
import { demosClaimRefForAddress, type ClaimReference } from "@/identity/cci"
import {
    AGREEMENT_DOMAIN_PREFIX,
    agreementHashHex,
    agreementSigningBytes,
    buildUnsignedAgreement,
} from "@/l2ps/agreement"
import {
    BINDING_DOMAIN_PREFIX,
    bindingProgramName,
    bindingSigningBytes,
    createMembershipBinding,
    verifyMembershipBinding,
    type L2PSMembershipBinding,
} from "@/l2ps/binding"
import {
    CHANNEL_MESSAGE_DOMAIN_PREFIX,
    channelMessageSigningBytes,
    envelopeHashHex,
    signChannelMessage,
    stripChannelMessageSignature,
    TRANSCRIPT_DOMAIN_PREFIX,
    transcriptSigningBytes,
    verifyChannelMessage,
    type ChannelMessage,
    type UnsignedChannelMessage,
} from "@/l2ps/channel"
import {
    canonicalRfqMembers,
    isRfqMember,
    matchesAcceptedRfq,
    sameRfqMembers,
} from "@/l2ps/channel/acceptedRfq"
import L2PS, { sha256Utf8, type L2PSEncryptedBytes } from "@/l2ps/l2ps"
import {
    l2psAccountLimbs,
    l2psFieldToHex,
    l2psHexToField,
    l2psSettlementCommitment,
    l2psSettlementMessage,
    L2PS_SETTLEMENT_SIGNATURE_DOMAIN,
} from "@/l2ps"
import { Demos } from "@/websdk"

const CHANNEL = "ch-edge"
const ACCOUNT = "0x" + "11".repeat(32)
const ZERO_FIELD = "0x" + "0".repeat(64)
const RPC = "http://d402.invalid"
const HASH = "ab".repeat(32)
const PAYER = "0x" + "cd".repeat(32)
const PAYEE = "0x" + "ef".repeat(32)

const opening = {
    from: ACCOUNT,
    to: ACCOUNT,
    amount: 0n,
    fee: 0n,
    nonce: 0n,
    salt: 0n,
}

async function wallet(): Promise<{ demos: Demos; claim: ClaimReference }> {
    const demos = new Demos()
    await demos.connectWallet(generateMnemonic(wordlist))
    return {
        demos,
        claim: demosClaimRefForAddress(await demos.getEd25519Address()),
    }
}

function shout(claim: ClaimReference): ClaimReference {
    const colon = claim.indexOf(":")
    return `${claim.slice(0, colon)}:${claim.slice(colon + 1).toUpperCase()}` as ClaimReference
}

function unsignedOffer(
    sender: ClaimReference,
    over: Partial<UnsignedChannelMessage> = {},
): UnsignedChannelMessage {
    return {
        channelId: CHANNEL,
        sequence: 1,
        sender,
        sentAt: 1_700_000_000_000,
        type: "offer",
        body: { terms: { sku: "gpu", price: 3 } },
        ...over,
    }
}

describe("canonical envelopes", () => {
    it("hashes an envelope the same way whichever order the keys were inserted", async () => {
        const { claim } = await wallet()
        const forward = unsignedOffer(claim)
        const reversed: UnsignedChannelMessage = {
            body: { terms: { price: 3, sku: "gpu" } },
            type: "offer",
            sentAt: forward.sentAt,
            sender: claim,
            sequence: 1,
            channelId: CHANNEL,
        }

        expect(envelopeHashHex(forward)).toBe(envelopeHashHex(reversed))
        expect(envelopeHashHex(forward)).toMatch(/^[0-9a-f]{64}$/)
    })

    it("keeps a unicode body stable and distinct from its ASCII lookalike", async () => {
        const { claim } = await wallet()
        const dash = envelopeHashHex(unsignedOffer(claim, { body: { note: "a — b" } }))
        const hyphen = envelopeHashHex(unsignedOffer(claim, { body: { note: "a - b" } }))

        expect(dash).toBe(envelopeHashHex(unsignedOffer(claim, { body: { note: "a — b" } })))
        expect(dash).not.toBe(hyphen)
    })

    it("treats a reply ref as part of the signed bytes and refuses an explicit undefined", async () => {
        const { claim } = await wallet()
        const plain = unsignedOffer(claim)
        const replied = unsignedOffer(claim, { refs: { repliesTo: 1 } })

        expect(envelopeHashHex(replied)).not.toBe(envelopeHashHex(plain))
        expect(() =>
            envelopeHashHex({ ...plain, refs: undefined } as UnsignedChannelMessage),
        ).toThrow(/undefined/)
        expect(() =>
            envelopeHashHex({ ...plain, body: { n: 1n } } as UnsignedChannelMessage),
        ).toThrow(/bigint/)
    })

    it("drops the signature before hashing, so the signature cannot change the digest", async () => {
        const { demos, claim } = await wallet()
        const unsigned = unsignedOffer(claim)
        const signed = await signChannelMessage(unsigned, demos)

        expect(envelopeHashHex(stripChannelMessageSignature(signed))).toBe(
            envelopeHashHex(unsigned),
        )
        const withSignature = signed as unknown as UnsignedChannelMessage
        expect(envelopeHashHex(withSignature)).not.toBe(envelopeHashHex(unsigned))
    })

    it("separates channel, transcript, binding and agreement domains", async () => {
        const { claim } = await wallet()
        const unsigned = unsignedOffer(claim)
        const channelBytes = new TextDecoder().decode(channelMessageSigningBytes(unsigned))
        const transcriptBytes = new TextDecoder().decode(
            transcriptSigningBytes({
                transcriptVersion: "1",
                channelId: CHANNEL,
                members: [claim],
                messages: [],
                generatedAt: unsigned.sentAt,
            }),
        )
        const bindingBytes = new TextDecoder().decode(
            bindingSigningBytes({
                bindingVersion: "1",
                channelId: CHANNEL,
                subnetMemberId: "member-edge",
                cciPrimaryClaim: claim,
                boundAt: unsigned.sentAt,
            }),
        )
        const agreementBytes = new TextDecoder().decode(
            agreementSigningBytes(
                buildUnsignedAgreement({
                    channelId: CHANNEL,
                    parties: [claim],
                    body: { price: 3 },
                    agreedAt: unsigned.sentAt,
                }),
            ),
        )

        expect(channelBytes.startsWith(CHANNEL_MESSAGE_DOMAIN_PREFIX)).toBe(true)
        expect(transcriptBytes.startsWith(TRANSCRIPT_DOMAIN_PREFIX)).toBe(true)
        expect(bindingBytes.startsWith(BINDING_DOMAIN_PREFIX)).toBe(true)
        expect(agreementBytes.startsWith(AGREEMENT_DOMAIN_PREFIX)).toBe(true)
        expect(new Set([channelBytes, transcriptBytes, bindingBytes, agreementBytes]).size).toBe(4)
    })

    it("canonicalises agreement terms by key order and refuses a nested unsafe integer or a cycle", async () => {
        const { claim } = await wallet()
        const agreedAt = 1_700_000_000_000
        const left = agreementHashHex(
            buildUnsignedAgreement({
                channelId: CHANNEL,
                parties: [claim],
                body: { sku: "gpu", price: 3 },
                agreedAt,
            }),
        )
        const right = agreementHashHex(
            buildUnsignedAgreement({
                channelId: CHANNEL,
                parties: [claim],
                body: { price: 3, sku: "gpu" },
                agreedAt,
            }),
        )
        expect(left).toBe(right)

        expect(() =>
            agreementHashHex(
                buildUnsignedAgreement({
                    channelId: CHANNEL,
                    parties: [claim],
                    body: { rows: [2 ** 53] },
                    agreedAt,
                }),
            ),
        ).toThrow(/safe integer/)

        expect(() =>
            agreementHashHex(
                buildUnsignedAgreement({
                    channelId: CHANNEL,
                    parties: [claim],
                    body: { rows: [NaN] },
                    agreedAt,
                }),
            ),
        ).toThrow(/collide with a real null/)

        const cycle: { self?: unknown } = {}
        cycle.self = cycle
        expect(() =>
            agreementHashHex(
                buildUnsignedAgreement({
                    channelId: CHANNEL,
                    parties: [claim],
                    body: cycle,
                    agreedAt,
                }),
            ),
        ).toThrow(/Circular reference/)
    })

    it("canonicalises RFQ membership independent of order and spelling", async () => {
        const alice = await wallet()
        const bob = await wallet()
        const shouted = shout(alice.claim)

        expect(canonicalRfqMembers([bob.claim, shouted])).toEqual(
            canonicalRfqMembers([alice.claim, bob.claim]),
        )
        expect(isRfqMember([bob.claim], shouted)).toBe(false)
        expect(isRfqMember([alice.claim], shouted)).toBe(true)
        expect(sameRfqMembers([shouted, bob.claim], [bob.claim, alice.claim])).toBe(true)
        expect(sameRfqMembers([], [alice.claim])).toBe(false)
        expect(() => canonicalRfqMembers([alice.claim, shouted])).toThrow(/duplicate/)
        expect(() => canonicalRfqMembers([])).toThrow(/members required/)
    })

    it("accepts an exchange only when the signed terms, senders and hashes all match", async () => {
        const alice = await wallet()
        const bob = await wallet()
        const proposal = await signChannelMessage(unsignedOffer(alice.claim), alice.demos)
        const accept = await signChannelMessage(
            unsignedOffer(bob.claim, {
                sequence: 2,
                type: "accept",
                body: { acceptedSequence: 1 },
                refs: { repliesTo: 1 },
            }),
            bob.demos,
        )
        const members = [bob.claim, alice.claim]
        const outcome = {
            channelId: CHANNEL,
            acceptedSequence: 1,
            acceptedProposalHash: envelopeHashHex(stripChannelMessageSignature(proposal)),
            acceptMessageHash: envelopeHashHex(stripChannelMessageSignature(accept)),
            agreedTerms: { price: 3, sku: "gpu" },
        }

        expect(matchesAcceptedRfq(outcome, CHANNEL, members, [accept, proposal])).toBe(true)
        expect(
            matchesAcceptedRfq(
                { ...outcome, agreedTerms: { price: 3 } },
                CHANNEL,
                members,
                [proposal, accept],
            ),
        ).toBe(false)
        expect(
            matchesAcceptedRfq(outcome, "other-channel", members, [proposal, accept]),
        ).toBe(false)
        expect(
            matchesAcceptedRfq(
                { ...outcome, acceptedSequence: 0 },
                CHANNEL,
                members,
                [proposal, accept],
            ),
        ).toBe(false)

        const tampered: ChannelMessage = {
            ...proposal,
            body: { terms: { sku: "gpu", price: 9 } },
        }
        expect(
            matchesAcceptedRfq(
                {
                    ...outcome,
                    acceptedProposalHash: envelopeHashHex(stripChannelMessageSignature(tampered)),
                    agreedTerms: { sku: "gpu", price: 9 },
                },
                CHANNEL,
                members,
                [tampered, accept],
            ),
        ).toBe(false)

        const selfAccept = await signChannelMessage(
            unsignedOffer(alice.claim, {
                sequence: 2,
                type: "accept",
                body: { acceptedSequence: 1 },
                refs: { repliesTo: 1 },
            }),
            alice.demos,
        )
        expect(
            matchesAcceptedRfq(
                {
                    ...outcome,
                    acceptMessageHash: envelopeHashHex(stripChannelMessageSignature(selfAccept)),
                },
                CHANNEL,
                members,
                [proposal, selfAccept],
            ),
        ).toBe(false)
    })
})

describe("settlement and binding validation", () => {
    it("accepts the inclusive zero and maximum openings and refuses one past each limit", () => {
        expect(l2psSettlementCommitment(opening)).toBe(l2psSettlementCommitment({ ...opening }))
        expect(() =>
            l2psSettlementCommitment({
                ...opening,
                amount: (1n << 128n) - 1n,
                fee: (1n << 128n) - 1n,
                nonce: (1n << 64n) - 1n,
                salt: (1n << 248n) - 1n,
            }),
        ).not.toThrow()

        expect(() => l2psSettlementCommitment({ ...opening, amount: 1n << 128n })).toThrow(/amount/)
        expect(() => l2psSettlementCommitment({ ...opening, fee: 1n << 128n })).toThrow(/fee/)
        expect(() => l2psSettlementCommitment({ ...opening, nonce: 1n << 64n })).toThrow(/nonce/)
        expect(() => l2psSettlementCommitment({ ...opening, salt: 1n << 248n })).toThrow(/salt/)
        expect(l2psSettlementCommitment({ ...opening, salt: 1n })).not.toBe(
            l2psSettlementCommitment(opening),
        )
    })

    it("pads field elements to 32 bytes and refuses any other spelling", () => {
        expect(l2psFieldToHex(0n)).toBe(ZERO_FIELD)
        expect(l2psFieldToHex(0x1n)).toBe("0x" + "0".repeat(63) + "1")
        expect(l2psHexToField(l2psFieldToHex((1n << 256n) - 1n))).toBe((1n << 256n) - 1n)

        for (const bad of [
            "0x" + "F".repeat(64),
            "0X" + "ab".repeat(32),
            "ab".repeat(32),
            "0x" + "ab".repeat(31),
            "0x" + "ab".repeat(33),
            "0x",
            "",
        ]) {
            expect(() => l2psHexToField(bad)).toThrow(/32-byte hex field/)
        }
    })

    it("splits only a lowercase 32-byte account and spells the settlement message in full", () => {
        expect(l2psAccountLimbs("0x" + "00".repeat(31) + "0a")).toEqual([0n, 10n])
        expect(() => l2psAccountLimbs("0X" + "ab".repeat(32))).toThrow(/canonical account/)
        expect(() => l2psAccountLimbs("0x" + "ab".repeat(31))).toThrow(/canonical account/)
        expect(() => l2psAccountLimbs("0x" + "AB".repeat(32))).toThrow(/canonical account/)

        const uid = "u".repeat(128)
        expect(new TextDecoder().decode(l2psSettlementMessage(0, uid, 0n))).toBe(
            `${L2PS_SETTLEMENT_SIGNATURE_DOMAIN}0:${uid}:${ZERO_FIELD}`,
        )
        expect(new TextDecoder().decode(l2psSettlementMessage(-0, "uid", 0n))).toBe(
            `${L2PS_SETTLEMENT_SIGNATURE_DOMAIN}0:uid:${ZERO_FIELD}`,
        )
        expect(() => l2psSettlementMessage(Number.MAX_SAFE_INTEGER, "uid", 1n)).not.toThrow()
        for (const bad of [1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
            expect(() => l2psSettlementMessage(bad, "uid", 1n)).toThrow(/invalid chain id/)
        }
    })

    it("percent-encodes binding names so separators and encoded characters cannot collide", () => {
        expect(bindingProgramName("a/b", "c")).toBe("l2ps-binding:a%2Fb:c")
        expect(bindingProgramName("a", "b/c")).toBe("l2ps-binding:a:b%2Fc")
        expect(bindingProgramName("a%2Fb", "c")).toBe("l2ps-binding:a%252Fb:c")
        expect(bindingProgramName("a b", "c")).not.toBe(bindingProgramName("a", "b c"))
        expect(bindingProgramName("100%", "x")).toBe("l2ps-binding:100%25:x")
        expect(bindingProgramName("snowman\u2603", "x")).toBe(
            "l2ps-binding:" + encodeURIComponent("snowman\u2603") + ":x",
        )
    })

    it("rejects a lifted channel signature, a flipped nibble, and a binding that is no longer version 1", async () => {
        const { demos, claim } = await wallet()
        const binding = await createMembershipBinding({
            channelId: CHANNEL,
            subnetMemberId: "member-edge",
            claim,
            demos,
            boundAt: 1_700_000_000_000,
        })
        const signed = await signChannelMessage(unsignedOffer(claim), demos)
        expect(verifyMembershipBinding(binding)).toBe(true)
        expect(verifyChannelMessage(signed)).toBe(true)

        expect(
            verifyMembershipBinding({ ...binding, signature: signed.signature.signature }),
        ).toBe(false)
        expect(
            verifyChannelMessage({
                ...signed,
                signature: { ...signed.signature, signature: binding.signature },
            }),
        ).toBe(false)

        const last = binding.signature[binding.signature.length - 1] === "a" ? "b" : "a"
        const flipped: L2PSMembershipBinding = {
            ...binding,
            signature: binding.signature.slice(0, -1) + last,
        }
        expect(verifyMembershipBinding(flipped)).toBe(false)
        expect(verifyMembershipBinding({ ...binding, bindingVersion: "2" as "1" })).toBe(false)
        expect(verifyMembershipBinding({ ...binding, signature: "" })).toBe(false)
        expect(verifyMembershipBinding({ ...binding, boundAt: 1.5 })).toBe(false)
        expect(verifyMembershipBinding({ ...binding, channelId: "" })).toBe(false)
    })
})

describe("encryption round-trips and tamper detection", () => {
    const created: string[] = []

    afterEach(() => {
        for (const id of created) L2PS.removeInstance(id)
        created.length = 0
    })

    async function subnet(): Promise<L2PS> {
        const l2ps = await L2PS.create()
        created.push(l2ps.getId())
        return l2ps
    }

    it("round-trips the empty buffer and every byte value", async () => {
        const l2ps = await subnet()
        const empty = await l2ps.encryptBytes(new Uint8Array())
        expect(await l2ps.decryptBytes(empty)).toEqual(new Uint8Array())

        const plain = Uint8Array.from({ length: 256 }, (_, i) => i)
        expect(await l2ps.decryptBytes(await l2ps.encryptBytes(plain))).toEqual(plain)
    })

    it("binds the nonce into the tag, so a swapped nonce or tag does not decrypt", async () => {
        const l2ps = await subnet()
        const a = await l2ps.encryptBytes(new Uint8Array([1, 2, 3]))
        const b = await l2ps.encryptBytes(new Uint8Array([4, 5, 6]))
        expect(a.nonce).not.toBe(b.nonce)

        await expect(l2ps.decryptBytes({ ...a, nonce: b.nonce })).rejects.toThrow(/authentication/)
        await expect(l2ps.decryptBytes({ ...a, tag: b.tag })).rejects.toThrow(/authentication/)
    })

    it("follows setConfig for new ciphertexts and refuses the previous uid", async () => {
        const l2ps = await subnet()
        const first: L2PSEncryptedBytes = await l2ps.encryptBytes(new Uint8Array([1]))
        l2ps.setConfig({ uid: "subnet-edge", config: { created_at_block: 1, known_rpcs: [] } })

        await expect(l2ps.decryptBytes(first)).rejects.toThrow(/different L2PS/)
        const second = await l2ps.encryptBytes(new Uint8Array([1]))
        expect(second.l2ps_uid).toBe("subnet-edge")
        expect(second.l2ps_uid).not.toBe(first.l2ps_uid)
        expect(await l2ps.decryptBytes(second)).toEqual(new Uint8Array([1]))
        expect(() =>
            l2ps.setConfig({ uid: "", config: { created_at_block: 0, known_rpcs: [] } }),
        ).toThrow(/UID/)
    })

    it("hashes UTF-8 the way the node does, and refuses a non-string", () => {
        for (const text of ["", "price — 10", "launch \u{1F680}"]) {
            expect(sha256Utf8(text)).toBe(crypto.createHash("sha256").update(text).digest("hex"))
        }
        expect(() => Hashing.sha256(1 as unknown as string)).toThrow(TypeError)
    })

    it("round-trips ed25519 and RSA and rejects a tampered signature or ciphertext", () => {
        const keys = Cryptography.new()
        const other = Cryptography.new()
        const message = "edge-case payload"
        const signature = Cryptography.sign(message, keys.privateKey)
        expect(Cryptography.verify(message, signature, keys.publicKey)).toBe(true)
        expect(Cryptography.verify(message + "!", signature, keys.publicKey)).toBe(false)
        expect(Cryptography.verify(message, signature, other.publicKey)).toBe(false)

        const bad = Uint8Array.from(signature as Uint8Array)
        bad[0] ^= 0xff
        expect(Cryptography.verify(message, bad, keys.publicKey)).toBe(false)

        const pair = forge.pki.rsa.generateKeyPair({ bits: 512 })
        const [encryptedOk, ciphertext] = Cryptography.rsa.encrypt(message, pair.publicKey)
        expect(encryptedOk).toBe(true)
        const wrapped = forge.util.encode64(ciphertext)
        const [decryptedOk, plain] = Cryptography.rsa.decrypt(wrapped, pair.privateKey)
        expect(decryptedOk).toBe(true)
        expect(plain).toBe(forge.util.encode64(message))

        const flipped = (wrapped[0] === "A" ? "B" : "A") + wrapped.slice(1)
        expect(() => Cryptography.rsa.decrypt(flipped, pair.privateKey)).toThrow()
    })

    it("round-trips hex, including an empty buffer, and rejects a broken spelling", () => {
        const bytes = Uint8Array.from({ length: 32 }, (_, i) => i)
        expect(hexToUint8Array(uint8ArrayToHex(bytes))).toEqual(bytes)
        expect(hexToUint8Array(uint8ArrayToHex(bytes).slice(2).toUpperCase())).toEqual(bytes)
        expect(hexToUint8Array("0x")).toEqual(new Uint8Array())
        expect(uint8ArrayToHex(new Uint8Array())).toBe("0x")

        expect(() => hexToUint8Array("0xabc")).toThrow(/even number/)
        expect(() => hexToUint8Array("0xzz")).toThrow(/non-hexadecimal/)
        expect(() => hexToUint8Array("zz")).toThrow(/non-hexadecimal/)
    })

    it("keeps a secret field out of JSON, clone, keys and inspect", () => {
        const box: { id: string; seed: string } = {
            id: "box",
            seed: "super-secret-seed",
        }
        hideSecretFields(box, ["seed"])

        expect(Object.keys(box)).toEqual(["id"])
        expect(JSON.stringify(box)).toBe('{"id":"box"}')
        expect({ ...box }).toEqual({ id: "box" })
        expect(structuredClone(box)).toEqual({ id: "box" })
        expect(box.seed).toBe("super-secret-seed")

        box[INSPECT_CUSTOM] = () => redactedInspect("Box", { id: box.id })
        const printed = util.inspect(box)
        expect(printed).toBe('Box {"id":"box"}')
        expect(printed).not.toContain("super-secret-seed")
    })
})

describe("D402 payload, header and amount bounds", () => {
    const realFetch = globalThis.fetch

    afterEach(() => {
        globalThis.fetch = realFetch
        jest.restoreAllMocks()
    })

    function contentOf(
        over: Record<string, unknown> = {},
        payloadOver: Record<string, unknown> = {},
        creditOver: Record<string, unknown> = {},
    ) {
        return {
            type: "d402_payment",
            from: PAYER,
            from_ed25519_address: PAYER,
            to: PAYEE,
            amount: 0,
            nonce: 3,
            timestamp: 1_700_000_000_000,
            data: [
                "d402_payment",
                {
                    to: PAYEE,
                    amount: "1000",
                    memo: "resourceId:edge-res",
                    ...payloadOver,
                },
            ],
            gcr_edits: [
                {
                    type: "balance",
                    operation: "add",
                    account: PAYEE,
                    amount: "1000",
                    ...creditOver,
                },
            ],
            ...over,
        }
    }

    function storedTx(patch: {
        hash?: string
        blockNumber?: number | null
        status?: string
        content?: Record<string, unknown>
    } = {}) {
        return {
            hash: patch.hash ?? HASH,
            blockNumber: patch.blockNumber === undefined ? 12 : patch.blockNumber,
            status: patch.status ?? "confirmed",
            content: patch.content ?? contentOf(),
        }
    }

    function stubNode(response: unknown) {
        const calls: string[] = []
        globalThis.fetch = (async (url: string, init?: RequestInit) => {
            if (url !== RPC) throw new Error(`unexpected fetch ${url}`)
            calls.push(String(init?.body ?? ""))
            return {
                ok: true,
                status: 200,
                json: async () => ({ result: 200, response }),
            }
        }) as typeof fetch
        return calls
    }

    function forbidNetwork() {
        globalThis.fetch = (async (url: string) => {
            throw new Error(`network call forbidden: ${url}`)
        }) as typeof fetch
    }

    function fakeRes() {
        const res: {
            statusCode: number
            body: unknown
            status: (code: number) => typeof res
            json: (body: unknown) => typeof res
        } = {
            statusCode: 0,
            body: null,
            status: () => res,
            json: () => res,
        }
        res.status = (code: number) => {
            res.statusCode = code
            return res
        }
        res.json = (body: unknown) => {
            res.body = body
            return res
        }
        return res
    }

    function requirement(
        over: Partial<D402PaymentRequirement> = {},
    ): D402PaymentRequirement {
        return {
            amount: "1000",
            recipient: PAYEE,
            resourceId: "edge-res",
            ...over,
        }
    }

    function verification(
        over: Partial<D402VerificationResult> = {},
    ): D402VerificationResult {
        return {
            valid: true,
            verified_from: PAYER,
            verified_to: PAYEE,
            verified_amount: "1000",
            verified_memo: "resourceId:edge-res",
            timestamp: 1_700_000_000_000,
            ...over,
        }
    }

    function offlineClient() {
        const keys = Cryptography.new()
        const calls = { identity: 0, nonce: 0 }
        const demos = {
            keypair: keys,
            crypto: {
                getIdentity: async () => {
                    calls.identity += 1
                    return { publicKey: keys.publicKey, privateKey: keys.privateKey }
                },
            },
            getAddressNonce: async () => {
                calls.nonce += 1
                return 7
            },
            _nonceReserver: () => undefined,
        }
        return {
            client: new D402Client(demos as unknown as Demos),
            calls,
        }
    }

    it("normalises finite DEM and canonical OS, and refuses the shapes that are not amounts", () => {
        expect(_normalizeD402AmountToOsBigint(0.5)).toBe(500_000_000n)
        expect(_normalizeD402AmountToOsBigint("0")).toBe(0n)
        expect(_normalizeD402AmountToOsBigint("9007199254740993")).toBe(9007199254740993n)
        expect(_normalizeD402AmountToOsBigint((1n << 128n).toString())).toBe(1n << 128n)

        expect(() => _normalizeD402AmountToOsBigint(1e-10)).toThrow(/decimal places/)
        expect(() => _normalizeD402AmountToOsBigint(-1)).toThrow(/non-negative/)
        expect(() => _normalizeD402AmountToOsBigint(-1n)).toThrow(/non-negative/)
        expect(() => _normalizeD402AmountToOsBigint("1.0")).toThrow()
        expect(() => _normalizeD402AmountToOsBigint("1.5")).toThrow()
        expect(() => _normalizeD402AmountToOsBigint("1e2")).toThrow()
        expect(() => _normalizeD402AmountToOsBigint("1n")).toThrow()
        expect(() => _normalizeD402AmountToOsBigint("--1")).toThrow()
        expect(() => _normalizeD402AmountToOsBigint("0x")).toThrow()
        expect(() => _normalizeD402AmountToOsBigint(Number.POSITIVE_INFINITY)).toThrow(/finite/)
        expect(() => _normalizeD402AmountToOsBigint(null as unknown as number)).toThrow(/number \| string \| bigint/)
    })

    it("compares a 2^128 boundary exactly and does not let spelling or a blank payer pin widen a payment", () => {
        const server = new D402Server({ rpcUrl: RPC })
        const hi = (1n << 128n).toString()
        const lo = ((1n << 128n) - 1n).toString()
        expect(
            server.validatePayment(verification({ verified_amount: hi }), requirement({ amount: lo })),
        ).toBe(true)
        expect(
            server.validatePayment(verification({ verified_amount: lo }), requirement({ amount: hi })),
        ).toBe(false)

        expect(
            server.validatePayment(verification({ verified_to: "0xabc" }), requirement({ recipient: "AbC" })),
        ).toBe(true)
        expect(
            server.validatePayment(
                verification({ verified_to: "0xABC" }),
                requirement({ recipient: "0xabc" }),
            ),
        ).toBe(false)
        expect(
            server.validatePayment(verification(), requirement({ payer: "" })),
        ).toBe(true)
        expect(
            server.validatePayment(verification(), requirement({ payer: "  " })),
        ).toBe(false)
        expect(server.validatePayment(verification({ valid: false }), requirement())).toBe(false)
        expect(
            server.validatePayment(verification({ verified_amount: "-1" }), requirement()),
        ).toBe(false)

        const err = jest.spyOn(console, "error").mockImplementation(() => {})
        expect(
            server.validatePayment(verification({ verified_amount: undefined }), requirement()),
        ).toBe(false)
        err.mockRestore()
    })

    it("accepts the bare resource memo when a description is set, and no other description", () => {
        // An id with " - " gets the versioned memo: the legacy one would also name "a" + "b - Premium"
        expect(d402Memo("a - b")).toBe('d402:v1:["a - b"]')
        expect(d402Memo("a - b", "")).toBe('d402:v1:["a - b"]')
        expect(d402Memo("a - b", "Premium")).toBe('d402:v1:["a - b","Premium"]')
        expect(memoNamesResource("resourceId:edge-res", "edge-res", "Premium")).toBe(true)
        expect(memoNamesResource("resourceId:edge-res - Premium", "edge-res", "Premium")).toBe(true)
        expect(memoNamesResource("resourceId:edge-res - Other", "edge-res", "Premium")).toBe(false)
    })

    it("reads a stored payment through hash spelling, a zero block, and the credit rather than the payload", async () => {
        stubNode(storedTx())
        const server = new D402Server({ rpcUrl: RPC })
        const verified = await server.verify("0X" + HASH.toUpperCase())
        expect(verified).toMatchObject({
            valid: true,
            verified_from: PAYER,
            verified_to: PAYEE,
            verified_amount: "1000",
            verified_memo: "resourceId:edge-res",
        })

        stubNode(storedTx({ blockNumber: 0 }))
        expect((await new D402Server({ rpcUrl: RPC }).verify(HASH)).valid).toBe(true)

        stubNode(
            storedTx({
                content: contentOf({}, { amount: "5000000000" }, { amount: 5 }),
            }),
        )
        const cross = await new D402Server({ rpcUrl: RPC }).verify(HASH)
        expect(cross.valid).toBe(true)
        expect(cross.verified_amount).toBe(5)
        expect(
            new D402Server({ rpcUrl: RPC }).validatePayment(cross, requirement({ amount: "5000000000" })),
        ).toBe(true)
        expect(
            new D402Server({ rpcUrl: RPC }).validatePayment(cross, requirement({ amount: "5000000001" })),
        ).toBe(false)

        stubNode(storedTx({ content: contentOf({ from_ed25519_address: undefined }) }))
        expect((await new D402Server({ rpcUrl: RPC }).verify(HASH)).verified_from).toBe(PAYER)

        stubNode(storedTx({ content: contentOf({}, { memo: 12 }) }))
        const blankMemo = await new D402Server({ rpcUrl: RPC }).verify(HASH)
        expect(blankMemo.valid).toBe(true)
        expect(blankMemo.verified_memo).toBe("")
        expect(new D402Server({ rpcUrl: RPC }).validatePayment(blankMemo, requirement())).toBe(false)
    })

    it("refuses a payment that is not a confirmed credit of this hash", async () => {
        const refused: Array<[string, ReturnType<typeof storedTx>]> = [
            ["status spelling", storedTx({ status: "confirmed " })],
            ["uppercase status", storedTx({ status: "CONFIRMED" })],
            ["empty account field", storedTx({ content: contentOf({ from_ed25519_address: "" }) })],
            ["bigint credit", storedTx({ content: contentOf({}, {}, { amount: 1000n }) })],
            ["credit one unit apart", storedTx({ content: contentOf({}, { amount: "1000" }, { amount: "1001" }) })],
        ]
        for (const [, tx] of refused) {
            stubNode(tx)
            expect((await new D402Server({ rpcUrl: RPC }).verify(HASH)).valid).toBe(false)
        }
    })

    it("answers 402 from the lowercased proof header and does not fetch", async () => {
        forbidNetwork()
        const huge = "9".repeat(40)
        const middleware = d402Required({
            amount: huge,
            resourceId: "edge-res",
            rpcUrl: RPC,
            recipient: PAYEE,
            description: "edge",
        })

        const missing = fakeRes()
        await middleware({ headers: {} }, missing, () => {})
        expect(missing.statusCode).toBe(402)
        expect(missing.body).toMatchObject({ amount: huge, resourceId: "edge-res", description: "edge" })

        const empty = fakeRes()
        await middleware({ headers: { "x-payment-proof": "" } }, empty, () => {})
        expect(empty.statusCode).toBe(402)

        const mixed = fakeRes()
        await middleware({ headers: { "X-Payment-Proof": "0x" + HASH } }, mixed, () => {})
        expect(mixed.statusCode).toBe(402)

        const unconfigured = fakeRes()
        await d402Required({
            amount: "1000",
            resourceId: "edge-res",
            rpcUrl: RPC,
        })({ headers: { "x-payment-proof": "0x" + HASH } }, unconfigured, () => {})
        expect(unconfigured.statusCode).toBe(500)
    })

    it("parses a real proof header into the request and refuses a non-string, blank, or short proof", async () => {
        const err = jest.spyOn(console, "error").mockImplementation(() => {})
        stubNode(storedTx())
        const middleware = d402Required({
            amount: "1000",
            resourceId: "edge-res",
            rpcUrl: RPC,
            recipient: PAYEE.toUpperCase(),
        })
        const req: { headers: Record<string, unknown>; d402Payment?: unknown } = {
            headers: { "x-payment-proof": "0x" + HASH },
        }
        let nexted = false
        const res = fakeRes()
        await middleware(req, res, () => {
            nexted = true
        })
        expect(nexted).toBe(true)
        expect(req.d402Payment).toEqual({
            from: PAYER,
            to: PAYEE,
            amount: "1000",
            txHash: "0x" + HASH,
        })

        stubNode(storedTx())
        const spaced = fakeRes()
        let spacedNext = false
        await middleware(
            { headers: { "x-payment-proof": "   " } },
            spaced,
            () => {
                spacedNext = true
            },
        )
        expect(spacedNext).toBe(false)
        expect(spaced.statusCode).toBe(403)

        stubNode(storedTx())
        const repeated = fakeRes()
        await middleware(
            { headers: { "x-payment-proof": ["0x" + HASH] } },
            repeated,
            () => {},
        )
        expect(repeated.statusCode).toBe(403)

        stubNode(storedTx({ content: contentOf({}, { amount: "1" }, { amount: "1" }) }))
        const short = fakeRes()
        let shortNext = false
        await d402Required({
            amount: "1000",
            resourceId: "edge-res",
            rpcUrl: RPC,
            recipient: PAYEE,
        })(
            { headers: { "x-payment-proof": HASH } },
            short,
            () => {
                shortNext = true
            },
        )
        expect(shortNext).toBe(false)
        expect(short.statusCode).toBe(403)
        expect((short.body as { error?: string }).error).toBe("Payment does not match requirements")
        err.mockRestore()
    })

    it("builds a payment payload offline, preserving amount spelling, memo and nonce bounds", async () => {
        const { client, calls } = offlineClient()
        const huge = "9".repeat(40)
        const tx = await client.createPayment({
            amount: huge,
            recipient: "0X" + PAYEE.slice(2).toUpperCase(),
            resourceId: "a - b",
            description: "Premium",
        })
        const payload = (tx.content.data as [string, { to: string; amount: string; memo: string }])[1]

        expect(tx.content.type).toBe("d402_payment")
        expect(tx.content.to).toBe(PAYEE)
        expect(tx.content.nonce).toBe(8)
        expect(payload.to).toBe(PAYEE)
        expect(payload.amount).toBe(huge)
        expect(payload.memo).toBe('d402:v1:["a - b","Premium"]')
        expect(calls.nonce).toBe(1)

        const pinned = await client.createPayment(requirement(), { nonce: 0 })
        expect(pinned.content.nonce).toBe(0)
        expect(calls.nonce).toBe(1)

        const described = offlineClient()
        const bare = await described.client.createPayment({
            amount: "1000",
            recipient: PAYEE.slice(2),
            resourceId: "edge-res",
            description: "",
        })
        const barePayload = (bare.content.data as [string, { to: string; memo: string }])[1]
        expect(barePayload.to).toBe(PAYEE)
        expect(barePayload.memo).toBe("resourceId:edge-res")

        const refused = offlineClient()
        await expect(
            refused.client.createPayment({ ...requirement(), recipient: "merchant" }),
        ).rejects.toThrow(/32-byte hex/)
        expect(refused.calls.identity).toBe(0)
        await expect(
            refused.client.createPayment(requirement(), { nonce: -1 }),
        ).rejects.toThrow(/Invalid nonce/)
        expect(refused.calls.nonce).toBe(0)
        await expect(
            refused.client.createPayment(requirement(), { nonce: 1.5 }),
        ).rejects.toThrow(/Invalid nonce/)

        const locked = new D402Client({ keypair: undefined } as unknown as Demos)
        await expect(locked.createPayment(requirement())).rejects.toThrow(/Wallet not connected/)
    })
})
