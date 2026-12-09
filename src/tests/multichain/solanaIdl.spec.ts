/**
 * runAnchorProgram signs an instruction laid out by its IDL, so it takes
 * one from the RPC only when the caller allows it. Offline: no RPC is hit.
 */
import { Keypair } from "@solana/web3.js"
import { SOLANA } from "@/multichain/core/solana"

describe("SOLANA.runAnchorProgram without an idl", () => {
    it("refuses before asking the RPC for one", async () => {
        const solana = new SOLANA("http://solana.example")
        const fetched = jest.fn()
        ;(solana as any).provider = {}
        ;(solana as any).getProgramIdl = fetched
        const feePayer = Keypair.generate()

        await expect(
            solana.runAnchorProgram(Keypair.generate().publicKey.toBase58(), {
                instruction: "transfer",
                feePayer: feePayer.publicKey,
                signers: [feePayer],
            }),
        ).rejects.toThrow(/allowRpcIdl/)
        expect(fetched).not.toHaveBeenCalled()
    })
})
