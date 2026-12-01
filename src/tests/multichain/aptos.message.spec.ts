import { Account } from "@aptos-labs/ts-sdk"
import { APTOS } from "@/multichain/core/aptos"

describe("Aptos message signatures", () => {
    const chain = new APTOS()
    chain.account = Account.generate()

    test.each(["abcd", "0x1234", "café"])("verifies signed text %s", async message => {
        const signature = await chain.signMessage(message)
        expect(await chain.verifyMessage(message, signature, chain.getPublicKey())).toBe(true)
    })
})
