import axios from "axios"
import { Demos, DemosTransactions } from "@/websdk"
import { DemosWebAuth } from "@/websdk/DemosWebAuth"
import type { SigningAlgorithm } from "@/types"
import {
    txSignaturePreimage,
    TX_SIGNATURE_DOMAIN,
} from "@/websdk/utils/txSignaturePreimage"
import { Cryptography } from "@/encryption"
import { hexToUint8Array } from "@/encryption/unifiedCrypto"
import { NetworkInfoUnavailableError } from "@/denomination"

const HASH = "7c".repeat(32)

/**
 * A Demos instance whose only contact with a node is the cached
 * `getNetworkInfo` call the signer consults.
 */
function demosSeeing(networkInfo: unknown) {
    const demos = new Demos()
    jest.spyOn(demos, "getNetworkInfo").mockResolvedValue(
        networkInfo as never,
    )
    jest.spyOn(demos, "getAddressNonce").mockResolvedValue(0)
    jest.spyOn(demos, "getLastBlockNumber").mockResolvedValue(100)
    return demos
}

const PRE_FORK = { forks: { osDenomination: { activated: true } } }
const POST_FORK = {
    forks: {
        osDenomination: { activated: true },
        signatureDomain: { activated: true },
    },
    chainId: 1,
}

describe("txSignaturePreimage", () => {
    it("is the bare hash while the fork is inactive", () => {
        expect(
            new TextDecoder().decode(txSignaturePreimage(HASH, 1, false)),
        ).toBe(HASH)
    })

    it("names the domain and the chain once active", () => {
        expect(
            new TextDecoder().decode(txSignaturePreimage(HASH, 1, true)),
        ).toBe(`${TX_SIGNATURE_DOMAIN}1:${HASH}`)
    })

    it("separates chains", () => {
        expect(txSignaturePreimage(HASH, 1, true)).not.toEqual(
            txSignaturePreimage(HASH, 2, true),
        )
    })
})

describe("what the signer commits to", () => {
    afterEach(() => jest.restoreAllMocks())

    async function signedBytesFor(networkInfo: unknown) {
        const demos = demosSeeing(networkInfo)
        await demos.connectWallet(
            "test test test test test test test test test test test junk",
            { algorithm: "ed25519" },
        )
        const seen: Uint8Array[] = []
        const realSign = demos.crypto.sign.bind(demos.crypto)
        jest.spyOn(demos.crypto, "sign").mockImplementation(
            async (algorithm: SigningAlgorithm, data: Uint8Array) => {
                seen.push(data)
                return realSign(algorithm, data)
            },
        )
        const tx = await demos.pay("0x" + "ab".repeat(32), 1_000_000_000n)
        return { hash: tx.hash, seen }
    }

    it("signs the bare hash against a node without the fork", async () => {
        const { hash, seen } = await signedBytesFor(PRE_FORK)

        expect(new TextDecoder().decode(seen[0])).toBe(hash)
    })

    it("signs the domain-bound preimage against a forked node", async () => {
        const { hash, seen } = await signedBytesFor(POST_FORK)

        expect(new TextDecoder().decode(seen[0])).toBe(
            `${TX_SIGNATURE_DOMAIN}1:${hash}`,
        )
    })

    it("signs nothing when the node cannot be reached", async () => {
        // Guessing either preimage for a node that never answered produces a
        // transaction it may reject; the caller gets a clear error instead.
        await expect(signedBytesFor(null)).rejects.toBeInstanceOf(
            NetworkInfoUnavailableError,
        )
    })

    it.each([
        ["missing", undefined],
        ["null", null],
        ["a string", "1"],
        ["a float", 1.5],
        ["negative", -1],
        ["NaN", Number.NaN],
        ["past the safe integer range", Number.MAX_SAFE_INTEGER + 1],
    ])(
        "refuses to sign when signatureDomain is active and chainId is %s",
        async (_label, chainId) => {
            const demos = demosSeeing({ ...POST_FORK, chainId })
            const sign = jest.spyOn(demos.crypto, "sign")
            await demos.connectWallet(
                "test test test test test test test test test test test junk",
                { algorithm: "ed25519" },
            )

            await expect(
                demos.pay("0x" + "ab".repeat(32), 1_000_000_000n),
            ).rejects.toThrow(/not a non-negative integer/)
            expect(sign).not.toHaveBeenCalled()
        },
    )

    it("signs chain 0 when the node actually reports it", async () => {
        const { hash, seen } = await signedBytesFor({
            ...POST_FORK,
            chainId: 0,
        })

        expect(new TextDecoder().decode(seen[0])).toBe(
            `${TX_SIGNATURE_DOMAIN}0:${hash}`,
        )
    })

    it("refuses to sign when the node chainId does not match the pin", async () => {
        const demos = demosSeeing({ ...POST_FORK, chainId: 2 })
        jest.spyOn(axios, "get").mockResolvedValue({
            status: 200,
            data: "ok",
        } as never)
        await demos.connect("http://node.example", { expectedChainId: 1 })
        // The probe is done. Drop the URL so the rest of sign() cannot
        // open a socket; the pin and the mocked network info stay.
        ;(demos as any).rpc_url = null
        ;(demos as any)._getNetworkParametersCached = async () => null
        await demos.connectWallet(
            "test test test test test test test test test test test junk",
            { algorithm: "ed25519" },
        )
        const sign = jest.spyOn(demos.crypto, "sign")

        await expect(
            demos.pay("0x" + "ab".repeat(32), 1_000_000_000n),
        ).rejects.toThrow(/expectedChainId 1/)
        expect(sign).not.toHaveBeenCalled()
    })

    it("signs when the reported chainId matches the pin", async () => {
        const demos = demosSeeing(POST_FORK)
        jest.spyOn(axios, "get").mockResolvedValue({
            status: 200,
            data: "ok",
        } as never)
        await demos.connect("http://node.example", { expectedChainId: 1 })
        ;(demos as any).rpc_url = null
        ;(demos as any)._getNetworkParametersCached = async () => null
        await demos.connectWallet(
            "test test test test test test test test test test test junk",
            { algorithm: "ed25519" },
        )
        const seen: Uint8Array[] = []
        const realSign = demos.crypto.sign.bind(demos.crypto)
        jest.spyOn(demos.crypto, "sign").mockImplementation(
            async (algorithm: SigningAlgorithm, data: Uint8Array) => {
                seen.push(data)
                return realSign(algorithm, data)
            },
        )
        const tx = await demos.pay("0x" + "ab".repeat(32), 1_000_000_000n)

        expect(new TextDecoder().decode(seen[0])).toBe(
            `${TX_SIGNATURE_DOMAIN}1:${tx.hash}`,
        )
    })

    it("refuses the bare-hash form when a chain is pinned and the node says the fork is off", async () => {
        const demos = demosSeeing({ ...PRE_FORK, chainId: 1 })
        ;(demos as any)._expectedChainId = 1
        ;(demos as any)._getNetworkParametersCached = async () => null
        await demos.connectWallet(
            "test test test test test test test test test test test junk",
            { algorithm: "ed25519" },
        )
        const sign = jest.spyOn(demos.crypto, "sign")

        await expect(
            demos.pay("0x" + "ab".repeat(32), 1_000_000_000n),
        ).rejects.toThrow(/signatureDomain inactive/)
        expect(sign).not.toHaveBeenCalled()
    })

    it("warns once when it signs for the node's chain with no pin", async () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
        const demos = demosSeeing(POST_FORK)
        await demos.connectWallet(
            "test test test test test test test test test test test junk",
            { algorithm: "ed25519" },
        )

        await demos.pay("0x" + "ab".repeat(32), 1_000_000_000n)
        await demos.pay("0x" + "ab".repeat(32), 1_000_000_000n)

        const unpinned = warn.mock.calls.filter(call => String(call[0]).includes("no expectedChainId was pinned"))
        expect(unpinned).toHaveLength(1)
        expect(String(unpinned[0][0])).toContain("(1)")
    })

    it("does not warn about the chain when one is pinned", async () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
        const demos = demosSeeing(POST_FORK)
        ;(demos as any)._expectedChainId = 1
        await demos.connectWallet(
            "test test test test test test test test test test test junk",
            { algorithm: "ed25519" },
        )

        await demos.pay("0x" + "ab".repeat(32), 1_000_000_000n)

        expect(warn.mock.calls.some(call => String(call[0]).includes("no expectedChainId"))).toBe(false)
    })

    it("pins the chain through start()", async () => {
        const demos = new Demos()
        jest.spyOn(axios, "get").mockResolvedValue({ status: 200, data: "ok" } as never)
        await demos.start("http://node.example", undefined, undefined, { expectedChainId: 7 })
        expect((demos as any)._expectedChainId).toBe(7)
    })

    it("still reports an unreachable node when a chain is pinned", async () => {
        const demos = demosSeeing(null)
        ;(demos as any)._expectedChainId = 1
        await demos.connectWallet(
            "test test test test test test test test test test test junk",
            { algorithm: "ed25519" },
        )

        await expect(
            demos.pay("0x" + "ab".repeat(32), 1_000_000_000n),
        ).rejects.toBeInstanceOf(NetworkInfoUnavailableError)
    })
})

describe("connect pins a chain and only a HTTP 200 counts", () => {
    afterEach(() => jest.restoreAllMocks())

    it("sets connected and rpc_url only when the probe is HTTP 200", async () => {
        const demos = new Demos()
        const get = jest.spyOn(axios, "get").mockResolvedValue({
            status: 200,
            data: "ok",
        } as never)

        await expect(
            demos.connect("http://node.example", { expectedChainId: 0 }),
        ).resolves.toBe(true)

        expect(demos.connected).toBe(true)
        expect((demos as any).rpc_url).toBe("http://node.example")
        expect((demos as any)._expectedChainId).toBe(0)
        expect(get).toHaveBeenCalledWith(
            "http://node.example",
            expect.objectContaining({
                maxContentLength: expect.any(Number),
                signal: expect.any(AbortSignal),
            }),
        )
    })

    it("does not connect, and keeps the previous session, when the status is not 200", async () => {
        const demos = new Demos()
        const get = jest.spyOn(axios, "get").mockResolvedValue({
            status: 200,
            data: "ok",
        } as never)
        await demos.connect("http://node-a.example", { expectedChainId: 4 })

        get.mockResolvedValue({ status: 503, data: "down" } as never)
        await expect(demos.connect("http://node-b.example")).rejects.toThrow(
            /HTTP 503/,
        )

        expect(demos.connected).toBe(true)
        expect((demos as any).rpc_url).toBe("http://node-a.example")
        expect((demos as any)._expectedChainId).toBe(4)

        get.mockResolvedValue({ status: 201, data: "created" } as never)
        await expect(demos.connect("http://node-c.example")).rejects.toThrow(
            /HTTP 201/,
        )
        expect((demos as any).rpc_url).toBe("http://node-a.example")
    })

    it("rejects a pin that is not a non-negative integer before any request", async () => {
        const demos = new Demos()
        const get = jest.spyOn(axios, "get")

        await expect(
            demos.connect("http://node.example", { expectedChainId: -1 }),
        ).rejects.toThrow(/expectedChainId/)
        await expect(
            demos.connect("http://node.example", { expectedChainId: 1.5 }),
        ).rejects.toThrow(/expectedChainId/)
        expect(get).not.toHaveBeenCalled()
        expect(demos.connected).toBe(false)
    })

    it("clears a previous pin when the next connect does not set one", async () => {
        const demos = new Demos()
        jest.spyOn(axios, "get").mockResolvedValue({
            status: 200,
            data: "ok",
        } as never)
        await demos.connect("http://node.example", { expectedChainId: 9 })
        await demos.connect("http://node.example")

        expect((demos as any)._expectedChainId).toBeUndefined()
    })
})

describe("storage program reads stay on their path", () => {
    afterEach(() => jest.restoreAllMocks())

    it("encodes the address so ../ cannot leave /storage-program/", async () => {
        const demos = new Demos()
        ;(demos as any).rpc_url = "http://node.example"
        await demos.connectWallet(
            "test test test test test test test test test test test junk",
            { algorithm: "ed25519" },
        )
        const get = jest.spyOn(axios, "get").mockResolvedValue({
            status: 200,
            data: { success: true },
        } as never)

        await demos.storagePrograms.read("../admin")

        const [url, config] = get.mock.calls[0]
        expect(url).toBe("http://node.example/storage-program/..%2Fadmin")
        expect(String(url)).not.toContain("/storage-program/../")
        expect(config).toEqual(
            expect.objectContaining({
                maxContentLength: expect.any(Number),
                signal: expect.any(AbortSignal),
            }),
        )
        expect((config as { headers?: { identity?: string } }).headers?.identity).toMatch(
            /^ed25519:/,
        )
    })

    it("leaves a normal storage address unchanged", async () => {
        const demos = new Demos()
        ;(demos as any).rpc_url = "http://node.example"
        const address = "stor-" + "ab".repeat(20)
        const get = jest.spyOn(axios, "get").mockResolvedValue({
            status: 200,
            data: { success: true },
        } as never)

        await demos.storagePrograms.read(address)

        expect(get.mock.calls[0][0]).toBe(
            `http://node.example/storage-program/${address}`,
        )
    })
})

describe("node read wrappers reject error envelopes", () => {
    const envelope = {
        result: 500,
        response: new Error("connect ECONNREFUSED"),
        require_reply: false,
        extra: null,
    }

    function demosReplying(value: unknown) {
        const demos = new Demos()
        jest.spyOn(demos, "nodeCall").mockResolvedValue(value as never)
        return demos
    }

    it.each([
        ["getLastBlockNumber", (demos: Demos) => demos.getLastBlockNumber()],
        ["getLastBlockHash", (demos: Demos) => demos.getLastBlockHash()],
        ["getBlocks", (demos: Demos) => demos.getBlocks()],
        ["getBlockByNumber", (demos: Demos) => demos.getBlockByNumber(1)],
        ["getBlockByHash", (demos: Demos) => demos.getBlockByHash("ab")],
        ["getTxByHash", (demos: Demos) => demos.getTxByHash("ab".repeat(32))],
    ] as const)("%s throws on a {result: 500} envelope", async (name, call) => {
        await expect(call(demosReplying(envelope))).rejects.toThrow(
            new RegExp(`${name}.*result 500.*ECONNREFUSED`),
        )
    })

    it("throws on a non-200 envelope that is not 500", async () => {
        await expect(
            demosReplying({
                result: 404,
                response: "missing",
                require_reply: false,
                extra: null,
            }).getBlockByHash("ab"),
        ).rejects.toThrow(/getBlockByHash.*result 404/)
    })

    it("returns a real height and a real block", async () => {
        await expect(demosReplying(100).getLastBlockNumber()).resolves.toBe(100)
        const block = { number: 3, hash: "aa", status: "confirmed" }
        await expect(
            demosReplying(block).getBlockByNumber(3),
        ).resolves.toEqual(block)
    })
})

describe("the signed reference block", () => {
    async function connected() {
        const demos = demosSeeing(PRE_FORK)
        await demos.connectWallet(
            "test test test test test test test test test test test junk",
            { algorithm: "ed25519" },
        )
        return demos
    }

    it("is the node's block height, read again for every signature", async () => {
        const demos = await connected()
        const tx = await demos.pay("0x" + "ab".repeat(32), 1_000_000_000n)
        expect(tx.content.reference_block).toBe(100)

        jest.spyOn(demos, "getLastBlockNumber").mockResolvedValue(107)
        const hashBefore = tx.hash
        const again = await demos.sign(tx)
        expect(again.content.reference_block).toBe(107)
        expect(again.hash).not.toBe(hashBefore)
    })

    it("refuses to sign when the node gives no block height", async () => {
        const demos = await connected()
        for (const reply of [null, "100", 1.5, -1, { result: 500 }]) {
            jest.spyOn(demos, "getLastBlockNumber").mockResolvedValue(
                reply as never,
            )
            await expect(
                demos.pay("0x" + "ab".repeat(32), 1_000_000_000n),
            ).rejects.toThrow("no valid block height")
        }
    })

    it("is required by the deprecated signer, which cannot read it", async () => {
        const demos = await connected()
        const built = await demos.pay("0x" + "ab".repeat(32), 1_000_000_000n)
        await expect(
            DemosTransactions.sign(
                built,
                { publicKey: new Uint8Array(32), privateKey: new Uint8Array(64) } as never,
                { algorithm: "ed25519" } as never,
            ),
        ).rejects.toThrow("referenceBlock")
    })
})

describe("the deprecated standalone signer", () => {
    /**
     * It has no `Demos` instance, so it cannot ask a node anything. Left as
     * it was, it signed the bare hash unconditionally — meaning a consumer
     * still on this reachable, exported API produced signatures that an
     * activated node rejects, with no way to opt in.
     */
    async function signWith(options: {
        algorithm: "ed25519"
        chainId?: number
    }) {
        // Built through the real transaction path, then handed to the
        // standalone signer — the same sequence a consumer on the deprecated
        // API follows.
        const demos = demosSeeing(PRE_FORK)
        await demos.connectWallet(
            "test test test test test test test test test test test junk",
            { algorithm: "ed25519" },
        )
        const built = await demos.pay("0x" + "ab".repeat(32), 1_000_000_000n)

        return DemosTransactions.sign(
            built,
            {
                publicKey: hexToUint8Array(built.content.from as string),
                privateKey: (demos as never as { keypair: { privateKey: Uint8Array } })
                    .keypair.privateKey,
            } as never,
            { ...options, referenceBlock: 100 },
        )
    }

    it("still signs the legacy preimage by default", async () => {
        const tx = await signWith({ algorithm: "ed25519" })

        expect(
            Cryptography.verify(
                tx.hash,
                Buffer.from(hexToUint8Array(tx.signature.data)),
                Buffer.from(hexToUint8Array(tx.content.from as string)),
            ),
        ).toBe(true)
    })

    it("binds to a chain when given one", async () => {
        const tx = await signWith({ algorithm: "ed25519", chainId: 7 })

        expect(
            Cryptography.verify(
                `${TX_SIGNATURE_DOMAIN}7:${tx.hash}`,
                Buffer.from(hexToUint8Array(tx.signature.data)),
                Buffer.from(hexToUint8Array(tx.content.from as string)),
            ),
        ).toBe(true)
        expect(
            Cryptography.verify(
                tx.hash,
                Buffer.from(hexToUint8Array(tx.signature.data)),
                Buffer.from(hexToUint8Array(tx.content.from as string)),
            ),
        ).toBe(false)
    })
})
