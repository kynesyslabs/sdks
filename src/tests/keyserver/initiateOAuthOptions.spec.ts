/**
 * #345 - KeyServerClient.initiateOAuth no longer accepts options that were
 * silently ignored. Previously `walletAddress` and `timeout` were accepted on
 * the init options and `defaultWalletAddress` was stored but never read, so the
 * /oauth/init request only ever carried { service, nodePubKey, scopes }. Wallet
 * proof is carried by a signed `walletBinding` instead.
 *
 * This spec locks in both halves of the fix: the request body reflects only the
 * supported option, and the dead options no longer exist on the public types.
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

    test("initiateOAuth option type excludes walletAddress and timeout", () => {
        // Compile-time guarantee: these would be type errors if the options
        // were still accepted. Keeping them in a test keeps ts-jest enforcing it.
        type InitOptions = Parameters<KeyServerClient["initiateOAuth"]>[1]
        type HasWalletAddress = "walletAddress" extends keyof NonNullable<InitOptions>
            ? true
            : false
        type HasTimeout = "timeout" extends keyof NonNullable<InitOptions>
            ? true
            : false

        const walletAddressRejected: HasWalletAddress = false
        const timeoutRejected: HasTimeout = false

        expect(walletAddressRejected).toBe(false)
        expect(timeoutRejected).toBe(false)
    })

    test("timeout lives on verify options, not the init request", () => {
        // timeout is a client-side polling concern of verifyOAuth only.
        type VerifyHasTimeout = "timeout" extends keyof OAuthVerifyOptions
            ? true
            : false
        const verifyHasTimeout: VerifyHasTimeout = true
        expect(verifyHasTimeout).toBe(true)

        type InitHasTimeout = "timeout" extends keyof OAuthInitOptions
            ? true
            : false
        const initHasTimeout: InitHasTimeout = false
        expect(initHasTimeout).toBe(false)
    })

    test("defaultWalletAddress is gone from the client config type", () => {
        type HasDefaultWallet =
            "defaultWalletAddress" extends keyof KeyServerClientConfig
                ? true
                : false
        const hasDefaultWallet: HasDefaultWallet = false
        expect(hasDefaultWallet).toBe(false)
    })
})
