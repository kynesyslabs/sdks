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

test("Solana mainnet URL requires environment credentials", () => {
    const previous = {
        SOLANA_MAINNET_RPC_URL: process.env.SOLANA_MAINNET_RPC_URL,
    }
    delete process.env.SOLANA_MAINNET_RPC_URL

    try {
        expect(() => chainProviders.solana.mainnet).toThrow(
            /SOLANA_MAINNET_RPC_URL is unset/,
        )

        process.env.SOLANA_MAINNET_RPC_URL = "https://rpc.example.test/solana"

        expect(chainProviders.solana.mainnet).toBe(
            "https://rpc.example.test/solana",
        )
    } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
    }
})
