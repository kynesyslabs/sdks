// TLSNotary pulls in the worker module, which uses import.meta. Stand in for
// it the same way the other offline TLSNotary specs do; these builders never
// start a worker.
jest.mock("@/tlsnotary/spawnWorker", () => ({
    spawnTlsnWorker: () => {
        throw new Error("no worker in tests")
    },
}))

import { Demos } from "@/websdk"
import { Identities } from "@/abstraction"
import { EscrowTransaction } from "@/escrow/EscrowTransaction"
import { methods as nativeBridge } from "@/bridge/nativeBridge"
import { TLSNotaryService } from "@/tlsnotary/TLSNotaryService"
import { createIpfsNamespace } from "@/websdk/programmatic/ipfs"
import { useLegacyNetwork } from "./legacyNetwork"

/**
 * Value-moving builders that used to read `getAddressNonce` on every send.
 * With auto-nonce enabled they must share one local sequence, including when
 * they run at the same time: the confirmed nonce does not move until inclusion,
 * so a fresh read per builder would hand every one of them the same nonce.
 */
const CONFIRMED = 7

async function sequencedDemos(): Promise<{
    demos: Demos
    nonceReads: () => number
}> {
    const demos = new Demos()
    useLegacyNetwork(demos)
    let reads = 0
    ;(demos as any).nodeCall = async (method: string) => {
        if (method === "getAddressNonce") {
            reads += 1
            return CONFIRMED
        }
        if (method === "getLastBlockNumber") return 100
        return null
    }
    await demos.connectWallet(demos.newMnemonic())
    demos.connected = true
    demos.enableAutoNonce()
    jest.spyOn(demos, "confirm").mockImplementation(async (tx: any) => tx)
    return { demos, nonceReads: () => reads }
}

describe("auto-nonce across value-moving builders", () => {
    it("gives concurrent builders distinct sequential nonces from one chain read", async () => {
        const { demos, nonceReads } = await sequencedDemos()
        const identities = new Identities()
        const tlsn = new TLSNotaryService(demos)
        const seen: { builder: string; nonce: number }[] = []
        const note = (builder: string, tx: { content: { nonce: number } }) => {
            seen.push({ builder, nonce: tx.content.nonce })
        }
        jest.spyOn(demos, "sign").mockImplementation(async (tx: any) => {
            note(tx.content?.type ?? "sign", tx)
            return tx
        })

        const address = await demos.getEd25519Address()
        const ipfs = createIpfsNamespace({
            demos,
            run: async source => {
                const tx = typeof source === "function" ? await source() : source
                note("ipfs", tx as { content: { nonce: number } })
                return {} as any
            },
        })

        await Promise.all([
            identities.inferWeb2Identity(demos, {
                context: "github",
                proof: "https://gist.github.com/octocat/abc",
                username: "octocat",
                userId: "1",
            }),
            identities.removeWeb2Identity(demos, {
                context: "github",
                username: "octocat",
            }),
            (tlsn as any).createTlsnRequestTransaction("https://example.com/attest"),
            (tlsn as any).createTlsnStoreTransaction(
                "aa".repeat(32),
                "proof",
                "onchain",
                1_000_000_000n,
            ),
            EscrowTransaction.sendToIdentity(demos, "github", "octocat", 1),
            EscrowTransaction.claimEscrow(demos, "github", "octocat"),
            EscrowTransaction.refundExpiredEscrow(demos, "github", "octocat"),
            ipfs.add("hello"),
            nativeBridge.generateOperationTx(
                {
                    content: {
                        operation: {
                            originAddress: address,
                            demoAddress: address,
                        },
                        bridgeId: "bridge-1",
                    },
                } as any,
                demos,
            ),
        ])

        const nonces = seen.map(entry => entry.nonce).sort((a, b) => a - b)
        expect(seen).toHaveLength(9)
        expect(nonces).toEqual(
            Array.from({ length: seen.length }, (_, i) => CONFIRMED + 1 + i),
        )
        expect(new Set(nonces).size).toBe(nonces.length)
        // One seed from the confirmed nonce. A builder that skipped the
        // reserver would read the chain again and reuse confirmed + 1.
        expect(nonceReads()).toBe(1)
    })
})
