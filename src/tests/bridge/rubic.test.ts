import {
    BLOCKCHAIN_NAME,
    CROSS_CHAIN_TRADE_TYPE,
    CrossChainTrade,
    RubicSdkError,
    WrappedCrossChainTrade,
} from "@/bridge/rubic"
import { RubicBridge } from "@/bridge"
import { BridgeTradePayload, SupportedChains } from "@/bridge"

import { Demos } from "@/websdk"
import BigNumber from "bignumber.js"

describe("RubicService", () => {
    const rubicBridge = new RubicBridge()
    const demos: Demos = new Demos()

    beforeAll(async () => {
        await demos.connect("https://node2.demos.sh")
        await demos.connectWallet(
            "0x2befb9016e8a39a6177fe8af8624c763da1a6f51b0e7c6ebc58d62749c5c68d55a6f62c7335deb2672a6217c7594c7af9f0fae0e84358673ba268f6901287928",
        )
    })

    test("should get trade", async () => {
        try {
            const payload: BridgeTradePayload = {
                fromToken: "USDT",
                toToken: "USDT",
                amount: 10,
                fromChainId: 137,
                toChainId: 1,
            }

            const rpcResponse = await rubicBridge.getTrade(
                demos,
                SupportedChains.POLYGON,
                payload,
            )

            expect(rpcResponse).not.toBeNull()
            expect(rpcResponse.result).toBe(200)

            const tradeResult = rpcResponse.response as
                | WrappedCrossChainTrade
                | RubicSdkError

            if (tradeResult instanceof Error) {
                console.error("Trade error:", tradeResult)
                fail(`Trade failed with error: ${tradeResult.message}`)
            } else {
                expect(tradeResult).not.toBeUndefined()
                expect(tradeResult.trade).not.toBeNull()

                const wrappedTrade = tradeResult.trade

                if (wrappedTrade !== null) {
                    expect(wrappedTrade).toBeDefined()
                    expect(wrappedTrade.from).toBeDefined()
                    expect(wrappedTrade.to).toBeDefined()
                    expect(tradeResult.error).not.toBeDefined()
                }
            }
        } catch (error) {
            console.error("Test error:", error)
            fail(`Unexpected error occurred: ${error}`)
        }
    }, 60000)

    test.skip("should execute real trade", async () => {
        // Integrate test to do real trade/swap execution
        // Using skip() because it will take real funds

        try {
            const payload: BridgeTradePayload = {
                fromToken: "USDT",
                toToken: "USDT",
                amount: 1,
                fromChainId: 137,
                toChainId: 1,
            }

            const rpcResponse = await rubicBridge.executeTrade(
                demos,
                SupportedChains.POLYGON,
                payload,
            )

            expect(rpcResponse).not.toBeNull()
            expect(rpcResponse.result).toBe(200)

            const txHash = rpcResponse.response
            expect(txHash).toBeDefined()
            expect(typeof txHash).toBe("string")
        } catch (error) {
            console.error("Test error:", error)
            fail(`Unexpected error occurred: ${error}`)
        }
    }, 60000)
})
