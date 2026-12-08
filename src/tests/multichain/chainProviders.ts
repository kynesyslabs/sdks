import { getHttpEndpoint } from "@orbs-network/ton-access"
import { clusterApiUrl } from "@solana/web3.js"

const TEN_TESTNET_ORIGIN = "https://testnet.ten.xyz/v1/"

/**
 * TEN testnet refuses an RPC call that has no query token. The token is a
 * credential, so networked specs supply it through the environment. Reading
 * the URL while that variable is unset throws and names the variable.
 */
function tenTestnetRpcUrl(envName: string): string {
    const token = process.env[envName]?.trim()
    if (!token) {
        throw new Error(
            `${envName} is unset. Networked TEN specs need this RPC query token.`,
        )
    }
    const url = new URL(TEN_TESTNET_ORIGIN)
    url.searchParams.set("token", token)
    return url.href
}

/**
 * Solana mainnet in this fixture was a dedicated RPC host. The host is a
 * credential, so networked specs pass the whole URL in the environment.
 */
function solanaMainnetRpcUrl(): string {
    const url = process.env.SOLANA_MAINNET_RPC_URL?.trim()
    if (!url) {
        throw new Error(
            "SOLANA_MAINNET_RPC_URL is unset. Networked Solana mainnet specs need an RPC URL.",
        )
    }
    return url
}

export default {
    eth: {
        // Using a public endpoint avoids auth issues during CI read-only tests
        mainnet: "https://ethereum.publicnode.com",
        sepolia: "https://ethereum-sepolia-rpc.publicnode.com",
        goerli: "https://ethereum-goerli.publicnode.com",
    },
    ten: {
        mainnet: "",
        get testnet() {
            return tenTestnetRpcUrl("TEN_TESTNET_RPC_TOKEN")
        },
        get testnetAlt() {
            return tenTestnetRpcUrl("TEN_TESTNET_ALT_RPC_TOKEN")
        },
    },
    xrpl: {
        mainnet: "wss://s1.ripple.com:51234/",
        testnet: "wss://s.altnet.rippletest.net:51233/",
    },
    egld: {
        mainnet: "https://api.multiversx.com",
        testnet: "https://testnet-api.multiversx.com",
    },
    filecoin: {
        mainnet: "https://rpc.ankr.com/filecoin",
        calibration: "https://rpc.ankr.com/filecoin_testnet",
        testnet: "https://rpc.ankr.com/filecoin_testnet",
    },
    ibc: {
        // Stargaze 👇
        mainnet: "https://stargaze-rpc.publicnode.com:443",
        testnet: "https://rpc.elgafar-1.stargaze-apis.com",
    },
    solana: {
        get mainnet() {
            return solanaMainnetRpcUrl()
        },
        //TODO: Change to testnet when we have a testnet faucet
        // using devnet as testnet faucet is broken 👇
        testnet: clusterApiUrl("devnet"),
        devnet: clusterApiUrl("devnet"),
    },
    ton: {
        get mainnet() {
            return getHttpEndpoint({ network: "mainnet" })
        },
        get testnet() {
            return getHttpEndpoint({ network: "testnet" })
        },
    },
    near: {
        mainnet: "https://rpc.near.org",
        testnet: "https://rpc.testnet.near.org",
    },
    btc: {
        mainnet: "https://blockstream.info/api",
        testnet: "https://blockstream.info/testnet/api",
    },
    tron: {
        mainnet: "https://api.trongrid.io",
        testnet: "https://api.shasta.trongrid.io",
        shasta: "https://api.shasta.trongrid.io",
        nile: "https://nile.trongrid.io",
    },
}
