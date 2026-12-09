import { assertValidNonce } from "@/utils"

/**
 * Seed fetches one reservation makes while resets keep landing during them,
 * before it gives up instead of looping for as long as they come.
 */
const MAX_SEED_ATTEMPTS = 8

/**
 * Per-address nonce sequencer for a single Demos client.
 *
 * The node reports an address's nonce lagging inclusion: `getAddressNonce()`
 * returns the last confirmed nonce, not counting transactions already
 * broadcast but not yet included. So two sends fired back-to-back both read
 * the same on-chain value, compute the same nonce, and collide — the node
 * rejects the second one. That is the batch-failure mode apps hit when
 * sending several transactions from the same address at once.
 *
 * NonceManager fixes this on the client: it keeps a local "next nonce" per
 * address, seeded once from the node, then hands out strictly increasing
 * nonces without re-reading the lagging chain value between sends.
 * Reservations are serialized per address so concurrent callers never share
 * a nonce.
 *
 * Boundary: this only sequences sends from THIS client. If the same key
 * signs from another client/device concurrently, the local counter drifts
 * from the chain — call {@link reset} to reseed from the node. Likewise, a
 * reserved nonce is consumed at build time; if that transaction never lands
 * the counter runs ahead of the chain, so callers should {@link reset} the
 * address after a nonce-rejection so the next reservation reseeds.
 *
 * A submission whose acknowledgement was lost stays outstanding
 * ({@link noteUnknown}). The next {@link reserve} repeats that nonce instead
 * of allocating another one, so a retry cannot spend twice while the first
 * copy may still land. {@link release} gives that nonce back after a
 * definitive 4xx refusal, which is the one outcome that proves the node
 * did not accept it.
 */
export class NonceManager {
    /** Next nonce to hand out per address (absent = not yet seeded). */
    private readonly next = new Map<string, number>()
    /** Per-address serialization tail so concurrent reservations don't race. */
    private readonly tail = new Map<string, Promise<unknown>>()
    /**
     * Per-address reset generation. Bumped by {@link reset}/{@link resetAll}
     * so a reservation whose seed fetch straddled a reset does not write its
     * now-stale seed back into `next`.
     */
    private readonly epoch = new Map<string, number>()
    /** Nonces this manager has handed out and not yet accepted or released. */
    private readonly issued = new Map<string, Set<number>>()
    /**
     * Submissions that may already be at the node. {@link reserve} repeats
     * the smallest of these instead of allocating a fresh nonce.
     */
    private readonly unknown = new Map<string, Set<number>>()
    /**
     * Nonces the node refused. Handed out again, ahead of {@link next}, so a
     * refusal does not open a gap.
     */
    private readonly reusable = new Map<string, Set<number>>()

    /**
     * Reserve the next nonce for `address`, serialized against other
     * reservations for the same address. Seeds from `fetchNext` on first use
     * (or after {@link reset}); `fetchNext` must resolve the first usable nonce
     * for the address — the confirmed on-chain nonce plus one
     * (`Demos.getAddressNonce(address) + 1`). Subsequent reservations increment
     * locally, which is what keeps concurrent sends from colliding.
     *
     * While a previous submission's outcome is unknown, this repeats that
     * nonce instead of allocating a new one.
     */
    async reserve(
        address: string,
        fetchNext: () => Promise<number>,
    ): Promise<number> {
        const prior = this.tail.get(address) ?? Promise.resolve()
        const run = prior.then(async () => {
            const outstanding = this.smallest(this.unknown.get(address))
            if (outstanding !== undefined) {
                return outstanding
            }
            const refused = this.takeSmallest(this.reusable.get(address))
            if (refused !== undefined) {
                this.rememberIssued(address, refused)
                const current = this.next.get(address)
                if (current === undefined || current <= refused) {
                    this.next.set(address, refused + 1)
                }
                return refused
            }

            let n = this.next.get(address)
            if (n === undefined) {
                // Seed once. `fetchNext` returns the first usable nonce;
                // validate it so a bad node reply (NaN/negative/fractional)
                // can't poison every later reservation. Subsequent
                // reservations increment locally so rapid sends don't re-read
                // the lagging confirmed nonce.
                //
                // A reset() or seed() that lands during the fetch bumps the
                // epoch, and the fetched value is stale. A seed() left the
                // value to use in `next`; after a reset() nothing is there,
                // so fetch again inside this same reservation. Returning the
                // stale value uncached would let the next caller reserve it
                // too.
                for (let attempt = 1; ; attempt++) {
                    const startEpoch = this.epoch.get(address) ?? 0
                    const fetched = assertValidNonce(await fetchNext())
                    if ((this.epoch.get(address) ?? 0) === startEpoch) {
                        n = fetched
                        break
                    }
                    n = this.next.get(address)
                    if (n !== undefined) break
                    if (attempt >= MAX_SEED_ATTEMPTS) {
                        throw new Error(
                            `Nonce for ${address} was reset during each of ${MAX_SEED_ATTEMPTS} fetches`,
                        )
                    }
                }
            }
            this.next.set(address, n + 1)
            this.rememberIssued(address, n)
            return n
        })
        // Swallow the tail's outcome so one rejected reservation (e.g. a
        // transient getAddressNonce failure during seeding) does not poison
        // every later reservation for this address. The real error still
        // surfaces to this caller via `run`.
        this.tail.set(
            address,
            run.then(
                () => undefined,
                () => undefined,
            ),
        )
        return run
    }

    /**
     * The acknowledgement for `nonce` was lost, or the transport cannot say
     * whether the node accepted it. The next {@link reserve} for `address`
     * repeats `nonce` until {@link accept} or {@link release}.
     *
     * A nonce this manager did not issue is ignored, so an explicit
     * `options.nonce` cannot pin the local counter.
     */
    noteUnknown(address: string, nonce: number): void {
        if (!this.issued.get(address)?.has(nonce)) return
        this.reusable.get(address)?.delete(nonce)
        this.setAdd(this.unknown, address, nonce)
    }

    /**
     * The node refused `nonce` with a definitive 4xx. The nonce was not
     * consumed, so the next {@link reserve} can issue it again.
     */
    release(address: string, nonce: number): void {
        if (!this.issued.get(address)?.delete(nonce)) return
        this.unknown.get(address)?.delete(nonce)
        this.setAdd(this.reusable, address, nonce)
    }

    /**
     * The node accepted `nonce`. It stays consumed: drop any outstanding
     * mark so the counter can move on.
     */
    accept(address: string, nonce: number): void {
        this.issued.get(address)?.delete(nonce)
        this.unknown.get(address)?.delete(nonce)
        this.reusable.get(address)?.delete(nonce)
    }

    /**
     * Drop local state for `address` so the next {@link reserve} reseeds from
     * the node. Call after a broadcast fails with a nonce error, or when
     * another client may have sent from the same address.
     */
    reset(address: string): void {
        this.next.delete(address)
        this.issued.delete(address)
        this.unknown.delete(address)
        this.reusable.delete(address)
        this.epoch.set(address, (this.epoch.get(address) ?? 0) + 1)
    }

    /** Drop local state for every address. */
    resetAll(): void {
        this.next.clear()
        this.issued.clear()
        this.unknown.clear()
        this.reusable.clear()
        // Bump the epoch of every address seen so far (the tail retains them)
        // so any in-flight reservation reseeds instead of writing stale state.
        for (const address of this.tail.keys()) {
            this.epoch.set(address, (this.epoch.get(address) ?? 0) + 1)
        }
    }

    /**
     * Force the next nonce for `address` (advanced use / recovery). The next
     * {@link reserve} returns exactly `nextNonce`, including one already
     * waiting on its first fetch from the node.
     */
    seed(address: string, nextNonce: number): void {
        const valid = assertValidNonce(nextNonce)
        this.issued.delete(address)
        this.unknown.delete(address)
        this.reusable.delete(address)
        this.next.set(address, valid)
        this.epoch.set(address, (this.epoch.get(address) ?? 0) + 1)
    }

    /**
     * The nonce the next {@link reserve} would hand out for `address`, or
     * `undefined` if the address has not been seeded yet.
     */
    peek(address: string): number | undefined {
        return (
            this.smallest(this.unknown.get(address)) ??
            this.smallest(this.reusable.get(address)) ??
            this.next.get(address)
        )
    }

    private rememberIssued(address: string, nonce: number): void {
        this.setAdd(this.issued, address, nonce)
    }

    private setAdd(
        map: Map<string, Set<number>>,
        address: string,
        nonce: number,
    ): void {
        let set = map.get(address)
        if (!set) {
            set = new Set()
            map.set(address, set)
        }
        set.add(nonce)
    }

    private smallest(set: Set<number> | undefined): number | undefined {
        if (!set || set.size === 0) return undefined
        let min = Infinity
        for (const n of set) if (n < min) min = n
        return min
    }

    private takeSmallest(set: Set<number> | undefined): number | undefined {
        const min = this.smallest(set)
        if (min === undefined || !set) return undefined
        set.delete(min)
        return min
    }
}
