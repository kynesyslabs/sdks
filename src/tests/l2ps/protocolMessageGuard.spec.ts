/**
 * signMessage is what a wallet calls with a site's "login message". It must
 * not hand the site a signature the protocol acts on: an L2PS settlement
 * authorization moves the signer's L1 balance, and bytes the signer rewrites
 * before signing must not slip past the check.
 */
import { describe, expect, it, jest } from "@jest/globals"
import { ed25519 } from "@noble/curves/ed25519"

import { UnifiedCrypto } from "@/encryption/unifiedCrypto"
import { buildSettledL2PSTransfer, l2psHexToField, l2psSettlementMessage } from "@/l2ps"
import { Demos } from "@/websdk"
import { assertL2psUid, l2psTxSignaturePreimage } from "@/websdk/utils/txSignaturePreimage"

const MNEMONIC = "test test test test test test test test test test test junk"
const CHAIN_ID = 4242
const UID = "guard_subnet"
const HASH = "ab".repeat(32)
const COMMITMENT = 12345n

async function connectedDemos() {
    const demos = new Demos()
    jest.spyOn(demos, "getNetworkInfo").mockResolvedValue({
        forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } },
        chainId: CHAIN_ID,
    } as never)
    jest.spyOn(demos, "getAddressNonce").mockResolvedValue(6)
    jest.spyOn(demos, "getLastBlockNumber").mockResolvedValue(100)
    jest.spyOn(demos, "getL2PSNonce").mockResolvedValue(2)
    const internals = demos as unknown as { _getNetworkParametersCached: () => Promise<unknown> }
    jest.spyOn(internals, "_getNetworkParametersCached").mockResolvedValue({ networkFee: 1, rpcFee: 1 })
    await demos.connectWallet(MNEMONIC, { algorithm: "ed25519" })
    return demos
}

const hexBytes = (hex: string) => Uint8Array.from(Buffer.from(hex.replace(/^0x/, ""), "hex"))
const REFUSED = /transaction's signing preimage or another protocol message/

describe("signMessage with default options", () => {
    it("refuses an L2PS settlement authorization", async () => {
        const demos = await connectedDemos()
        const message = new TextDecoder().decode(l2psSettlementMessage(CHAIN_ID, UID, COMMITMENT))
        await expect(demos.signMessage(message)).rejects.toThrow(REFUSED)
        // The personal prefix keeps the signed bytes apart from it
        await expect(demos.signMessage(message, { personal: true })).resolves.toBeDefined()
    })

    it("refuses the other protocol messages the account key signs", async () => {
        const demos = await connectedDemos()
        const messages = [
            `l2ps-im:v2:register:${HASH}:s:${UID}:${HASH}:1`,
            `dacs-binding:v1:${HASH}`,
            `dacs-agreement:v1:${HASH}`,
            `dacs-domain:v1:example.com:0x${HASH}`,
            `demos-web2:v1:twitter:someone:0x${HASH}`,
            "dw2p",
        ]
        for (const message of messages) {
            await expect(demos.signMessage(message)).rejects.toThrow(REFUSED)
            await expect(demos.signMessage(message, { raw: true })).resolves.toBeDefined()
        }
    })

    it("refuses bytes a lossy decoder would turn into an L2PS inner-transaction preimage", async () => {
        const demos = await connectedDemos()
        const head = new TextEncoder().encode(`demos-l2ps:v1:${CHAIN_ID}:x`)
        const tail = new TextEncoder().encode(`:${HASH}`)
        const smuggled = Buffer.concat([head, Buffer.from([0xff]), tail])
        await expect(demos.signMessage(smuggled)).rejects.toThrow(/UTF-8 text only/)
    })

    it("refuses a settlement authorization behind a byte-order mark", async () => {
        const demos = await connectedDemos()
        const message = l2psSettlementMessage(CHAIN_ID, UID, COMMITMENT)
        const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), message])
        // The mark is signed as given, so the check sees it too and refuses
        await expect(demos.signMessage(withBom)).rejects.toThrow(REFUSED)
    })

    it("still signs an ordinary login message, byte for byte", async () => {
        const demos = await connectedDemos()
        const message = `login to example.com: nonce ${HASH}`
        const { data } = await demos.signMessage(message)
        const { publicKey } = await demos.crypto.getIdentity("ed25519")
        expect(ed25519.verify(hexBytes(data), new TextEncoder().encode(message), publicKey as Uint8Array)).toBe(true)
    })
})

describe("the SDK's own settlement signature", () => {
    it("is still made, and covers the settlement message", async () => {
        const demos = await connectedDemos()
        const tx = await buildSettledL2PSTransfer(demos, { to: "0x" + "cd".repeat(32), amount: 1n, l2psUid: UID })
        const settlement = (tx.content.data[1] as unknown as { settlement: { signature: string; commitment: string } })
            .settlement
        const message = l2psSettlementMessage(CHAIN_ID, UID, l2psHexToField(settlement.commitment))
        expect(ed25519.verify(hexBytes(settlement.signature), message, hexBytes(tx.content.from as string))).toBe(
            true,
        )
    })
})

describe("subnet uids", () => {
    it("are printable ASCII only", () => {
        for (const uid of ["x�", "a b", "café", "tab\t"]) {
            expect(() => assertL2psUid(uid)).toThrow("invalid L2PS uid")
            expect(() => l2psTxSignaturePreimage(HASH, CHAIN_ID, uid)).toThrow("invalid L2PS uid")
        }
        expect(() => assertL2psUid("testnet_l2ps-001.v2")).not.toThrow()
    })
})

describe("UnifiedCrypto ed25519", () => {
    it("signs exact UTF-8 as before and refuses bytes it would rewrite", async () => {
        const crypto = UnifiedCrypto.getInstance("protocol-guard")
        await crypto.generateAllIdentities(new Uint8Array(32).fill(7))
        const text = new TextEncoder().encode("héllo")
        const signed = await crypto.sign("ed25519", text)
        expect(ed25519.verify(signed.signature as Uint8Array, text, signed.publicKey as Uint8Array)).toBe(true)
        await expect(crypto.sign("ed25519", Uint8Array.from([0x68, 0xff]))).rejects.toThrow(/UTF-8 text only/)
    })

    it("does not verify a signature against bytes it never signs", async () => {
        const crypto = UnifiedCrypto.getInstance("protocol-guard-verify")
        await crypto.generateAllIdentities(new Uint8Array(32).fill(8))
        // A signature over the lossy form "h�" is not one over 0x68 0xFF
        const lossy = await crypto.sign("ed25519", new TextEncoder().encode("h�"))
        const verified = await crypto.verify({ ...lossy, message: Uint8Array.from([0x68, 0xff]) })
        expect(verified).toBe(false)
    })
})
