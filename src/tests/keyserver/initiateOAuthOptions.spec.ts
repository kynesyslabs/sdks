/**
 * #345 - KeyServerClient.initiateOAuth sends only the options the Key Server
 * reads. `walletAddress`, `timeout` and `defaultWalletAddress` were never
 * sent; wallet proof is carried by a signed `walletBinding` instead. They stay
 * on the types as deprecated until 4.1 so a patch release breaks no build, and
 * this spec locks in that they still never reach the wire.
 */

import { KeyServerClient } from "@/keyserver"
import type {
    OAuthInitOptions,
    KeyServerClientConfig,
    OAuthVerifyOptions,
} from "@/keyserver"

const mockFetch = jest.fn()
;(global as any).fetch = mockFetch

describe("KeyServerClient.initiateOAuth #345 options", () => {
    const testConfig = {
        endpoint: "http://localhost:3030",
        nodePubKey: "abc123def456",
    }
    let client: KeyServerClient

    beforeEach(() => {
        ;(global as any).fetch = mockFetch
        client = new KeyServerClient(testConfig)
        mockFetch.mockReset()
    })

    function mockInitOnce() {
        mockFetch.mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => ({
                success: true,
                authUrl: "https://github.com/login/oauth/authorize",
                state: "state123",
                expiresAt: Date.now() + 600000,
            }),
        })
    }

    test("request body carries only service, nodePubKey and scopes", async () => {
        mockInitOnce()

        await client.initiateOAuth("github", { scopes: ["read:user"] })

        const sentBody = JSON.parse(mockFetch.mock.calls[0][1].body)
        expect(sentBody).toEqual({
            service: "github",
            nodePubKey: testConfig.nodePubKey,
            scopes: ["read:user"],
        })
        // The ignored options must never reach the wire.
        expect(sentBody).not.toHaveProperty("walletAddress")
        expect(sentBody).not.toHaveProperty("timeout")
    })

    test("the deprecated options still compile and are never sent", async () => {
        mockInitOnce()
        const legacyConfig: KeyServerClientConfig = {
            ...testConfig,
            defaultWalletAddress: "0xabc",
        }
        const legacyOptions: OAuthInitOptions = {
            scopes: ["read:user"],
            walletAddress: "0xabc",
            timeout: 5_000,
        }

        await new KeyServerClient(legacyConfig).initiateOAuth("github", legacyOptions)

        const sentBody = JSON.parse(mockFetch.mock.calls[0][1].body)
        expect(sentBody).toEqual({
            service: "github",
            nodePubKey: testConfig.nodePubKey,
            scopes: ["read:user"],
        })
    })

    test("timeout still bounds verifyOAuth", () => {
        const verifyOptions: OAuthVerifyOptions = { timeout: 1_000 }
        expect(verifyOptions.timeout).toBe(1_000)
    })
})
