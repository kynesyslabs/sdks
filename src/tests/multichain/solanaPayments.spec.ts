import {
    Keypair,
    SystemInstruction,
    TransactionMessage,
    VersionedTransaction,
} from "@solana/web3.js"
import { SOLANA } from "@/multichain/core/solana"

const chain = new SOLANA("http://localhost:8899")
chain.wallet = Keypair.generate()
const receiver = Keypair.generate().publicKey.toBase58()

beforeAll(() => {
    jest.spyOn(chain.provider, "getLatestBlockhash").mockResolvedValue({
        blockhash: receiver,
        lastValidBlockHeight: 10,
    })
})

function transferLamports(bytes: Uint8Array): bigint {
    const { message } = VersionedTransaction.deserialize(bytes)
    const [instruction] = TransactionMessage.decompile(message).instructions
    return SystemInstruction.decodeTransfer(instruction).lamports
}

test("prepares a single 15-lamport payment", async () => {
    const bytes = await chain.preparePay(receiver, "0.000000015")
    expect(transferLamports(bytes)).toBe(15n)
})

test("preserves exact string and numeric amounts in a batch", async () => {
    const payments = await chain.preparePays([
        { address: receiver, amount: "9007199.254740993" },
        { address: receiver, amount: 2e-9 },
    ])
    expect(payments.map(transferLamports)).toEqual([9007199254740993n, 2n])
})

test.each(["0.0000000001", "-1", "18446744073.709551616"])(
    "rejects a payment outside the lamport range: %s",
    async amount => {
        await expect(chain.preparePay(receiver, amount)).rejects.toThrow(RangeError)
    },
)
