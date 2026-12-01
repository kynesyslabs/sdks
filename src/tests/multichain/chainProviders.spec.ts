import { getHttpEndpoint } from "@orbs-network/ton-access"

import chainProviders from "./chainProviders"

jest.mock("@orbs-network/ton-access", () => ({ getHttpEndpoint: jest.fn() }))

test("discovers a TON endpoint only when that network is requested", async () => {
    const discover = jest.mocked(getHttpEndpoint)
    discover
        .mockResolvedValueOnce("mainnet-rpc")
        .mockResolvedValueOnce("testnet-rpc")

    expect(discover).not.toHaveBeenCalled()
    expect(chainProviders.eth.mainnet).toEqual(expect.any(String))
    expect(discover).not.toHaveBeenCalled()

    await expect(chainProviders.ton.mainnet).resolves.toBe("mainnet-rpc")
    expect(discover.mock.calls).toEqual([[{ network: "mainnet" }]])

    await expect(chainProviders.ton.testnet).resolves.toBe("testnet-rpc")
    expect(discover.mock.calls).toEqual([
        [{ network: "mainnet" }],
        [{ network: "testnet" }],
    ])
})
