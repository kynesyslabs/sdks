import { testSecret } from "@/tests/utils/testSecrets"

// Testnet wallets for the networked multichain specs. The keys come from the
// environment (see testSecrets.ts); use disposable testnet wallets only.
type TestWallet = { readonly privateKey: string; readonly password?: string }

function wallet(keyVar: string, passwordVar?: string): TestWallet {
    const entry = {} as TestWallet
    Object.defineProperty(entry, "privateKey", { enumerable: true, get: () => testSecret(keyVar) })
    if (passwordVar) {
        Object.defineProperty(entry, "password", { enumerable: true, get: () => testSecret(passwordVar) })
    }
    return entry
}

export const wallets: { [key: string]: TestWallet } = {
    egld: wallet("DEMOS_TEST_EGLD_KEYSTORE", "DEMOS_TEST_EGLD_PASSWORD"),
    xrpl: wallet("DEMOS_TEST_XRPL_SEED"),
    evm: wallet("DEMOS_TEST_EVM_PRIVATE_KEY"), // Sepolia
    ibc: wallet("DEMOS_TEST_IBC_MNEMONIC"), // Cosmos theta-testnet-001
    solana: wallet("DEMOS_TEST_SOLANA_PRIVATE_KEY"),
    ton: wallet("DEMOS_TEST_TON_MNEMONIC"),
    near: wallet("DEMOS_TEST_NEAR_MNEMONIC"),
    btc: wallet("DEMOS_TEST_BTC_WIF"),
}

export const addresses = {
    // Alt account
    // INFO: XRPL doesn't accept transfers to own account
    xrpl: "rHYu6zpqEPqVZ1K5tvmeM3mm5D7VsVrH2h",
    btc: "tb1qprxnxxp2wzqkqzvrlklghwjxaa9z3ejfg9dkcr",
}
