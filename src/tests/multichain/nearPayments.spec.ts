import { KeyPair } from "near-api-js"
import { NEAR } from "@/multichain/core/near"

jest.mock("@/websdk", () => jest.requireActual("@/websdk/utils/required"))

test("NEAR payments preserve each yoctoNEAR when preparing transfer actions", async () => {
    const chain = new NEAR("http://localhost")
    chain.wallet = KeyPair.fromRandom("ed25519")
    chain.accountId = "sender.testnet"
    const sign = jest.spyOn(chain, "signTransactions").mockResolvedValue([])

    await chain.preparePays([
        { address: "first.testnet", amount: "1.000000000000000000000001" },
        { address: "second.testnet", amount: "0.5" },
    ])

    const [transactions] = sign.mock.calls[0]
    expect(transactions.map(tx => tx.actions[0].transfer.deposit.toString())).toEqual([
        "1000000000000000000000001",
        "500000000000000000000000",
    ])
})
