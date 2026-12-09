import { NEAR } from "@/multichain/core/near"

/**
 * Offline regression test for #323.
 *
 * - create() must forward an optional networkId to the constructor.
 * - connectWallet() must not clobber the configured networkId with undefined
 *   when the caller omits it (`options?.networkId ?? this.networkId`).
 *
 * An empty rpc_url is used so create() skips the networked connect() call.
 */
describe("NEAR networkId handling (offline, #323)", () => {
    // Valid ed25519 NEAR key used for local key handling only (no network).
    const privateKey =
        "ed25519:4QRNiJk7A584sU3aV1xhqdbdairYJybjHwo8h6F2advriyVu2JMoz319HK5dKAGJq9z78s7ntw2JVeBYybZ4r4Ec"
    const accountId = "cwilvx.testnet"

    test("create() defaults networkId to testnet", async () => {
        const instance = await NEAR.create("")
        expect(instance.networkId).toBe("testnet")
    })

    test("create() forwards an explicit networkId to the constructor", async () => {
        const instance = await NEAR.create("", "mainnet")
        expect(instance.networkId).toBe("mainnet")
    })

    test("connectWallet keeps the configured networkId when options omit it", async () => {
        const instance = await NEAR.create("", "mainnet")
        await instance.connectWallet(privateKey, { accountId })
        expect(instance.networkId).toBe("mainnet")
    })

    test("connectWallet still honours an explicit networkId override", async () => {
        const instance = await NEAR.create("", "mainnet")
        await instance.connectWallet(privateKey, {
            accountId,
            networkId: "testnet",
        })
        expect(instance.networkId).toBe("testnet")
    })
})
