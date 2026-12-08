import {
    RfqSession,
    type RfqAcceptBody,
    type RfqProposalBody,
    type RfqSessionSnapshot,
} from "@/l2ps/channel/negotiate"
import type { ChannelMessage, ChannelMessageType } from "@/l2ps/channel"
import type { ClaimReference } from "@/identity/cci"

const A = ("demos:0x" + "a".repeat(64)) as ClaimReference
const B = ("demos:0x" + "b".repeat(64)) as ClaimReference

/**
 * A two-party RFQ harness: each side has an RfqSession whose `send`
 * callback mints a ChannelMessage (monotonic shared sequence) and
 * delivers it to the other side's `onIncoming`. No transport / crypto —
 * the channel layer's verification is out of scope here; this tests the
 * protocol state machine.
 */
function harness() {
    let seq = 0
    let aSes!: RfqSession
    let bSes!: RfqSession

    const mkSend =
        (me: string, peer: () => RfqSession) =>
        async (opts: {
            type: ChannelMessageType
            body: unknown
            repliesTo?: number
        }): Promise<ChannelMessage> => {
            const msg = {
                channelId: "ch",
                sequence: ++seq,
                sender: me,
                sentAt: 1000 + seq,
                type: opts.type,
                body: opts.body,
                ...(opts.repliesTo !== undefined && {
                    refs: { repliesTo: opts.repliesTo },
                }),
                signature: { sigVersion: "1", signature: "0xsig" + seq },
            } as ChannelMessage
            // Deliver to the counterparty after the local state settles.
            queueMicrotask(() => peer().onIncoming(msg))
            return msg
        }

    // Deliberately use the original public constructor shape: channelId and
    // members remain optional for source compatibility.
    aSes = new RfqSession({ me: A, send: mkSend(A, () => bSes) })
    bSes = new RfqSession({ me: B, send: mkSend(B, () => aSes) })
    return { aSes, bSes }
}

const tick = () => new Promise(r => setTimeout(r, 0))

describe("RfqSession — negotiate-rfq state machine", () => {
    it("requires a unique exact membership containing this party", () => {
        const send = async () => { throw new Error("unused") }
        expect(() => new RfqSession({
            channelId: "ch",
            members: [A, A],
            me: A,
            send,
        })).toThrow(/duplicate RFQ session member/)
        expect(() => new RfqSession({
            channelId: "ch",
            members: [B],
            me: A,
            send,
        })).toThrow(/not in members/)
    })

    it("rejects exact duplicates separated by locale-equivalent identities", () => {
        const composed = "x:\u00e9" as ClaimReference
        const decomposed = "x:e\u0301" as ClaimReference
        expect(composed.localeCompare(decomposed)).toBe(0)

        expect(() => new RfqSession({
            channelId: "ch",
            members: [composed, decomposed, composed],
            me: composed,
            send: async () => { throw new Error("unused") },
        })).toThrow(/duplicate RFQ session member/)
    })

    it("offer → counter → accept settles agreedTerms on both sides", async () => {
        const { aSes, bSes } = harness()

        await aSes.offer({ price: 100 })
        await tick()
        expect(bSes.standingProposal?.terms).toEqual({ price: 100 })

        await bSes.counter({ price: 90 })
        await tick()
        expect(aSes.standingProposal?.terms).toEqual({ price: 90 })

        await aSes.accept()
        await tick()

        expect(aSes.state).toBe("accepted")
        expect(bSes.state).toBe("accepted")
        expect(aSes.outcome().agreedTerms).toEqual({ price: 90 })
        expect(bSes.outcome().agreedTerms).toEqual({ price: 90 })
        // accept referenced bob's counter (sequence 2)
        expect(aSes.outcome().acceptedSequence).toBe(2)
        expect(bSes.outcome().acceptedSequence).toBe(2)
    })

    it("reject terminates both sides", async () => {
        const { aSes, bSes } = harness()
        await aSes.offer({ price: 100 })
        await tick()
        await bSes.reject("too high")
        await tick()
        expect(bSes.state).toBe("rejected")
        expect(aSes.state).toBe("rejected")
        expect(aSes.outcome().reason).toBe("too high")
    })

    it("accept resolves the terms of the exact proposal it references", async () => {
        const { aSes, bSes } = harness()
        await aSes.offer({ price: 100 }) // seq 1
        await tick()
        await bSes.counter({ price: 80 }) // seq 2
        await tick()
        await aSes.counter({ price: 90 }) // seq 3 (standing)
        await tick()
        await bSes.accept() // accepts seq 3
        await tick()
        expect(aSes.outcome().agreedTerms).toEqual({ price: 90 })
        expect(aSes.outcome().acceptedSequence).toBe(3)
    })

    it("rejects illegal transitions", async () => {
        const { aSes } = harness()
        // accept with nothing on the table
        await expect(aSes.accept()).rejects.toThrow(/nothing to accept/)
        // counter with nothing on the table
        await expect(aSes.counter({ x: 1 })).rejects.toThrow(/nothing to counter/)

        await aSes.offer({ price: 100 })
        // second offer once one stands
        await expect(aSes.offer({ price: 1 })).rejects.toThrow(
            /already stands/,
        )
    })

    it("refuses any action after a terminal state", async () => {
        const { aSes, bSes } = harness()
        await aSes.offer({ price: 100 })
        await tick()
        // The counterparty (B) accepts A's offer — reaching the terminal
        // state legitimately (a party cannot accept its own proposal).
        await bSes.accept()
        await tick()
        await expect(aSes.counter({ price: 1 })).rejects.toThrow(/accepted/)
        await expect(aSes.reject()).rejects.toThrow(/accepted/)
        await expect(bSes.offer({ price: 1 })).rejects.toThrow(/accepted/)
    })

    it("throws if an inbound accept references an unknown proposal", () => {
        const { aSes } = harness()
        const bogus = {
            channelId: "ch",
            sequence: 9,
            sender: B,
            sentAt: 9,
            type: "accept" as ChannelMessageType,
            body: { acceptedSequence: 42 } as RfqAcceptBody,
            signature: { sigVersion: "1", signature: "0xsig9" },
        } as ChannelMessage
        expect(() => aSes.onIncoming(bogus)).toThrow(/unknown proposal/)
    })

    it("refuses to accept your own standing proposal", async () => {
        const { aSes } = harness()
        await aSes.offer({ price: 100 })
        await tick()
        // A's own offer stands locally; A must not accept it.
        await expect(aSes.accept()).rejects.toThrow(/your own proposal/)
    })

    it("rejects an inbound counter before any offer stands", () => {
        const { aSes } = harness()
        const counter = {
            channelId: "ch",
            sequence: 1,
            sender: B,
            sentAt: 1,
            type: "counter" as ChannelMessageType,
            body: { terms: { price: 1 } } as RfqProposalBody,
            signature: { sigVersion: "1", signature: "0xsig1" },
        } as ChannelMessage
        expect(() => aSes.onIncoming(counter)).toThrow(/no standing offer to counter/)
    })

    it("rejects a second inbound offer once a proposal stands", async () => {
        const { aSes } = harness()
        await aSes.offer({ price: 100 }) // A's offer stands (seq 1)
        await tick()
        const secondOffer = {
            channelId: "ch",
            sequence: 2,
            sender: B,
            sentAt: 2,
            type: "offer" as ChannelMessageType,
            body: { terms: { price: 5 } } as RfqProposalBody,
            signature: { sigVersion: "1", signature: "0xsig2" },
        } as ChannelMessage
        expect(() => aSes.onIncoming(secondOffer)).toThrow(/already stands/)
    })

    it("rejects an inbound accept that references a stale (superseded) proposal", async () => {
        const { aSes, bSes } = harness()
        await aSes.offer({ price: 100 }) // seq 1
        await tick()
        await bSes.counter({ price: 80 }) // seq 2 — supersedes seq 1
        await tick()
        // A receives an accept that points at the now-stale seq 1.
        const staleAccept = {
            channelId: "ch",
            sequence: 3,
            sender: B,
            sentAt: 3,
            type: "accept" as ChannelMessageType,
            body: { acceptedSequence: 1 } as RfqAcceptBody,
            signature: { sigVersion: "1", signature: "0xsig3" },
        } as ChannelMessage
        expect(() => aSes.onIncoming(staleAccept)).toThrow(/stale proposal/)
    })

    it("carries impl-defined terms opaquely (offer body shape)", async () => {
        const { aSes, bSes } = harness()
        const terms = { sku: "X", qty: 3, note: "rush" }
        const msg = await aSes.offer(terms)
        expect((msg.body as RfqProposalBody).terms).toEqual(terms)
        await tick()
        expect(bSes.standingProposal?.terms).toEqual(terms)
    })
})

describe("RfqSession — restart recovery (checkpoint/restore/close)", () => {
    const offerFromA = (
        seq = 1,
        terms: unknown = { sku: "X", qty: 2 },
    ): ChannelMessage =>
        ({
            channelId: "ch",
            sequence: seq,
            sender: A,
            sentAt: 1000 + seq,
            type: "offer",
            body: { terms },
            signature: { sigVersion: "1", signature: "0xsig" + seq },
        }) as ChannelMessage

    // A `send` that records what it was asked to emit, minting a plausible
    // outbound envelope on `me`'s behalf (the channel layer is out of scope).
    const recordingSend =
        (me: ClaimReference, seqStart = 100, into: ChannelMessage[] = []) =>
        async (opts: {
            type: ChannelMessageType
            body: unknown
            repliesTo?: number
        }): Promise<ChannelMessage> => {
            const msg = {
                channelId: "ch",
                sequence: ++seqStart,
                sender: me,
                sentAt: seqStart,
                type: opts.type,
                body: opts.body,
                ...(opts.repliesTo !== undefined && {
                    refs: { repliesTo: opts.repliesTo },
                }),
                signature: { sigVersion: "1", signature: "0xout" + seqStart },
            } as ChannelMessage
            into.push(msg)
            return msg
        }

    it("restores the standing proposal and can still accept after a restart", async () => {
        const b1 = new RfqSession({
            channelId: "ch",
            members: [A, B],
            me: B,
            send: async () => {
                throw new Error("no send expected before restart")
            },
        })
        b1.onIncoming(offerFromA(1))
        expect(b1.standingProposal?.sequence).toBe(1)

        const snap = b1.checkpoint()
        // Persist-safe: the snapshot survives a JSON round-trip unchanged.
        expect(JSON.parse(JSON.stringify(snap))).toEqual(snap)

        const b2 = RfqSession.restore(snap, { send: recordingSend(B) })
        expect(b2.state).toBe("open")
        expect(b2.standingProposal?.sequence).toBe(1)

        const accept = await b2.accept()
        expect(accept.type).toBe("accept")
        expect((accept.body as RfqAcceptBody).acceptedSequence).toBe(1)
        expect(b2.state).toBe("accepted")
        expect(b2.outcome().agreedTerms).toEqual({ sku: "X", qty: 2 })
    })

    it("a restored terminal negotiation stays terminal and cannot be re-driven", async () => {
        const a1 = new RfqSession({
            channelId: "ch",
            members: [A, B],
            me: A,
            send: recordingSend(A),
        })
        await a1.offer({ x: 1 })
        await a1.reject("done")
        expect(a1.state).toBe("rejected")

        const a2 = RfqSession.restore(a1.checkpoint(), { send: recordingSend(A) })
        expect(a2.state).toBe("rejected")
        await expect(a2.offer({ x: 2 })).rejects.toThrow(
            /negotiation is rejected/,
        )
    })

    it("refuses a checkpoint while a send is in flight (no reused sequence on restore)", async () => {
        let release!: () => void
        const gate = new Promise<void>(resolve => {
            release = resolve
        })
        const out: ChannelMessage[] = []
        let seq = 100
        const a = new RfqSession({
            channelId: "ch",
            members: [A, B],
            me: A,
            send: async opts => {
                await gate // stay pending until released
                const msg = {
                    channelId: "ch",
                    sequence: ++seq,
                    sender: A,
                    sentAt: seq,
                    type: opts.type,
                    body: opts.body,
                    signature: { sigVersion: "1", signature: "0xout" + seq },
                } as ChannelMessage
                out.push(msg)
                return msg
            },
        })

        const pending = a.offer({ x: 1 }) // send is awaiting the gate
        // The negotiation hasn't settled locally but the message is on its way,
        // so a checkpoint now would be non-final — it must refuse.
        expect(() => a.checkpoint()).toThrow(/send is in flight/)

        a.close()
        expect(() => a.checkpoint()).toThrow(/send is in flight/)
        release()
        await pending
        expect(a.checkpoint().closed).toBe(true)
        // Once the send settles, a checkpoint is allowed and is final.
        expect(() => a.checkpoint()).not.toThrow()
        expect(a.standingProposal?.sequence).toBe(101)
    })

    it("close() blocks further actions and ignores inbound traffic", async () => {
        const b = new RfqSession({
            channelId: "ch",
            members: [A, B],
            me: B,
            send: recordingSend(B),
        })
        b.close()
        await expect(b.offer({ x: 1 })).rejects.toThrow(/session is closed/)
        // Inbound is ignored after close — no throw, no state change.
        b.onIncoming(offerFromA(1))
        expect(b.standingProposal).toBeNull()
        expect(b.state).toBe("open")
    })

    it("restores a closed negotiation as closed, not re-opened", async () => {
        const b = new RfqSession({
            channelId: "ch",
            members: [A, B],
            me: B,
            send: recordingSend(B),
        })
        b.close()
        const snap = b.checkpoint()
        expect(snap.closed).toBe(true)

        // A crash right after close() must not re-open the negotiation: the
        // restored session still refuses actions and still ignores traffic.
        const b2 = RfqSession.restore(snap, { send: recordingSend(B) })
        await expect(b2.offer({ x: 1 })).rejects.toThrow(/session is closed/)
        b2.onIncoming(offerFromA(1))
        expect(b2.standingProposal).toBeNull()
    })

    it("blocks overlapping actions and checkpoints until settled persistence finishes", async () => {
        const snapshots: RfqSessionSnapshot[] = []
        let releaseWrite!: () => void
        let enteredSettledWrite!: () => void
        const settledWrite = new Promise<void>(resolve => { enteredSettledWrite = resolve })
        const send = jest.fn(recordingSend(A))
        const a = new RfqSession({
            me: A,
            send,
            persist: snapshot => {
                snapshots.push(snapshot)
                if (!snapshot.pending) enteredSettledWrite()
                return new Promise<void>(resolve => { releaseWrite = resolve })
            },
        })
        const offer = a.offer({ x: 1 })
        expect(() => a.checkpoint()).toThrow(/send is in flight/)
        await expect(a.abort()).rejects.toThrow(/send is in flight/)
        expect(send).not.toHaveBeenCalled()
        expect(snapshots.map(s => s.pending?.type)).toEqual(["offer"])

        releaseWrite()
        await settledWrite
        expect(() => a.checkpoint()).toThrow(/send is in flight/)
        await expect(a.abort()).rejects.toThrow(/send is in flight/)
        expect(send).toHaveBeenCalledTimes(1)
        releaseWrite()
        await offer
        expect(a.checkpoint()).toEqual(snapshots[1])
        expect(snapshots[1].standing?.sequence).toBe(101)
    })

    it("closes during write-ahead persistence without starting delivery", async () => {
        let releaseWrite!: () => void
        const write = new Promise<void>(resolve => { releaseWrite = resolve })
        const snapshots: RfqSessionSnapshot[] = []
        const send = jest.fn(recordingSend(B))
        const b = new RfqSession({
            me: B,
            send,
            persist: snapshot => {
                snapshots.push(snapshot)
                return snapshot.pending ? write : undefined
            },
        })
        const offer = b.offer({ x: 1 })
        b.close()
        expect(() => b.checkpoint()).toThrow(/send is in flight/)
        releaseWrite()
        await expect(offer).rejects.toThrow(/session is closed/)
        expect(send).not.toHaveBeenCalled()
        expect(snapshots).toHaveLength(2)
        expect(snapshots[1]).toEqual(b.checkpoint())
        expect(snapshots[1].closed).toBe(true)
        expect(snapshots[1].pending).toBeUndefined()
    })

    it.each([false, true])("allows settled observers to checkpoint and start the next action (persistence %s)", async persist => {
        const saved: RfqSessionSnapshot[] = []
        const observed: RfqSessionSnapshot[] = []
        let next!: Promise<ChannelMessage>
        const session = new RfqSession({
            me: A,
            send: recordingSend(A),
            persist: persist ? snapshot => { saved.push(snapshot) } : undefined,
            onProposal: () => {
                observed.push(session.checkpoint())
                next = session.abort()
            },
            onStateChange: () => { observed.push(session.checkpoint()) },
        })
        await session.offer({ sku: "X" })
        await next
        expect(observed.map(s => s.state)).toEqual(["open", "aborted"])
        expect(observed[0].standing?.sequence).toBe(101)
        if (persist) expect(saved.filter(s => !s.pending)).toEqual(observed)
    })

    it("preserves a peer abort received during the write-ahead persist", async () => {
        let release!: () => void
        const gate = new Promise<void>(resolve => { release = resolve })
        const saved: RfqSessionSnapshot[] = []
        const send = jest.fn(recordingSend(B))
        const session = new RfqSession({
            me: B,
            send,
            persist: snapshot => {
                saved.push(snapshot)
                return snapshot.pending ? gate : undefined
            },
        })
        const sending = session.reject("local")
        session.onIncoming({ ...offerFromA(), type: "abort", body: { reason: "peer" } })
        release()
        await expect(sending).rejects.toThrow(/negotiation is aborted/)
        expect(send).not.toHaveBeenCalled()
        expect(saved).toHaveLength(2)
        expect(saved[0].pending?.type).toBe("reject")
        expect(saved[1]).toEqual(session.checkpoint())
        expect(saved[1].outcome).toEqual({ state: "aborted", reason: "peer" })
        expect(saved[1].pending).toBeUndefined()
    })

    it.each(["offer", "accept"] as const)(
        "persists the settled %s before a throwing observer runs",
        async action => {
            const snapshots: RfqSessionSnapshot[] = []
            const events: string[] = []
            const error = new Error("observer failed")
            const observer = () => {
                events.push("observer")
                throw error
            }
            const session = new RfqSession({
                me: B,
                send: recordingSend(B),
                onProposal: action === "offer" ? observer : undefined,
                onStateChange: action === "accept" ? observer : undefined,
                persist: async snapshot => {
                    await Promise.resolve()
                    snapshots.push(snapshot)
                    events.push(snapshot.pending ? "pending" : "settled")
                },
            })
            if (action === "accept") session.onIncoming(offerFromA())
            const sent = action === "offer" ? session.offer({ x: 1 }) : session.accept()
            await expect(sent).rejects.toBe(error)
            expect(events).toEqual(["pending", "settled", "observer"])
            expect(snapshots[1]).toEqual(session.checkpoint())
            const restored = RfqSession.restore(snapshots[1], { send: recordingSend(B) })
            expect(restored.outcome()).toEqual(session.outcome())
            expect(restored.standingProposal).toEqual(session.standingProposal)
        },
    )

    it("propagates observer errors without persistence for incoming and outgoing proposals", async () => {
        const error = new Error("observer failed")
        const observer = jest.fn(() => { throw error })
        const receiver = new RfqSession({ me: B, send: recordingSend(B), onProposal: observer })
        expect(() => receiver.onIncoming(offerFromA())).toThrow(error)
        expect(receiver.standingProposal?.sender).toBe(A)
        await expect(receiver.counter({ x: 2 })).rejects.toBe(error)
        expect(receiver.standingProposal?.sender).toBe(B)
        expect(observer).toHaveBeenCalledTimes(2)
    })

    it("propagates terminal observer errors without persistence on either side", async () => {
        const error = new Error("observer failed")
        const observer = jest.fn(() => { throw error })
        const outbound: ChannelMessage[] = []
        const a = new RfqSession({ me: A, send: recordingSend(A, 100, outbound), onStateChange: observer })
        const b = new RfqSession({ me: B, send: recordingSend(B), onStateChange: observer })
        await expect(a.abort()).rejects.toBe(error)
        expect(() => b.onIncoming(outbound[0])).toThrow(error)
        expect(a.state).toBe("aborted")
        expect(b.state).toBe("aborted")
        expect(observer).toHaveBeenCalledTimes(2)
    })

    it("persists a write-ahead pending marker before a send and restores closed from it", async () => {
        const snapshots: RfqSessionSnapshot[] = []
        const b = new RfqSession({
            channelId: "ch",
            members: [A, B],
            me: B,
            send: recordingSend(B),
            persist: s => {
                snapshots.push(JSON.parse(JSON.stringify(s)))
            },
        })
        await b.offer({ x: 1 })

        // The write-ahead persist fired a snapshot with a `pending` marker
        // BEFORE the message left, then a settled snapshot after.
        const pendingSnap = snapshots.find(s => s.pending !== undefined)
        expect(pendingSnap?.pending?.type).toBe("offer")
        expect(snapshots[snapshots.length - 1]!.pending).toBeUndefined()

        // Restoring from the pending snapshot (a crash mid-send) yields a closed
        // session that cannot be re-driven.
        const b2 = RfqSession.restore(pendingSnap!, { send: recordingSend(B) })
        await expect(b2.counter({ x: 2 })).rejects.toThrow(/session is closed/)
        b2.onIncoming(offerFromA(9))
        expect(b2.standingProposal).toBeNull()
    })

    it("refuses a restore with an invalid state or a mismatched outcome", () => {
        expect(() =>
            RfqSession.restore(
                { me: B, state: "bogus", standing: null, proposals: [], outcome: { state: "bogus" } } as unknown as RfqSessionSnapshot,
                { send: recordingSend(B) },
            ),
        ).toThrow(/invalid state/)
        expect(() =>
            RfqSession.restore(
                { me: B, state: "accepted", standing: null, proposals: [], outcome: { state: "open" } } as RfqSessionSnapshot,
                { send: recordingSend(B) },
            ),
        ).toThrow(/does not match/)
    })

    async function acceptedSnapshot(): Promise<RfqSessionSnapshot> {
        const session = new RfqSession({ me: B, members: [A, B], channelId: "ch", send: recordingSend(B) })
        session.onIncoming(offerFromA())
        await session.accept()
        return JSON.parse(JSON.stringify(session.checkpoint()))
    }

    it.each(["channelId", "messageHash", "sender"])("refuses truncated proposal metadata (%s)", async field => {
        const snapshot = await acceptedSnapshot()
        Reflect.deleteProperty(snapshot.proposals[0], field)
        expect(() => RfqSession.restore(snapshot, { send: recordingSend(B) })).toThrow()
    })

    it.each(["acceptedSequence", "channelId", "acceptedProposalHash", "acceptMessageHash"])(
        "refuses an accepted snapshot missing its %s reference", async field => {
            const snapshot = await acceptedSnapshot()
            Reflect.deleteProperty(snapshot.outcome, field)
            expect(() => RfqSession.restore(snapshot, { send: recordingSend(B) })).toThrow(/accepted proposal reference/)
        },
    )

    it("refuses stale standing metadata in a restored negotiation", async () => {
        const session = new RfqSession({ me: B, send: recordingSend(B) })
        session.onIncoming(offerFromA())
        await session.counter({ qty: 3 })
        const snapshot = session.checkpoint()
        snapshot.standing = snapshot.proposals[0]
        expect(() => RfqSession.restore(snapshot, { send: recordingSend(B) })).toThrow(/stale/)
    })

    it("resolves opaque terms from the proposal and preserves extension fields", async () => {
        const snapshot = await acceptedSnapshot()
        Object.assign(snapshot.standing!, { terms: null, extension: "future" })
        Object.assign(snapshot.outcome, { agreedTerms: null, extension: 10 })
        const restored = RfqSession.restore(snapshot, { send: recordingSend(B) })
        expect(restored.standingProposal).toMatchObject({ terms: { sku: "X", qty: 2 }, extension: "future" })
        expect(restored.outcome()).toMatchObject({ agreedTerms: { sku: "X", qty: 2 }, extension: 10 })
    })

    it("refuses a restore whose standing proposal is not in the proposal list", () => {
        const standing = { channelId: "ch", messageHash: "h", sequence: 5, sender: A, terms: {} }
        expect(() =>
            RfqSession.restore(
                { me: B, state: "open", standing, proposals: [], outcome: { state: "open" } } as unknown as RfqSessionSnapshot,
                { send: recordingSend(B) },
            ),
        ).toThrow(/not in the proposal list/)
    })
})
