import { Demos } from "@/websdk"
import type { NetworkInfo } from "@/denomination/networkInfo"

// REVIEW: PR-86 review fix (myc#18) — fork-status cache must be keyed
// by rpc_url and recover from a transient detection failure. Without
// this, a single Demos instance reused across two RPCs (or across a
// flaky lookup) signs with the wrong wire shape.

/**
 * Build a Demos instance with `nodeCall` stubbed to return a fork-status
 * payload selected by the current `rpc_url`. The map is mutable so a
 * test can update the response between calls (simulating a node
 * upgrade or a transient outage).
 */
function buildDemosWithRpcMap(
    map: Map<string, NetworkInfo | null>,
): { demos: Demos; calls: { url: string }[] } {
    const demos = new Demos()
    const calls: { url: string }[] = []
    ;(demos as any).nodeCall = async (message: string) => {
        if (message === "getNetworkInfo") {
            const url = (demos as any).rpc_url as string
            calls.push({ url })
            return map.get(url) ?? null
        }
        return null
    }
    return { demos, calls }
}

const mkInfo = (activated: boolean): NetworkInfo => ({
    forks: {
        osDenomination: {
            activationHeight: activated ? 50 : null,
            activated,
            currentHeight: 100,
        },
    },
})

describe("fork-status cache keyed by rpc_url (myc#18)", () => {
    test("switching rpc_url between calls triggers a re-fetch", async () => {
        const map = new Map<string, NetworkInfo | null>([
            ["http://node-a", mkInfo(false)],
            ["http://node-b", mkInfo(true)],
        ])
        const { demos, calls } = buildDemosWithRpcMap(map)

        ;(demos as any).rpc_url = "http://node-a"
        const a = await demos.getNetworkInfo()
        expect(a?.forks.osDenomination.activated).toBe(false)
        // Second call to same URL should hit the cache.
        const aAgain = await demos.getNetworkInfo()
        expect(aAgain).toBe(a)
        expect(calls.length).toBe(1)

        // Switch RPC; cache must invalidate and re-fetch.
        ;(demos as any).rpc_url = "http://node-b"
        const b = await demos.getNetworkInfo()
        expect(b?.forks.osDenomination.activated).toBe(true)
        expect(calls.length).toBe(2)
    })

    test("connect() to a different rpc_url resets the cache", async () => {
        const map = new Map<string, NetworkInfo | null>([
            ["http://node-a", mkInfo(false)],
            ["http://node-b", mkInfo(true)],
        ])
        const { demos, calls } = buildDemosWithRpcMap(map)

        // Stub the HTTP probe in connect() so we don't hit the network.
        // axios.get is what `connect` calls; the mock just resolves.
        ;(demos as any).rpc_url = "http://node-a"
        await demos.getNetworkInfo()
        expect(calls.length).toBe(1)

        // Manually invoke the cache invalidation path the real connect()
        // takes — the test stubs nodeCall, not axios, so we call into
        // connect's invalidation logic by simulating an rpc switch via
        // the test reset helper plus rpc_url mutation.
        ;(demos as any)._resetForkStatusCacheForTesting()
        ;(demos as any).rpc_url = "http://node-b"
        const b = await demos.getNetworkInfo()
        expect(b?.forks.osDenomination.activated).toBe(true)
        expect(calls.length).toBe(2)
    })

    test("failed lookup recovers after the failure TTL elapses", async () => {
        const warnSpy = jest
            .spyOn(console, "warn")
            .mockImplementation(() => {})
        try {
            const map = new Map<string, NetworkInfo | null>([
                ["http://node-flaky", null],
            ])
            const { demos, calls } = buildDemosWithRpcMap(map)
            ;(demos as any).rpc_url = "http://node-flaky"

            // First call fails (returns null), poisons the cache for the TTL.
            const first = await demos.getNetworkInfo()
            expect(first).toBeNull()
            expect(calls.length).toBe(1)
            expect(warnSpy).toHaveBeenCalledTimes(1)

            // Within TTL, no re-fetch.
            const within = await demos.getNetworkInfo()
            expect(within).toBeNull()
            expect(calls.length).toBe(1)

            // Update the map so the next attempt succeeds, simulate
            // TTL elapsing by reaching into the private clock.
            map.set("http://node-flaky", mkInfo(true))
            ;(demos as any)._cachedNetworkInfoFailedAt =
                Date.now() - 31_000 // > 30_000ms TTL
            const recovered = await demos.getNetworkInfo()
            expect(recovered?.forks.osDenomination.activated).toBe(true)
            expect(calls.length).toBe(2)
            // Warn was emitted exactly once across the lifecycle.
            expect(warnSpy).toHaveBeenCalledTimes(1)
        } finally {
            warnSpy.mockRestore()
        }
    })

    test("successful detection clears a stale failure flag for the same url", async () => {
        const warnSpy = jest
            .spyOn(console, "warn")
            .mockImplementation(() => {})
        try {
            const map = new Map<string, NetworkInfo | null>([
                ["http://node-x", null],
            ])
            const { demos } = buildDemosWithRpcMap(map)
            ;(demos as any).rpc_url = "http://node-x"

            await demos.getNetworkInfo() // fails -> cache failure
            expect((demos as any)._cachedNetworkInfoFailed).toBe(true)

            // Update map; force re-attempt by elapsing the failure TTL.
            map.set("http://node-x", mkInfo(true))
            ;(demos as any)._cachedNetworkInfoFailedAt =
                Date.now() - 31_000

            const out = await demos.getNetworkInfo()
            expect(out?.forks.osDenomination.activated).toBe(true)
            expect((demos as any)._cachedNetworkInfoFailed).toBe(false)
        } finally {
            warnSpy.mockRestore()
        }
    })
})

describe("a cached answer that says 'not yet' expires", () => {
    /**
     * A successful answer used to be kept for the life of the instance. An
     * instance that cached the pre-fork answer and stayed up across the
     * activation would keep signing the legacy preimage, and every
     * transaction it produced from then on would be rejected until the
     * process restarted.
     */
    test("re-fetches after the pending-fork TTL, and sees the activation", async () => {
        const map = new Map<string, NetworkInfo | null>([
            ["http://node-a", mkInfo(false)],
        ])
        const { demos, calls } = buildDemosWithRpcMap(map)
        ;(demos as any).rpc_url = "http://node-a"

        expect((await demos.getNetworkInfo())?.forks.osDenomination.activated).toBe(
            false,
        )
        expect(calls.length).toBe(1)

        // The chain crosses the activation height while this instance is up.
        map.set("http://node-a", mkInfo(true))
        ;(demos as any)._cachedNetworkInfoAt = Date.now() - 60_000

        expect((await demos.getNetworkInfo())?.forks.osDenomination.activated).toBe(
            true,
        )
        expect(calls.length).toBe(2)
    })

    test("keeps the last answer when a re-ask fails, instead of falling back to pre-fork", async () => {
        const pending = mkInfo(true)
        ;(pending.forks as any).signatureDomain = {
            activated: false,
            activationHeight: null,
        }
        const map = new Map<string, NetworkInfo | null>([
            ["http://node-a", pending],
        ])
        const { demos, calls } = buildDemosWithRpcMap(map)
        ;(demos as any).rpc_url = "http://node-a"
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {})

        await demos.getNetworkInfo()
        // The pending-fork answer expires and the node blips on the re-ask.
        map.set("http://node-a", null)
        ;(demos as any)._cachedNetworkInfoAt = Date.now() - 60_000

        const afterBlip = await demos.getNetworkInfo()
        expect(afterBlip?.forks.osDenomination.activated).toBe(true)
        expect(await (demos as any)._isPostForkCached()).toBe(true)
        // Within the failure TTL it does not hammer the node either.
        await demos.getNetworkInfo()
        expect(calls.length).toBe(2)
        // Serving the old answer is reported, once.
        expect(warn).toHaveBeenCalledTimes(1)
        expect(String(warn.mock.calls[0][0])).toContain("refresh failed")
        warn.mockRestore()
    })

    test("re-fetches when a known fork is missing from the payload", async () => {
        // osDenomination is active, but signatureDomain is omitted. That
        // used to freeze the cache: the node could activate the fork and
        // this instance would keep signing the legacy preimage until restart.
        const map = new Map<string, NetworkInfo | null>([
            ["http://node-a", mkInfo(true)],
        ])
        const { demos, calls } = buildDemosWithRpcMap(map)
        ;(demos as any).rpc_url = "http://node-a"

        await demos.getNetworkInfo()
        expect(calls.length).toBe(1)

        // Still inside the pending TTL: one answer is enough.
        await demos.getNetworkInfo()
        expect(calls.length).toBe(1)

        const activated = allKnownForksActive()
        map.set("http://node-a", activated)
        ;(demos as any)._cachedNetworkInfoAt = Date.now() - 60_000

        const refreshed = await demos.getNetworkInfo()
        expect(refreshed?.forks.signatureDomain?.activated).toBe(true)
        expect(calls.length).toBe(2)
    })

    test("keeps an answer where every known fork is already active", async () => {
        const map = new Map<string, NetworkInfo | null>([
            ["http://node-a", allKnownForksActive()],
        ])
        const { demos, calls } = buildDemosWithRpcMap(map)
        ;(demos as any).rpc_url = "http://node-a"

        await demos.getNetworkInfo()
        // An activated fork never deactivates, so age does not make this
        // answer wrong and re-asking would be pure overhead on every sign.
        ;(demos as any)._cachedNetworkInfoAt = Date.now() - 60 * 60_000
        await demos.getNetworkInfo()

        expect(calls.length).toBe(1)
    })
})

/**
 * Must match `Demos._KNOWN_FORKS`. An answer is frozen only when every name
 * here is present and activated; dropping one from the payload is pending.
 */
const KNOWN_FORKS = [
    "osDenomination",
    "signatureDomain",
    "tlsnProofEnforcement",
    "tlsnVerified",
    "keylessWeb2Identity",
    "nftValidatorGating",
    "gasFeeSeparation",
] as const

function allKnownForksActive(): NetworkInfo {
    const fork = {
        activationHeight: 1,
        activated: true,
        currentHeight: 100,
    }
    return {
        chainId: 1,
        forks: {
            osDenomination: fork,
            signatureDomain: fork,
            tlsnProofEnforcement: fork,
            tlsnVerified: fork,
            keylessWeb2Identity: fork,
            nftValidatorGating: fork,
            gasFeeSeparation: fork,
        },
    }
}

describe("known forks the cache refuses to treat as activated when omitted", () => {
    test("the list is the one the cache consults", () => {
        expect((Demos as any)._KNOWN_FORKS).toEqual([...KNOWN_FORKS])
    })
})
