import { Demos } from "@/websdk"
import { prepareXMPayload, prepareXMScript } from "@/websdk/XMTransactions"
import { LEGACY_NETWORK_INFO } from "./legacyNetwork"

// #320: prepareXMPayload built the tx via DemosTransactions.empty() (nonce 0)
// and signed it without resolving a nonce. These offline tests assert the
// resolved nonce reaches the signed tx and that an explicit nonce is honoured.

function makeDemos(addressNonce: number) {
    const demos = new Demos()
    jest.spyOn(demos, "nodeCall").mockImplementation(async method => {
        if (method === "getNetworkInfo") return LEGACY_NETWORK_INFO
        if (method === "getLastBlockNumber") return 100
        if (method === "getAddressNonce") return addressNonce
        return null
    })
    return demos
}

const xmScript = () =>
    prepareXMScript({
        chain: "eth",
        subchain: "sepolia",
        signedPayloads: [],
        type: "pay",
    })

test("prepareXMPayload resolves the account nonce instead of leaving it at 0", async () => {
    const demos = makeDemos(7)
    await demos.connectWallet(demos.newMnemonic())

    const tx = await prepareXMPayload(xmScript(), demos)

    // getAddressNonce → 7, resolved to the next free nonce (7 + 1); crucially
    // not the skeleton's stale 0.
    expect(tx.content.nonce).toBe(8)
    expect(tx.signature?.data).toBeTruthy()
})

test("prepareXMPayload honours an explicitly supplied nonce", async () => {
    const demos = makeDemos(7)
    await demos.connectWallet(demos.newMnemonic())

    const tx = await prepareXMPayload(xmScript(), demos, { nonce: 42 })

    expect(tx.content.nonce).toBe(42)
    expect(tx.signature?.data).toBeTruthy()
})

test("demos.run.xm.submit passes its nonce option to the signed transaction", async () => {
    const { createXmNamespace } = await import("@/websdk/programmatic/xm")
    const demos = makeDemos(7)
    await demos.connectWallet(demos.newMnemonic())
    let built: { content: { nonce: number } } | undefined
    const ctx = {
        demos,
        run: async (build: () => Promise<{ content: { nonce: number } }>) => {
            built = await build()
            return {} as never
        },
    }

    await createXmNamespace(ctx as never).submit(xmScript(), { nonce: 42 })

    expect(built?.content.nonce).toBe(42)
})
