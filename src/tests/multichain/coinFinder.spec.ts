import { CoinFinder } from "../../abstraction/CoinFinder"
import {
    BaseChain,
    tokenAddresses,
} from "../../abstraction/providers/CoinAddresses"

describe("NON-EVM COIN FINDER TESTS", () => {
    describe("Finding wrapped tokens", () => {
        test("should find wrapped BTC on EVM chains", async () => {
            const wrappedOnEth = await CoinFinder.findWrappedToken(
                BaseChain.BITCOIN,
                BaseChain.ETHEREUM,
            )
            expect(wrappedOnEth).toBe(
                tokenAddresses.bitcoin.wrapped.ethereum.mainnet,
            )

            const wrappedOnBsc = await CoinFinder.findWrappedToken(
                BaseChain.BITCOIN,
                BaseChain.BSC,
            )
            expect(wrappedOnBsc).toBe(
                tokenAddresses.bitcoin.wrapped.bsc.mainnet,
            )
        })

        test("should find wrapped XRP on EVM chains", async () => {
            const wrappedOnEth = await CoinFinder.findWrappedToken(
                BaseChain.XRP,
                BaseChain.ETHEREUM,
            )
            expect(wrappedOnEth).toBe(
                tokenAddresses.xrp.wrapped.ethereum.mainnet,
            )

            const wrappedOnBsc = await CoinFinder.findWrappedToken(
                BaseChain.XRP,
                BaseChain.BSC,
            )
            expect(wrappedOnBsc).toBe(tokenAddresses.xrp.wrapped.bsc.mainnet)
        })

        test("should return false for unsupported chains", async () => {
            const result = await CoinFinder.findWrappedToken(
                BaseChain.BITCOIN,
                BaseChain.SOLANA,
            )
            expect(result).toBe(false)
        })

        test("returns false for XRP wrapped on Arbitrum and Optimism", async () => {
            await expect(
                CoinFinder.findWrappedToken(BaseChain.XRP, BaseChain.ARBITRUM),
            ).resolves.toBe(false)
            await expect(
                CoinFinder.findWrappedToken(BaseChain.XRP, BaseChain.OPTIMISM),
            ).resolves.toBe(false)
        })

        test("treats an empty or zero wrapped address as missing", async () => {
            const entry = tokenAddresses.xrp.wrapped.ethereum
            const original = entry.mainnet
            const zero = "0x0000000000000000000000000000000000000000"
            try {
                entry.mainnet = ""
                await expect(
                    CoinFinder.findWrappedToken(BaseChain.XRP, BaseChain.ETHEREUM),
                ).resolves.toBe(false)

                entry.mainnet = zero
                await expect(
                    CoinFinder.findWrappedToken(BaseChain.XRP, BaseChain.ETHEREUM),
                ).resolves.toBe(false)

                entry.mainnet = zero.toUpperCase()
                await expect(
                    CoinFinder.findWrappedToken(BaseChain.XRP, BaseChain.ETHEREUM),
                ).resolves.toBe(false)
            } finally {
                entry.mainnet = original
            }
        })

        test("stores unknown wrapped XRP and stablecoin entries as empty strings", () => {
            expect(tokenAddresses.xrp.wrapped.ethereum.testnet).toBe("")
            expect(tokenAddresses.xrp.wrapped.bsc.testnet).toBe("")
            expect(tokenAddresses.xrp.wrapped.arbitrum.mainnet).toBe("")
            expect(tokenAddresses.xrp.wrapped.arbitrum.testnet).toBe("")
            expect(tokenAddresses.xrp.wrapped.optimism.mainnet).toBe("")
            expect(tokenAddresses.xrp.wrapped.optimism.testnet).toBe("")
            expect(tokenAddresses.usdc.optimism.testnet).toBe("")
            expect(tokenAddresses.usdt.arbitrum.testnet).toBe("")
            expect(tokenAddresses.usdt.optimism.testnet).toBe("")
            expect(tokenAddresses.ethereum.mainnet).toBe(
                "0x0000000000000000000000000000000000000000",
            )
        })
    })
})
