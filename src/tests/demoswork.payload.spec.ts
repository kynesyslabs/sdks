import { BaseOperation, DemosWork, prepareDemosWorkPayload } from "@/demoswork"
import { Demos } from "@/websdk"
import { LEGACY_NETWORK_INFO } from "./legacyNetwork"

test("prepares signed DemosWork for the wallet's own account and next nonce", async () => {
    const demos = new Demos()
    jest.spyOn(demos, "nodeCall").mockImplementation(async method => {
        if (method === "getNetworkInfo") return LEGACY_NETWORK_INFO
        if (method === "getLastBlockNumber") return 100
        if (method === "getAddressNonce") return 4
        return null
    })
    await demos.connectWallet(demos.newMnemonic())
    const work = new DemosWork()
    work.push(new BaseOperation())

    const tx = await prepareDemosWorkPayload(work, demos)
    expect(tx.content.to).toBe(await demos.getEd25519Address())
    expect(tx.content.nonce).toBe(5)
    expect(tx.content.data).toEqual(["demoswork", work.toJSON()])
    expect(tx.signature?.data).toBeTruthy()
})
