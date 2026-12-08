/**
 * RFC-001 reference ledger: reserved / in-flight / confirmed / expired.
 *
 * Offline spike. One instance is one nonce domain (one L1 address, or one
 * L2PS subnet key). It does not import the SDK and it does not touch a node.
 * The production NonceManager is unchanged; this is the behavior Phase 1–3
 * have to meet. See docs/rfcs/rfc-001-nonce-lost-ack-recovery.md.
 */

type NoncePhase = "reserved" | "in-flight" | "confirmed" | "expired"

type LookupStatus = "mempool" | "included" | "failed" | "absent"

interface NonceRecord {
    nonce: number
    phase: NoncePhase
    txHash?: string
}

interface ReconcileResult {
    decision: "keep" | "rebroadcast-same"
    txHash: string
}

class ReferenceNonceLedger {
    private floor: number
    private readonly records = new Map<number, NonceRecord>()
    private tail: Promise<void> = Promise.resolve()
    private resetFlight: Promise<number> | null = null

    constructor(
        private readonly fetchConfirmed: () => Promise<number>,
        floor = 0,
    ) {
        if (!Number.isInteger(floor) || floor < 0) {
            throw new Error(`invalid floor ${floor}`)
        }
        this.floor = floor
    }

    phase(nonce: number): NoncePhase | undefined {
        return this.records.get(nonce)?.phase
    }

    /** One shared floor read per overlapping reset cohort. */
    async reset(): Promise<void> {
        const flight = this.sharedFloorRead()
        const confirmed = await flight
        await this.exclusive(async () => {
            this.applyFloor(confirmed)
            if (this.resetFlight === flight) this.resetFlight = null
        })
    }

    async reserve(): Promise<number> {
        return this.exclusive(async () => {
            if (this.resetFlight) {
                try {
                    // The reset() caller observes a failed read. Allocation
                    // continues from the last applied floor.
                    this.applyFloor(await this.resetFlight)
                } catch {
                    // floor unchanged
                }
            }
            const nonce = this.nextNonce()
            this.records.set(nonce, { nonce, phase: "reserved" })
            return nonce
        })
    }

    async markInFlight(nonce: number, txHash: string): Promise<void> {
        if (!txHash) throw new Error("tx hash required")
        await this.exclusive(async () => {
            const rec = this.require(nonce)
            if (rec.phase !== "reserved") {
                throw new Error(
                    `nonce ${nonce} is ${rec.phase}; refusing to bind a new hash`,
                )
            }
            rec.phase = "in-flight"
            rec.txHash = txHash
        })
    }

    /**
     * Lost-ack / timeout gate. Looks up the bound hash and does not sign.
     * Absence stays in-flight so the caller can rebroadcast those same bytes.
     */
    async reconcile(
        nonce: number,
        lookup: (txHash: string) => Promise<LookupStatus>,
    ): Promise<ReconcileResult> {
        return this.exclusive(async () => {
            const rec = this.require(nonce)
            if (rec.phase !== "in-flight" || !rec.txHash) {
                throw new Error(
                    `nonce ${nonce} is ${rec.phase}; lost-ack recovery requires an in-flight tx hash`,
                )
            }
            const status = await lookup(rec.txHash)
            if (status === "included" || status === "failed") {
                rec.phase = "confirmed"
                if (rec.nonce > this.floor) this.floor = rec.nonce
                return { decision: "keep", txHash: rec.txHash }
            }
            if (status === "mempool") {
                return { decision: "keep", txHash: rec.txHash }
            }
            if (status === "absent") {
                return { decision: "rebroadcast-same", txHash: rec.txHash }
            }
            throw new Error(`unknown lookup status ${status}`)
        })
    }

    /**
     * Hard rejection of a reservation the chain did not accept.
     * The highest live nonce is deleted. A nonce under a live successor expires.
     */
    async release(nonce: number): Promise<void> {
        await this.exclusive(async () => {
            const rec = this.require(nonce)
            if (rec.phase !== "reserved") {
                throw new Error(
                    `hard rejection rollback requires a reserved nonce, got ${rec.phase}`,
                )
            }
            const higherLive = [...this.records.values()].some(
                other => other.nonce > nonce && other.phase !== "expired",
            )
            if (higherLive) {
                rec.phase = "expired"
                return
            }
            this.records.delete(nonce)
        })
    }

    private sharedFloorRead(): Promise<number> {
        if (this.resetFlight) return this.resetFlight
        let flight!: Promise<number>
        flight = this.fetchConfirmed().then(
            value => value,
            err => {
                if (this.resetFlight === flight) this.resetFlight = null
                throw err
            },
        )
        this.resetFlight = flight
        return flight
    }

    private applyFloor(confirmed: number): void {
        if (!Number.isInteger(confirmed) || confirmed < 0) {
            throw new Error(`invalid confirmed nonce ${confirmed}`)
        }
        if (confirmed < this.floor) {
            throw new Error(
                `confirmed nonce regressed from ${this.floor} to ${confirmed}`,
            )
        }
        this.floor = confirmed
        for (const rec of this.records.values()) {
            if (rec.nonce > confirmed) continue
            if (rec.phase === "reserved") rec.phase = "expired"
            else if (rec.phase === "in-flight") rec.phase = "confirmed"
        }
    }

    private nextNonce(): number {
        let nonce = this.floor + 1
        for (const rec of this.records.values()) {
            if (rec.phase === "expired") continue
            if (rec.nonce >= nonce) nonce = rec.nonce + 1
        }
        return nonce
    }

    private require(nonce: number): NonceRecord {
        const rec = this.records.get(nonce)
        if (!rec) throw new Error(`unknown nonce ${nonce}`)
        return rec
    }

    private exclusive<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.tail.then(fn, fn)
        this.tail = run.then(
            () => undefined,
            () => undefined,
        )
        return run
    }
}

class FakeChain {
    balance: number
    readonly trace: string[]
    private readonly txs = new Map<
        string,
        { nonce: number; amount: number; presence: Exclude<LookupStatus, "absent"> }
    >()

    constructor(balance: number, trace: string[]) {
        this.balance = balance
        this.trace = trace
    }

    /** Idempotent: a rebroadcast of the same hash does not debit twice. */
    accept(txHash: string, nonce: number, amount: number): void {
        this.trace.push(`accept ${txHash}`)
        if (this.txs.has(txHash)) return
        if (amount > this.balance) throw new Error("insufficient funds")
        this.balance -= amount
        this.txs.set(txHash, { nonce, amount, presence: "mempool" })
    }

    markIncluded(txHash: string): void {
        const tx = this.txs.get(txHash)
        if (!tx) throw new Error(`cannot include unknown ${txHash}`)
        tx.presence = "included"
    }

    lookup(txHash: string): LookupStatus {
        this.trace.push(`lookup ${txHash}`)
        return this.txs.get(txHash)?.presence ?? "absent"
    }
}

class RecoveringSender {
    signatures = 0
    private readonly amounts = new Map<number, number>()

    constructor(
        private readonly ledger: ReferenceNonceLedger,
        private readonly chain: FakeChain,
    ) {}

    /** Sign, bind the hash, optionally deliver, then lose the ack. */
    async submit(amount: number, deliver: boolean): Promise<never> {
        const nonce = await this.ledger.reserve()
        const txHash = this.sign(nonce, amount)
        await this.ledger.markInFlight(nonce, txHash)
        if (deliver) this.chain.accept(txHash, nonce, amount)
        const error = new Error(`lost ack for ${txHash}`) as Error & {
            nonce: number
            txHash: string
        }
        error.nonce = nonce
        error.txHash = txHash
        throw error
    }

    /**
     * Signing is legal only while the nonce is still reserved. An in-flight
     * or confirmed nonce is a spend that already has a hash.
     */
    sign(nonce: number, amount: number): string {
        const phase = this.ledger.phase(nonce)
        if (phase !== "reserved") {
            throw new Error(
                `refusing to re-sign nonce ${nonce} while ${phase}; look up the original tx hash first`,
            )
        }
        this.signatures += 1
        this.amounts.set(nonce, amount)
        const txHash = `h-${nonce}-${amount}-sig${this.signatures}`
        this.chain.trace.push(`sign ${txHash}`)
        return txHash
    }

    async recover(nonce: number): Promise<ReconcileResult> {
        const outcome = await this.ledger.reconcile(nonce, async hash =>
            this.chain.lookup(hash),
        )
        if (outcome.decision === "rebroadcast-same") {
            const amount = this.amounts.get(nonce)
            if (amount === undefined) throw new Error(`no payload for nonce ${nonce}`)
            this.chain.accept(outcome.txHash, nonce, amount)
        }
        return outcome
    }
}

function lostAck(error: unknown): { nonce: number; txHash: string } {
    const err = error as { nonce?: number; txHash?: string; message?: string }
    if (typeof err.nonce !== "number" || typeof err.txHash !== "string") {
        throw error
    }
    return { nonce: err.nonce, txHash: err.txHash }
}

describe("RFC-001 unified nonce and lost-ack recovery", () => {
    it("concurrent reserves during a reset never share a nonce, and overlapping resets read the chain once", async () => {
        const waiters: Array<(nonce: number) => void> = []
        let reads = 0
        const fetchConfirmed = () => {
            reads += 1
            return new Promise<number>(resolve => {
                waiters.push(resolve)
            })
        }
        const publish = (nonce: number) => {
            const cohort = waiters.splice(0, waiters.length)
            for (const resolve of cohort) resolve(nonce)
        }

        const ledger = new ReferenceNonceLedger(fetchConfirmed, 0)
        expect(await ledger.reserve()).toBe(1)
        expect(await ledger.reserve()).toBe(2)

        const resets = Promise.all([
            ledger.reset(),
            ledger.reset(),
            ledger.reset(),
        ])
        const during = Promise.all(
            Array.from({ length: 8 }, () => ledger.reserve()),
        )
        expect(reads).toBe(1)
        publish(0)
        await resets
        const firstWave = [...(await during)].sort((a, b) => a - b)

        expect(firstWave).toEqual([3, 4, 5, 6, 7, 8, 9, 10])
        expect(new Set(firstWave).size).toBe(8)
        expect(ledger.phase(1)).toBe("reserved")
        expect(ledger.phase(2)).toBe("reserved")
        expect(reads).toBe(1)

        const secondResets = Promise.all([ledger.reset(), ledger.reset()])
        const secondWavePromise = Promise.all(
            Array.from({ length: 5 }, () => ledger.reserve()),
        )
        expect(reads).toBe(2)
        publish(10)
        await secondResets
        const secondWave = [...(await secondWavePromise)].sort((a, b) => a - b)

        expect(secondWave).toEqual([11, 12, 13, 14, 15])
        expect(new Set([...firstWave, ...secondWave]).size).toBe(13)
        for (const nonce of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
            expect(ledger.phase(nonce)).toBe("expired")
        }
        expect(reads).toBe(2)
    })

    it("a lost ack or timeout checks chain and mempool by tx hash before any re-sign", async () => {
        const trace: string[] = []
        const chain = new FakeChain(500, trace)
        const ledger = new ReferenceNonceLedger(async () => 4, 4)
        const sender = new RecoveringSender(ledger, chain)

        const caught = await sender.submit(40, true).then(
            () => {
                throw new Error("submit must lose the ack")
            },
            error => lostAck(error),
        )
        expect(caught.nonce).toBe(5)
        expect(sender.signatures).toBe(1)
        expect(chain.balance).toBe(460)

        const recovered = await sender.recover(caught.nonce)
        expect(recovered).toEqual({ decision: "keep", txHash: caught.txHash })
        expect(trace).toEqual([
            `sign ${caught.txHash}`,
            `accept ${caught.txHash}`,
            `lookup ${caught.txHash}`,
        ])
        expect(sender.signatures).toBe(1)
        expect(chain.balance).toBe(460)
        expect(() => sender.sign(caught.nonce, 40)).toThrow(/re-sign/)
        expect(sender.signatures).toBe(1)
        expect(chain.balance).toBe(460)

        chain.markIncluded(caught.txHash)
        const afterTimeout = await sender.recover(caught.nonce)
        expect(afterTimeout).toEqual({ decision: "keep", txHash: caught.txHash })
        expect(ledger.phase(caught.nonce)).toBe("confirmed")
        expect(sender.signatures).toBe(1)
        expect(await ledger.reserve()).toBe(6)
    })

    it("a lost ack whose hash is absent rebroadcasts the same signature", async () => {
        const trace: string[] = []
        const chain = new FakeChain(500, trace)
        const ledger = new ReferenceNonceLedger(async () => 0, 0)
        const sender = new RecoveringSender(ledger, chain)

        const caught = await sender.submit(40, false).then(
            () => {
                throw new Error("submit must lose the ack")
            },
            error => lostAck(error),
        )
        expect(chain.balance).toBe(500)
        expect(sender.signatures).toBe(1)

        const recovered = await sender.recover(caught.nonce)
        expect(recovered).toEqual({
            decision: "rebroadcast-same",
            txHash: caught.txHash,
        })
        expect(trace).toEqual([
            `sign ${caught.txHash}`,
            `lookup ${caught.txHash}`,
            `accept ${caught.txHash}`,
        ])
        expect(sender.signatures).toBe(1)
        expect(chain.balance).toBe(460)
        expect(ledger.phase(caught.nonce)).toBe("in-flight")

        const second = await sender.recover(caught.nonce)
        expect(second).toEqual({ decision: "keep", txHash: caught.txHash })
        expect(sender.signatures).toBe(1)
        expect(chain.balance).toBe(460)
        expect(() => sender.sign(caught.nonce, 40)).toThrow(/re-sign/)
    })

    it("a hard rejection of the tip reservation rolls it back for reuse", async () => {
        const trace: string[] = []
        const chain = new FakeChain(500, trace)
        const ledger = new ReferenceNonceLedger(async () => 6, 6)
        const sender = new RecoveringSender(ledger, chain)

        const nonce = await ledger.reserve()
        expect(nonce).toBe(7)
        expect(ledger.phase(nonce)).toBe("reserved")

        await ledger.release(nonce)

        expect(ledger.phase(nonce)).toBeUndefined()
        expect(sender.signatures).toBe(0)
        expect(chain.balance).toBe(500)
        expect(trace).toEqual([])
        expect(await ledger.reserve()).toBe(7)
        expect(ledger.phase(7)).toBe("reserved")

        const successor = await ledger.reserve()
        expect(successor).toBe(8)
        await ledger.release(7)
        expect(ledger.phase(7)).toBe("expired")
        expect(await ledger.reserve()).toBe(9)
        expect(chain.balance).toBe(500)
    })
})
