import { IBC } from "@/multichain/core/ibc"

describe("IBC ibcSend fails closed", () => {
    test("ibcSend throws", async () => {
        const ibc = new IBC("")
        await expect(ibc.ibcSend()).rejects.toThrow("Method not implemented")
    })
})
