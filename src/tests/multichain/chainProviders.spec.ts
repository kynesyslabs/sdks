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

test("TEN and Solana mainnet URLs require environment credentials", () => {
    const previous = {
        TEN_TESTNET_RPC_TOKEN: process.env.TEN_TESTNET_RPC_TOKEN,
        TEN_TESTNET_ALT_RPC_TOKEN: process.env.TEN_TESTNET_ALT_RPC_TOKEN,
        SOLANA_MAINNET_RPC_URL: process.env.SOLANA_MAINNET_RPC_URL,
    }
    delete process.env.TEN_TESTNET_RPC_TOKEN
    delete process.env.TEN_TESTNET_ALT_RPC_TOKEN
    delete process.env.SOLANA_MAINNET_RPC_URL

    try {
        expect(() => chainProviders.ten.testnet).toThrow(
            /TEN_TESTNET_RPC_TOKEN is unset/,
        )
        expect(() => chainProviders.ten.testnetAlt).toThrow(
            /TEN_TESTNET_ALT_RPC_TOKEN is unset/,
        )
        expect(() => chainProviders.solana.mainnet).toThrow(
            /SOLANA_MAINNET_RPC_URL is unset/,
        )

        process.env.TEN_TESTNET_RPC_TOKEN = ["synthetic", "Token"].join("")
        process.env.TEN_TESTNET_ALT_RPC_TOKEN = ["synthetic", "Alt"].join("")
        process.env.SOLANA_MAINNET_RPC_URL = "https://rpc.example.test/solana"

        expect(chainProviders.ten.testnet).toBe(
            `https://testnet.ten.xyz/v1/?token=${process.env.TEN_TESTNET_RPC_TOKEN}`,
        )
        expect(chainProviders.ten.testnetAlt).toBe(
            `https://testnet.ten.xyz/v1/?token=${process.env.TEN_TESTNET_ALT_RPC_TOKEN}`,
        )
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
