import type { Demos } from "@/websdk"
import type { NetworkInfo } from "@/denomination/networkInfo"

/**
 * A node that reports no fork active: the legacy wire format. Specs that
 * stub the node and sign offline state it explicitly, since the SDK no
 * longer signs for a node that never answered `getNetworkInfo`.
 */
export const LEGACY_NETWORK_INFO: NetworkInfo = {
    forks: {
        osDenomination: { activationHeight: null, activated: false, currentHeight: 100 },
    },
}

export function useLegacyNetwork(demos: Demos): void {
    ;(demos as any).getNetworkInfo = async () => LEGACY_NETWORK_INFO
}
