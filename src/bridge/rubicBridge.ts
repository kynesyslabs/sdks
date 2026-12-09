import { RPCResponse } from "@/types"
import { BridgeTradePayload } from "@/types/bridge/bridgeTradePayload"
import type { RubicTradeWirePayload } from "@/types/bridge/rubicTradeWirePayload"
import { Demos } from "@/websdk/demosclass"

export default class RubicBridge {
    async getTrade(
        demos: Demos,
        chain: string,
        payload: BridgeTradePayload,
    ): Promise<RPCResponse> {
        const request = {
            method: "bridge",
            params: [
                {
                    method: "get_trade",
                    chain: chain,
                    params: [payload],
                },
            ],
        }

        return await demos.rpcCall(request, true)
    }

    async executeTrade(
        demos: Demos,
        chain: string,
        payload: BridgeTradePayload,
    ) {
        const request = {
            method: "bridge",
            params: [
                {
                    method: "execute_trade",
                    chain: chain,
                    params: [payload],
                },
            ],
        }

        return await demos.rpcCall(request, true)
    }

    /**
     * @deprecated No node implements `execute_mock_trade`; every call is
     * refused with a 400 response. Kept so existing callers still compile;
     * removed in 4.1.
     */
    async executeMockTrade(
        demos: Demos,
        chain: string,
        payload: RubicTradeWirePayload,
    ) {
        const request = {
            method: "bridge",
            params: [
                {
                    method: "execute_mock_trade",
                    chain: chain,
                    params: [payload],
                },
            ],
        }

        return await demos.rpcCall(request, true)
    }
}
