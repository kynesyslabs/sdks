/**
 * IBC and MultiversX sign only for the chain the caller named, whatever the
 * RPC reports, and an IBC connection is owned by the latest connect.
 * Offline: providers and signing clients are stand-ins.
 */
import { afterEach, describe, expect, it, jest } from "@jest/globals"
import { SigningStargateClient, StargateClient } from "@cosmjs/stargate"
import { Address, Transaction } from "@multiversx/sdk-core"
import { AccountOnNetwork } from "@multiversx/sdk-network-providers"
import { UserSecretKey, UserSigner } from "@multiversx/sdk-wallet"

import { IBC } from "@/multichain/core/ibc"
import { MULTIVERSX } from "@/multichain/core/multiversx"
import { ChainDisconnectedError, ChainIdMismatchError } from "@/multichain/core/chainErrors"

const RPC = "http://ibc.invalid"
// Any valid secp256k1 scalar; signing here is offline
const COSMOS_KEY = "11".repeat(32)

const provider = (chainId: string) => ({ getChainId: async () => chainId }) as unknown as StargateClient

/** A signing client on `chainId` whose sign() records what it was given. */
function signingClient(chainId: string) {
    const sign = jest.fn(async (..._args: unknown[]) => ({ bodyBytes: new Uint8Array(), authInfoBytes: new Uint8Array(), signatures: [] }))
    const client = {
        getChainId: async () => chainId,
        getAccount: async () => ({ accountNumber: 7, sequence: 3 }),
        sign,
    } as unknown as SigningStargateClient
    return { client, sign }
}

const ibcTx = (ibc: IBC) => ({
    signerAddress: ibc.getAddress(),
    messages: [],
    fee: { amount: [], gas: "100000" },
    memo: "",
})

afterEach(() => {
    jest.restoreAllMocks()
})

async function ibcOn(rpcChain: string, walletChain: string, named?: string) {
    jest.spyOn(StargateClient, "connect").mockResolvedValue(provider(rpcChain))
    const signing = signingClient(walletChain)
    jest.spyOn(SigningStargateClient, "connectWithSigner").mockResolvedValue(signing.client)
    const ibc = named ? await IBC.createForChain(RPC, named) : await IBC.create(RPC)
    return { ibc, signing }
}

describe("IBC chain id", () => {
    it("is not connected when the RPC reports another chain than the one named", async () => {
        const { ibc } = await ibcOn("cosmoshub-4", "cosmoshub-4", "theta-testnet-001")
        expect(ibc.connected).toBe(false)
    })

    it("refuses a wallet whose signing client reports another chain", async () => {
        const { ibc } = await ibcOn("theta-testnet-001", "cosmoshub-4", "theta-testnet-001")
        await expect(
            ibc.connectWallet(COSMOS_KEY, { prefix: "cosmos", gasPrice: "0.025uatom" }),
        ).rejects.toBeInstanceOf(ChainIdMismatchError)
    })

    it("refuses to sign once the signing client moves to another chain", async () => {
        const { ibc, signing } = await ibcOn("theta-testnet-001", "theta-testnet-001", "theta-testnet-001")
        await ibc.connectWallet(COSMOS_KEY, { prefix: "cosmos", gasPrice: "0.025uatom" })
        ;(signing.client as unknown as { getChainId: () => Promise<string> }).getChainId = async () => "cosmoshub-4"

        await expect(ibc.signTransactions([ibcTx(ibc)])).rejects.toBeInstanceOf(ChainIdMismatchError)
        expect(signing.sign).not.toHaveBeenCalled()
    })

    it("signs for the named chain when the RPC agrees", async () => {
        const { ibc, signing } = await ibcOn("theta-testnet-001", "theta-testnet-001", "theta-testnet-001")
        await ibc.connectWallet(COSMOS_KEY, { prefix: "cosmos", gasPrice: "0.025uatom" })

        await ibc.signTransactions([ibcTx(ibc)])

        const signerInfo = signing.sign.mock.calls[0]?.[4] as { chainId: string }
        expect(signerInfo.chainId).toBe("theta-testnet-001")
    })

    it("takes the RPC's chain when none was named, and warns once", async () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
        const { ibc, signing } = await ibcOn("cosmoshub-4", "cosmoshub-4")
        await ibc.connectWallet(COSMOS_KEY, { prefix: "cosmos", gasPrice: "0.025uatom" })

        await ibc.signTransactions([ibcTx(ibc)])
        await ibc.signTransactions([ibcTx(ibc)])

        expect((signing.sign.mock.calls[0]?.[4] as { chainId: string }).chainId).toBe("cosmoshub-4")
        expect(warn.mock.calls.filter(call => String(call[0]).includes("no chain id was named"))).toHaveLength(1)
    })
})

describe("an IBC connection", () => {
    it("belongs to the latest connect: a slower, older one does not overwrite it", async () => {
        let releaseSlow: (value: StargateClient) => void = () => undefined
        const slow = new Promise<StargateClient>(resolve => (releaseSlow = resolve))
        jest
            .spyOn(StargateClient, "connect")
            .mockImplementationOnce(() => slow)
            .mockResolvedValueOnce(provider("theta-testnet-001"))
        const ibc = new IBC("")

        const first = ibc.connect("http://old.invalid")
        await ibc.connect("http://new.invalid")
        releaseSlow(provider("cosmoshub-4"))
        await first

        expect(ibc.rpc_url).toBe("http://new.invalid")
        expect(ibc.chainId).toBe("theta-testnet-001")
        expect(await (ibc.provider as StargateClient).getChainId()).toBe("theta-testnet-001")
    })

    it("rebuilds the signing client after a switch, so a wallet from the old chain does not sign", async () => {
        jest.spyOn(StargateClient, "connect")
            .mockResolvedValueOnce(provider("theta-testnet-001"))
            .mockResolvedValueOnce(provider("cosmoshub-4"))
        const oldChain = signingClient("theta-testnet-001")
        const newChain = signingClient("cosmoshub-4")
        jest.spyOn(SigningStargateClient, "connectWithSigner")
            .mockResolvedValueOnce(oldChain.client)
            .mockResolvedValueOnce(newChain.client)
        jest.spyOn(console, "warn").mockImplementation(() => undefined)
        const ibc = await IBC.create(RPC)
        await ibc.connectWallet(COSMOS_KEY, { prefix: "cosmos", gasPrice: "0.025uatom" })

        ibc.setRpc("http://new.invalid")
        await ibc.connect()
        await ibc.signTransactions([ibcTx(ibc)])

        expect(oldChain.sign).not.toHaveBeenCalled()
        expect((newChain.sign.mock.calls[0]?.[4] as { chainId: string }).chainId).toBe("cosmoshub-4")
    })

    it("is dropped by setRpc, so the next connect pairs the new endpoint with its own chain", async () => {
        jest.spyOn(StargateClient, "connect").mockResolvedValueOnce(provider("cosmoshub-4"))
        const ibc = new IBC("")
        await ibc.connect("http://old.invalid")

        ibc.setRpc("http://new.invalid")

        expect(ibc.provider).toBeNull()
        expect(ibc.connected).toBe(false)
    })
})

/** A MultiversX instance whose RPC reports `rpcChain` and holds a wallet. */
async function multiversxOn(rpcChain: string, named?: string) {
    const mvx = new MULTIVERSX("http://mvx.invalid", named)
    const wallet = new UserSigner(UserSecretKey.fromString("11".repeat(32)))
    ;(mvx as unknown as { provider: unknown }).provider = {
        getNetworkConfig: async () => ({ ChainID: rpcChain }),
        getAccount: async (address: Address) =>
            new AccountOnNetwork({ address, nonce: 42 }),
    }
    mvx.wallet = wallet
    await mvx.connect()
    return mvx
}

describe("MultiversX chain id", () => {
    it("is not connected, and signs nothing, when the RPC reports another chain than the one named", async () => {
        jest.spyOn(console, "error").mockImplementation(() => undefined)
        const mvx = await multiversxOn("1", "D")
        expect(mvx.connected).toBe(false)
        await expect(mvx.preparePay("erd1qqqqqqqqqqqqqpgqd77fnev2sthnczp2lnfx0y5jdycynjfhzzgq6p3rax", "0.1")).rejects.toBeInstanceOf(
            ChainIdMismatchError,
        )
    })

    it("signs nothing for a named chain before connect has confirmed it with the RPC", async () => {
        const mvx = new MULTIVERSX("http://mvx.invalid", "D")
        mvx.wallet = new UserSigner(UserSecretKey.fromString("11".repeat(32)))
        const sender = new Address(mvx.getAddress())
        const tx = new Transaction({ sender, receiver: sender, gasLimit: 50000, chainID: "D", value: "1" })
        await expect(mvx.signTransactions([tx])).rejects.toBeInstanceOf(ChainDisconnectedError)
    })

    it("signs nothing after an endpoint switch until connect has checked the new endpoint", async () => {
        const mvx = await multiversxOn("D", "D")
        mvx.setRPC("http://other.invalid")
        const sender = new Address(mvx.getAddress())
        const tx = new Transaction({ sender, receiver: sender, gasLimit: 50000, chainID: "D", value: "1" })
        await expect(mvx.signTransactions([tx])).rejects.toBeInstanceOf(ChainDisconnectedError)
    })

    it("refuses a transaction built for another chain than the one named", async () => {
        const mvx = await multiversxOn("D", "D")
        const sender = new Address(mvx.getAddress())
        const tx = new Transaction({ sender, receiver: sender, gasLimit: 50000, chainID: "1", value: "1" })
        await expect(mvx.signTransactions([tx])).rejects.toBeInstanceOf(ChainIdMismatchError)
    })

    it("signs for the named chain when the RPC agrees", async () => {
        const mvx = await multiversxOn("D", "D")
        const [signed] = await mvx.preparePays([
            { address: "erd1qqqqqqqqqqqqqpgqd77fnev2sthnczp2lnfx0y5jdycynjfhzzgq6p3rax", amount: "0.1" },
        ])
        expect(signed.chainID).toBe("D")
        expect(signed.nonce).toBe(42)
        expect(signed.signature).toMatch(/^[0-9a-f]{128}$/)
    })
})
