import { Demos, DemosTransactions } from "@/websdk"
import { NonceManager } from "@/websdk/NonceManager"
import { isGaslessTxType, isSolanaBase58 } from "@/websdk/GCRGeneration"
import { personalMessagePreimage } from "@/websdk/utils/personalMessage"
import {
    TX_SIGNATURE_DOMAIN,
    isTransactionSignaturePreimage,
    txSignaturePreimage,
} from "@/websdk/utils/txSignaturePreimage"
import { SubDemPrecisionError } from "@/denomination"
import type { AtomicWorkPayload } from "@/types"
import type { SigningAlgorithm } from "@/types"

/**
 * Offline edges of the websdk transaction surface. Every case drives an
 * exported function with an in-process stub; nothing dials a node.
 */

const MNEMONIC =
    "test test test test test test test test test test test junk"
const ADDR = "0x" + "aa".repeat(32)
const TO = "0x" + "ab".repeat(32)
const OTHER = "0x" + "cd".repeat(32)
const HASH = "ef".repeat(32)

const WORK_ATTEMPT = {
    type: "work-attempt" as const,
    workId: "w1",
    attemptId: "a1",
    canonicalBytesHash: "h1",
}

function gate<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

/** One event-loop turn, so queued nonce reservations have entered their fetch. */
function tick(): Promise<void> {
    return new Promise(resolve => setImmediate(resolve))
}

function text(bytes: Uint8Array): string {
    return new TextDecoder().decode(bytes)
}

type ForkOpts = {
    postFork?: boolean
    signatureDomain?: boolean
    chainId?: number
    block?: number
    confirmedNonce?: number
}

function installNode(demos: Demos, opts: ForkOpts = {}): string[] {
    const calls: string[] = []
    const forks: Record<string, { activated: boolean }> = {
        osDenomination: { activated: opts.postFork ?? true },
    }
    if (opts.signatureDomain) {
        forks.signatureDomain = { activated: true }
    }
    ;(demos as any).nodeCall = async (message: string) => {
        calls.push(message)
        if (message === "getNetworkInfo") {
            return { chainId: opts.chainId ?? 1, forks }
        }
        if (message === "getLastBlockNumber") return opts.block ?? 100
        if (message === "getAddressNonce") return opts.confirmedNonce ?? 4
        return null
    }
    ;(demos as any)._getNetworkParametersCached = async () => null
    return calls
}

async function connected(opts?: ForkOpts) {
    const demos = new Demos()
    const calls = installNode(demos, opts)
    await demos.connectWallet(MNEMONIC, { algorithm: "ed25519" })
    return { demos, calls }
}

function nativeSend(tx: { content: any }) {
    const args = tx.content.data[1].args as [string, number | string]
    const credit = (tx.content.gcr_edits as any[]).find(
        edit => edit.type === "balance" && edit.operation === "add",
    )
    return { args, credit: credit.account as string }
}

describe("NonceManager edge cases", () => {
    it("hands concurrent reservations out in call order from one seed", async () => {
        const manager = new NonceManager()
        let fetches = 0
        const results = await Promise.all(
            Array.from({ length: 32 }, () =>
                manager.reserve(ADDR, async () => {
                    fetches++
                    return 100
                }),
            ),
        )

        expect(results).toEqual(Array.from({ length: 32 }, (_, i) => 100 + i))
        expect(fetches).toBe(1)
        expect(manager.peek(ADDR)).toBe(132)
    })

    it("fetches different addresses at the same time", async () => {
        const manager = new NonceManager()
        const first = gate<number>()
        const second = gate<number>()
        let started = 0
        const a = manager.reserve("a", async () => {
            started++
            return first.promise
        })
        const b = manager.reserve("b", async () => {
            started++
            return second.promise
        })

        await tick()
        expect(started).toBe(2)
        first.resolve(1)
        second.resolve(5)
        expect(await a).toBe(1)
        expect(await b).toBe(5)
        expect(manager.peek("a")).toBe(2)
        expect(manager.peek("b")).toBe(6)
    })

    it("does not start a second fetch for an address until the first settles", async () => {
        const manager = new NonceManager()
        const held = gate<number>()
        let started = 0
        const first = manager.reserve(ADDR, async () => {
            started++
            return held.promise
        })
        const second = manager.reserve(ADDR, async () => {
            started++
            return 99
        })

        await tick()
        expect(started).toBe(1)
        held.resolve(10)
        expect(await first).toBe(10)
        expect(await second).toBe(11)
        expect(started).toBe(1)
    })

    it("fetches the seed again when reset lands during the fetch, and caches what survives (#294)", async () => {
        const manager = new NonceManager()
        const held = gate<number>()
        let fetches = 0
        const first = manager.reserve(ADDR, () => (++fetches === 1 ? held.promise : Promise.resolve(7)))
        const second = manager.reserve(ADDR, async () => 40)

        await tick()
        manager.reset(ADDR)
        held.resolve(5)

        expect(await first).toBe(7)
        expect(fetches).toBe(2)
        // The queued reservation counts on from the cached seed instead of
        // fetching one of its own that could repeat the first.
        expect(await second).toBe(8)
        expect(manager.peek(ADDR)).toBe(9)
    })

    it("does not let a rejected seed stall the reservation queued behind it", async () => {
        const manager = new NonceManager()
        const held = gate<number>()
        const first = manager.reserve(ADDR, () => held.promise)
        const second = manager.reserve(ADDR, async () => 8)
        const failure = expect(first).rejects.toThrow("transient")

        await tick()
        held.reject(new Error("transient"))
        await failure
        expect(await second).toBe(8)
        expect(manager.peek(ADDR)).toBe(9)
    })

    it("fetches every in-flight seed again on resetAll", async () => {
        const manager = new NonceManager()
        const a = gate<number>()
        const b = gate<number>()
        const fetches = { a: 0, b: 0 }
        const first = manager.reserve("a", () => (++fetches.a === 1 ? a.promise : Promise.resolve(11)))
        const second = manager.reserve("b", () => (++fetches.b === 1 ? b.promise : Promise.resolve(22)))

        await tick()
        manager.resetAll()
        a.resolve(1)
        b.resolve(2)

        expect(await first).toBe(11)
        expect(await second).toBe(22)
        expect(fetches).toEqual({ a: 2, b: 2 })
        expect(manager.peek("a")).toBe(12)
        expect(manager.peek("b")).toBe(23)
        expect(await manager.reserve("a", async () => 8)).toBe(12)
        expect(await manager.reserve("b", async () => 9)).toBe(23)
    })

    it("clears a seed() that never reserved", async () => {
        const manager = new NonceManager()
        manager.seed("seeded", 4)
        manager.resetAll()

        expect(manager.peek("seeded")).toBeUndefined()
        let fetches = 0
        expect(
            await manager.reserve("seeded", async () => {
                fetches++
                return 6
            }),
        ).toBe(6)
        expect(fetches).toBe(1)
    })

    it("keys addresses by the exact string and resets one without the other", async () => {
        const manager = new NonceManager()

        expect(await manager.reserve("Ab", async () => 1)).toBe(1)
        expect(await manager.reserve("ab", async () => 9)).toBe(9)
        expect(await manager.reserve("", async () => 3)).toBe(3)
        expect(manager.peek("Ab")).toBe(2)
        expect(manager.peek("ab")).toBe(10)
        expect(manager.peek("")).toBe(4)

        expect(() => manager.reset("never-seen")).not.toThrow()
        manager.reset("Ab")
        expect(manager.peek("Ab")).toBeUndefined()
        expect(manager.peek("ab")).toBe(10)
        expect(await manager.reserve("Ab", async () => 20)).toBe(20)
    })

    it("keeps a good seed when a later seed() is rejected", () => {
        const manager = new NonceManager()
        manager.seed(ADDR, 0)
        expect(manager.peek(ADDR)).toBe(0)

        manager.seed(ADDR, Number.MAX_SAFE_INTEGER - 1)
        for (const bad of [NaN, -1, 1.5, Infinity, -Infinity]) {
            expect(() => manager.seed(ADDR, bad)).toThrow(/Invalid nonce/)
        }
        expect(() => manager.seed(ADDR, "1" as unknown as number)).toThrow(
            /Invalid nonce/,
        )
        expect(manager.peek(ADDR)).toBe(Number.MAX_SAFE_INTEGER - 1)
    })

    it("accepts 0 and -0 as the first nonce and advances to 1", async () => {
        const manager = new NonceManager()
        manager.seed(ADDR, -0)

        const handed = await manager.reserve(ADDR, async () => {
            throw new Error("seeded addresses must not fetch")
        })

        expect(handed === 0).toBe(true)
        expect(manager.peek(ADDR)).toBe(1)
    })

    it("can no longer tell successive nonces apart past the safe integer", async () => {
        const manager = new NonceManager()
        manager.seed(ADDR, Number.MAX_SAFE_INTEGER)

        expect(await manager.reserve(ADDR, async () => 0)).toBe(
            Number.MAX_SAFE_INTEGER,
        )
        const first = await manager.reserve(ADDR, async () => 0)
        const second = await manager.reserve(ADDR, async () => 0)

        expect(first).toBe(Number.MAX_SAFE_INTEGER + 1)
        expect(second).toBe(first)
    })

    it("keeps a seed() that arrives during the first fetch, with or without a reset", async () => {
        const seeded = new NonceManager()
        const held = gate<number>()
        let fetches = 0
        const inflight = seeded.reserve(ADDR, () => {
            fetches++
            return held.promise
        })
        await tick()
        seeded.seed(ADDR, 50)
        held.resolve(3)

        expect(await inflight).toBe(50)
        expect(seeded.peek(ADDR)).toBe(51)
        expect(fetches).toBe(1)

        const resetThenSeeded = new NonceManager()
        const paused = gate<number>()
        const fetching = resetThenSeeded.reserve(ADDR, () => paused.promise)
        await tick()
        resetThenSeeded.reset(ADDR)
        resetThenSeeded.seed(ADDR, 50)
        paused.resolve(3)

        expect(await fetching).toBe(50)
        expect(await resetThenSeeded.reserve(ADDR, async () => 1)).toBe(51)
    })

    it("fetches again when a seed() is followed by a reset() during the first fetch", async () => {
        const manager = new NonceManager()
        const first = gate<number>()
        const answers = [first.promise, Promise.resolve(9)]
        const fetching = manager.reserve(ADDR, () => answers.shift()!)
        await tick()
        manager.seed(ADDR, 50)
        manager.reset(ADDR)
        first.resolve(3)

        expect(await fetching).toBe(9)
        expect(manager.peek(ADDR)).toBe(10)
    })

    it("gives up when every first fetch is outlived by a reset()", async () => {
        const manager = new NonceManager()
        let fetches = 0
        const failed = manager.reserve(ADDR, async () => {
            fetches++
            manager.reset(ADDR)
            return 3
        })

        await expect(failed).rejects.toThrow(/reset during each of 8 fetches/)
        expect(fetches).toBe(8)
        expect(await manager.reserve(ADDR, async () => 4)).toBe(4)
    })

    it("sequences mixed addresses in submission order", async () => {
        const manager = new NonceManager()
        const plan = ["a", "b", "a", "a", "b"]
        const results = await Promise.all(
            plan.map(address =>
                manager.reserve(address, async () => (address === "a" ? 1 : 10)),
            ),
        )

        expect(results).toEqual([1, 10, 2, 3, 11])
    })
})

describe("txSignaturePreimage canonical bytes", () => {
    it("ignores the chain id while the fork is inactive", () => {
        const bare = new TextEncoder().encode(HASH)
        for (const chainId of [0, 1, 999, -1, Number.NaN]) {
            expect(txSignaturePreimage(HASH, chainId, false)).toEqual(bare)
        }
        expect(text(txSignaturePreimage(HASH, 1, false))).toBe(HASH)
        expect(text(txSignaturePreimage(HASH, 1, false))).not.toContain(
            TX_SIGNATURE_DOMAIN,
        )
    })

    it("formats demos-tx:v1:<chainId>:<hash> with an unpadded chain id", () => {
        const mixed = "aB".repeat(32)
        expect(TX_SIGNATURE_DOMAIN).toBe("demos-tx:v1:")
        expect(text(txSignaturePreimage(HASH, 0, true))).toBe(
            `${TX_SIGNATURE_DOMAIN}0:${HASH}`,
        )
        expect(text(txSignaturePreimage(HASH, 7, true))).toBe(
            `${TX_SIGNATURE_DOMAIN}7:${HASH}`,
        )
        expect(text(txSignaturePreimage(HASH, 10, true))).toBe(
            `${TX_SIGNATURE_DOMAIN}10:${HASH}`,
        )
        expect(text(txSignaturePreimage(mixed, 4, true))).toBe(
            `${TX_SIGNATURE_DOMAIN}4:${mixed}`,
        )
        expect(txSignaturePreimage(HASH, 7, true)).toEqual(
            txSignaturePreimage(HASH, 7, true),
        )
    })

    it("interpolates a non-numeric chain id into bytes the classifier rejects", () => {
        for (const chainId of [-1, Number.NaN, 1.5]) {
            const bytes = txSignaturePreimage(HASH, chainId, true)
            expect(text(bytes)).toBe(`${TX_SIGNATURE_DOMAIN}${chainId}:${HASH}`)
            expect(isTransactionSignaturePreimage(bytes)).toBe(false)
        }
    })

    it("recognises the bytes a transaction signature covers, and only those", () => {
        const mixed = "aB".repeat(32)
        const accepted = [
            new TextEncoder().encode(HASH),
            new TextEncoder().encode(HASH.toUpperCase()),
            new TextEncoder().encode(mixed),
            txSignaturePreimage(HASH, 0, true),
            txSignaturePreimage(HASH, 7, true),
            txSignaturePreimage(mixed, 7, true),
            new TextEncoder().encode(`${TX_SIGNATURE_DOMAIN}07:${HASH}`),
        ]
        for (const bytes of accepted) {
            expect(isTransactionSignaturePreimage(bytes)).toBe(true)
        }

        const rejected = [
            "",
            HASH.slice(0, 63),
            HASH + "a",
            `0x${HASH}`,
            ` ${HASH}`,
            `${HASH} `,
            `${TX_SIGNATURE_DOMAIN}${HASH}`,
            `${TX_SIGNATURE_DOMAIN}:${HASH}`,
            `demos-tx:v2:1:${HASH}`,
            `DEMOS-tx:v1:1:${HASH}`,
            `${TX_SIGNATURE_DOMAIN}1:${HASH} `,
            `login:${HASH}`,
            `${TX_SIGNATURE_DOMAIN}-1:${HASH}`,
        ]
        for (const value of rejected) {
            expect(
                isTransactionSignaturePreimage(new TextEncoder().encode(value)),
            ).toBe(false)
        }
        expect(
            isTransactionSignaturePreimage(Uint8Array.from([0xff, 0xfe])),
        ).toBe(false)
    })

    it("does not treat a personal-message preimage as a transaction preimage", () => {
        const domainForm = `${TX_SIGNATURE_DOMAIN}7:${HASH}`
        for (const message of [HASH, domainForm, "hello"]) {
            expect(
                isTransactionSignaturePreimage(personalMessagePreimage(message)),
            ).toBe(false)
        }
        expect(
            isTransactionSignaturePreimage(txSignaturePreimage(HASH, 7, true)),
        ).toBe(true)
    })
})

describe("transaction construction boundaries", () => {
    beforeEach(() => {
        jest.spyOn(console, "log").mockImplementation(() => {})
        jest.spyOn(console, "warn").mockImplementation(() => {})
    })

    afterEach(() => {
        jest.restoreAllMocks()
    })

    it("clones the empty skeleton and only attaches truthy prepare() data", async () => {
        const first = DemosTransactions.empty()
        const second = DemosTransactions.empty()
        expect(first).toEqual(second)
        expect(first).not.toBe(second)
        expect(first.content).not.toBe(second.content)
        first.content.nonce = 9
        expect(DemosTransactions.empty().content.nonce).toBe(0)

        for (const data of [undefined, null, 0, "", false]) {
            const tx = await DemosTransactions.prepare(data)
            expect(tx.content.data).toEqual(["", ""])
            expect(tx.hash).toBe("")
            expect(tx.signature).toBeNull()
        }

        const payload = { n: 1 }
        const prepared = await DemosTransactions.prepare(payload)
        payload.n = 2
        expect(prepared.content.data).toEqual({ n: 2 })
    })

    it("rejects a bad explicit nonce before it mutates the transaction", async () => {
        const { demos } = await connected()
        const tx = DemosTransactions.empty()
        tx.content.nonce = 3
        tx.content.timestamp = 42
        tx.content.to = "not-an-address"

        await expect(demos.sign(tx, { nonce: -1 })).rejects.toThrow(
            /Invalid nonce/,
        )
        await expect(demos.sign(tx, { nonce: 1.5 })).rejects.toThrow(
            /Invalid nonce/,
        )

        expect(tx.content.nonce).toBe(3)
        expect(tx.content.timestamp).toBe(42)
        expect(tx.content.from).toBe("")
    })

    it("writes the nonce and sender before the address check rejects the transaction", async () => {
        const { demos } = await connected()
        const tx = DemosTransactions.empty()
        tx.content.type = "native"
        tx.content.to = "not-an-address"
        tx.content.timestamp = 0
        tx.content.nonce = 3

        await expect(demos.sign(tx, { nonce: 9 })).rejects.toThrow(
            /Invalid To address/,
        )

        expect(tx.content.nonce).toBe(9)
        expect(tx.content.from).toBe(demos.getAddress())
        expect(tx.content.timestamp).toBeGreaterThan(0)
        expect(tx.hash).toBe("")
    })

    it("refuses reflexive types with a different recipient, and storage addresses on the wrong type", async () => {
        const { demos } = await connected()
        const sender = demos.getAddress()

        for (const type of [
            "identity",
            "crosschainOperation",
            "web2Request",
            "nativeBridge",
        ]) {
            const tx = DemosTransactions.empty()
            tx.content.type = type as any
            tx.content.to = OTHER
            tx.content.timestamp = 42
            await expect(demos.sign(tx)).rejects.toThrow(
                "must have the same from and to",
            )
            expect(tx.content.from).toBe(sender)
        }

        const storageOnNative = DemosTransactions.empty()
        storageOnNative.content.type = "native"
        storageOnNative.content.to = "stor-" + "ab".repeat(20)
        await expect(demos.sign(storageOnNative)).rejects.toThrow(
            /Storage address format not allowed/,
        )

        const accountOnStorage = DemosTransactions.empty()
        accountOnStorage.content.type = "storageProgram"
        accountOnStorage.content.to = TO
        await expect(demos.sign(accountOnStorage)).rejects.toThrow(
            /Invalid storage address format/,
        )

        const shortStorage = DemosTransactions.empty()
        shortStorage.content.type = "storageProgram"
        shortStorage.content.to = "stor-" + "ab".repeat(19)
        await expect(demos.sign(shortStorage)).rejects.toThrow(
            /Invalid storage address format/,
        )
    })

    it("signs block height 0 and the last safe integer, and refuses the next integer", async () => {
        for (const block of [0, Number.MAX_SAFE_INTEGER]) {
            const { demos } = await connected({ block })
            const tx = await DemosTransactions.pay(TO, 1n, demos, { nonce: 1 })
            expect(tx.content.reference_block).toBe(block)
        }

        const { demos } = await connected({ block: Number.MAX_SAFE_INTEGER + 1 })
        await expect(
            DemosTransactions.pay(TO, 1n, demos, { nonce: 1 }),
        ).rejects.toThrow(/no valid block height/)
    })

    it("refuses a deprecated sign() whose reference block is not a safe height", async () => {
        const tx = DemosTransactions.empty()
        const keypair = {
            publicKey: new Uint8Array(32),
            privateKey: new Uint8Array(64),
        }
        for (const referenceBlock of [
            -1,
            1.5,
            Number.NaN,
            Number.MAX_SAFE_INTEGER + 1,
            undefined as unknown as number,
        ]) {
            await expect(
                DemosTransactions.sign(tx, keypair as any, {
                    algorithm: "ed25519",
                    referenceBlock,
                }),
            ).rejects.toThrow(/referenceBlock/)
        }
        expect(tx.content.reference_block).toBeUndefined()
        expect(tx.hash).toBe("")
    })

    it("rejects amount and nonce boundaries before any node call", async () => {
        const bare = new Demos()
        await expect(DemosTransactions.pay(TO, 1n, bare)).rejects.toThrow(
            /Wallet not connected/,
        )

        const { demos, calls } = await connected()
        await expect(
            DemosTransactions.pay(TO, 1n, demos, { nonce: -1 }),
        ).rejects.toThrow(/Invalid nonce/)
        await expect(
            DemosTransactions.pay(TO, 1.5, demos, { nonce: 0 }),
        ).rejects.toThrow(/fractional DEM/)
        await expect(
            DemosTransactions.pay(TO, -2, demos, { nonce: 0 }),
        ).rejects.toThrow(/non-negative finite/)
        await expect(
            DemosTransactions.pay(TO, Number.NaN, demos, { nonce: 0 }),
        ).rejects.toThrow(/non-negative finite/)
        await expect(
            DemosTransactions.pay(TO, -1n, demos, { nonce: 0 }),
        ).rejects.toThrow(/non-negative/)
        expect(calls).toEqual([])
    })

    it("still rejects sub-DEM precision on a pre-fork node when the nonce is explicit", async () => {
        const { demos } = await connected({ postFork: false })
        await expect(
            DemosTransactions.pay(TO, 1n, demos, { nonce: 0 }),
        ).rejects.toBeInstanceOf(SubDemPrecisionError)
    })

    it("puts whole DEM on the pre-fork wire and decimal OS on the post-fork wire", async () => {
        const pre = await connected({ postFork: false })
        const legacy = await DemosTransactions.pay(TO, 2, pre.demos, {
            nonce: 0,
        })
        expect(legacy.content.amount).toBe(2)
        expect(nativeSend(legacy).args).toEqual([TO, 2])
        expect(nativeSend(legacy).credit).toBe(TO)
        expect(JSON.stringify(legacy.content)).toEqual(expect.any(String))

        const post = await connected({ postFork: true })
        const modern = await DemosTransactions.pay(TO, 2_500_000_000n, post.demos, {
            nonce: 0,
        })
        expect(modern.content.amount).toBe("2500000000")
        expect(nativeSend(modern).args).toEqual([TO, "2500000000"])

        const oneOs = await DemosTransactions.pay(TO, 1n, post.demos, {
            nonce: 1,
        })
        expect(oneOs.content.amount).toBe("1")
        expect(nativeSend(oneOs).args[1]).toBe("1")
        expect(oneOs.hash).toMatch(/^[0-9a-f]{64}$/)
        expect(oneOs.signature?.type).toBe("ed25519")
    })

    it("prefixes a bare recipient on content.to and leaves the credit account as passed", async () => {
        const { demos } = await connected()
        const bare = "ab".repeat(32)
        const tx = await DemosTransactions.pay(bare, 1n, demos, { nonce: 1 })

        expect(tx.content.to).toBe("0x" + bare)
        // The send args keep the caller's spelling. The credit edit is
        // prefixed afterwards, so the signed payload and the edit disagree.
        expect(nativeSend(tx).args[0]).toBe(bare)
        expect(nativeSend(tx).credit).toBe("0x" + bare)

        const upper = "0x" + "cd".repeat(32).toUpperCase()
        const cased = await DemosTransactions.pay(upper, 1n, demos, { nonce: 2 })
        expect(cased.content.to).toBe(upper)
        expect(nativeSend(cased).credit).toBe(upper)
    })

    it("repeats the confirmed nonce until auto-nonce is on", async () => {
        const plain = await connected({ confirmedNonce: 4 })
        const first = await DemosTransactions.pay(TO, 1n, plain.demos)
        const second = await DemosTransactions.pay(TO, 1n, plain.demos)
        expect(first.content.nonce).toBe(5)
        expect(second.content.nonce).toBe(5)
        expect(plain.calls.filter(call => call === "getAddressNonce")).toHaveLength(
            2,
        )

        const sequenced = await connected({ confirmedNonce: 4 })
        sequenced.demos.enableAutoNonce()
        const [left, right] = await Promise.all([
            DemosTransactions.pay(TO, 1n, sequenced.demos),
            DemosTransactions.pay(TO, 1n, sequenced.demos),
        ])
        expect([left.content.nonce, right.content.nonce].sort()).toEqual([5, 6])
        expect(
            sequenced.calls.filter(call => call === "getAddressNonce"),
        ).toHaveLength(1)

        sequenced.demos.resetNonce(sequenced.demos.getAddress())
        const again = await DemosTransactions.pay(TO, 1n, sequenced.demos)
        expect(again.content.nonce).toBe(5)
        expect(
            sequenced.calls.filter(call => call === "getAddressNonce"),
        ).toHaveLength(2)
    })

    it("signs the domain preimage only after signatureDomain is active", async () => {
        async function signedBytes(opts: ForkOpts) {
            const { demos } = await connected(opts)
            const seen: Uint8Array[] = []
            const real = demos.crypto.sign.bind(demos.crypto)
            jest.spyOn(demos.crypto, "sign").mockImplementation(
                async (algorithm: SigningAlgorithm, data: Uint8Array) => {
                    seen.push(data)
                    return real(algorithm, data)
                },
            )
            const tx = await DemosTransactions.pay(TO, 1n, demos, { nonce: 2 })
            return { tx, bytes: seen[0] }
        }

        const legacy = await signedBytes({ postFork: true, chainId: 7 })
        expect(text(legacy.bytes)).toBe(legacy.tx.hash)

        const bound = await signedBytes({
            postFork: true,
            signatureDomain: true,
            chainId: 7,
        })
        expect(text(bound.bytes)).toBe(
            `${TX_SIGNATURE_DOMAIN}7:${bound.tx.hash}`,
        )
    })

    it("transfer() builds the same native payload as pay()", async () => {
        const { demos } = await connected()
        const paid = await DemosTransactions.pay(TO, 3n, demos, { nonce: 4 })
        const transferred = await DemosTransactions.transfer(TO, 3n, demos, {
            nonce: 4,
        })

        expect(transferred.content.type).toBe("native")
        expect(transferred.content.nonce).toBe(paid.content.nonce)
        expect(transferred.content.amount).toBe(paid.content.amount)
        expect(transferred.content.data).toEqual(paid.content.data)
    })

    it("rejects a network-upgrade proposal that would sign as an empty change", async () => {
        const { demos, calls } = await connected()
        const base = {
            proposalId: "prop-1",
            proposedParameters: { networkFee: 2 },
            rationale: "",
            effectiveAtBlock: 0,
        }

        await expect(
            DemosTransactions.proposeNetworkUpgrade(
                { ...base, proposalId: "   " },
                demos,
            ),
        ).rejects.toThrow(/proposalId/)
        await expect(
            DemosTransactions.proposeNetworkUpgrade(
                { ...base, rationale: null as unknown as string },
                demos,
            ),
        ).rejects.toThrow(/rationale/)
        await expect(
            DemosTransactions.proposeNetworkUpgrade(
                { ...base, effectiveAtBlock: -1 },
                demos,
            ),
        ).rejects.toThrow(/effectiveAtBlock/)
        await expect(
            DemosTransactions.proposeNetworkUpgrade(
                { ...base, effectiveAtBlock: 1.5 },
                demos,
            ),
        ).rejects.toThrow(/effectiveAtBlock/)
        await expect(
            DemosTransactions.proposeNetworkUpgrade(
                { ...base, proposedParameters: [] as any },
                demos,
            ),
        ).rejects.toThrow(/plain object/)
        await expect(
            DemosTransactions.proposeNetworkUpgrade(
                { ...base, proposedParameters: { networkFee: undefined } },
                demos,
            ),
        ).rejects.toThrow(/at least one defined value/)
        expect(calls).toEqual([])
    })

    it("signs the trimmed proposal id and drops undefined parameter keys", async () => {
        const { demos } = await connected()
        const tx = await DemosTransactions.proposeNetworkUpgrade(
            {
                proposalId: "  abc  ",
                proposedParameters: { networkFee: 2, rpcFee: undefined },
                rationale: "",
                effectiveAtBlock: -0,
            },
            demos,
            { nonce: 3 },
        )
        const body = (tx.content.data as [string, any])[1]

        expect(tx.content.type).toBe("networkUpgrade")
        expect(tx.content.nonce).toBe(3)
        expect(body).toEqual({
            proposalId: "abc",
            proposedParameters: { networkFee: 2 },
            rationale: "",
            effectiveAtBlock: 0,
        })
        expect(
            tx.content.gcr_edits.some(
                (edit: any) =>
                    edit.type === "networkUpgrade" && edit.proposalId === "abc",
            ),
        ).toBe(true)
    })

    it("rejects a non-boolean upgrade vote and signs an explicit rejection", async () => {
        const { demos, calls } = await connected()
        for (const approve of [0, 1, "true", null] as unknown as boolean[]) {
            await expect(
                DemosTransactions.voteOnUpgrade("prop", approve, demos),
            ).rejects.toThrow(/approve must be a boolean/)
        }
        await expect(
            DemosTransactions.voteOnUpgrade("   ", true, demos),
        ).rejects.toThrow(/proposalId/)
        expect(calls).toEqual([])

        const tx = await DemosTransactions.voteOnUpgrade(
            "  prop  ",
            false,
            demos,
            { nonce: 6 },
        )
        expect(tx.content.type).toBe("networkUpgradeVote")
        expect(tx.content.nonce).toBe(6)
        expect((tx.content.data as [string, any])[1]).toEqual({
            proposalId: "prop",
            approve: false,
        })
    })

    it("builds a self-directed hash update and a base64 storage payload", async () => {
        const { demos, calls } = await connected()
        await expect(
            DemosTransactions.createL2PSHashUpdate("", HASH, 1, demos),
        ).rejects.toThrow(/L2PS UID/)
        await expect(
            DemosTransactions.createL2PSHashUpdate("net", "", 1, demos),
        ).rejects.toThrow(/Consolidated hash/)
        await expect(
            DemosTransactions.createL2PSHashUpdate("net", HASH, -1, demos),
        ).rejects.toThrow(/non-negative/)
        expect(calls).toEqual([])

        const update = await DemosTransactions.createL2PSHashUpdate(
            "net",
            HASH,
            0,
            demos,
            { nonce: 1 },
        )
        expect(update.content.type).toBe("l2ps_hash_update")
        expect(update.content.to).toBe(update.content.from)
        expect(update.content.nonce).toBe(1)
        expect(update.content.amount).toBe("0")
        expect((update.content.data as [string, any])[1]).toMatchObject({
            l2ps_uid: "net",
            consolidated_hash: HASH,
            transaction_count: 0,
        })

        const stored = await DemosTransactions.store(
            Uint8Array.from([0xff]),
            demos,
            { nonce: 2 },
        )
        expect(stored.content.type).toBe("storage")
        expect(stored.content.to).toBe(demos.getAddress())
        expect(stored.content.amount).toBe("0")
        expect((stored.content.data as [string, { bytes: string }])[1].bytes).toBe(
            Buffer.from([0xff]).toString("base64"),
        )

        const empty = await DemosTransactions.store(new Uint8Array(), demos, {
            nonce: 3,
        })
        expect((empty.content.data as [string, { bytes: string }])[1].bytes).toBe(
            "",
        )
    })

    it("refuses an atomic work whose transfer cannot be a balance credit", async () => {
        const { demos } = await connected({ postFork: true })
        const base = {
            intent: { profile: "p" },
            edits: [WORK_ATTEMPT],
        }

        await expect(
            DemosTransactions.atomicWork(
                {
                    ...base,
                    transfers: [{ to: 1 as unknown as string, amount: "1" }],
                } as AtomicWorkPayload,
                demos,
            ),
        ).rejects.toThrow(/32-byte hex address/)
        await expect(
            DemosTransactions.atomicWork(
                { ...base, transfers: [{ to: TO, amount: "0" }] },
                demos,
            ),
        ).rejects.toThrow(/positive integer/)
        await expect(
            DemosTransactions.atomicWork(
                { ...base, transfers: [{ to: TO, amount: "01" }] },
                demos,
            ),
        ).rejects.toThrow(/positive integer/)
        await expect(
            DemosTransactions.atomicWork(
                { ...base, transfers: "nope" as any },
                demos,
            ),
        ).rejects.toThrow(/transfers must be an array/)
    })

    it("classifies gasless types and Solana base58 at the same bounds the builders use", () => {
        expect(isGaslessTxType("identity")).toBe(true)
        expect(isGaslessTxType("d402_payment")).toBe(true)
        expect(isGaslessTxType("native")).toBe(false)
        expect(isGaslessTxType("native", true)).toBe(false)
        expect(isGaslessTxType("validatorStake")).toBe(false)
        for (const type of [
            "validatorStake",
            "validatorUnstake",
            "validatorExit",
            "validatorChallenge",
        ]) {
            expect(isGaslessTxType(type, true)).toBe(true)
            expect(isGaslessTxType(type, false)).toBe(false)
        }

        expect(isSolanaBase58("1".repeat(32))).toBe(true)
        expect(isSolanaBase58("1".repeat(88))).toBe(true)
        expect(isSolanaBase58("1".repeat(31))).toBe(false)
        expect(isSolanaBase58("1".repeat(89))).toBe(false)
        for (const char of ["0", "O", "I", "l"]) {
            expect(isSolanaBase58(char.repeat(32))).toBe(false)
        }
        expect(isSolanaBase58("")).toBe(false)
        expect(isSolanaBase58(null)).toBe(false)
        expect(isSolanaBase58(undefined)).toBe(false)
        expect(isSolanaBase58(1)).toBe(false)
    })
})
