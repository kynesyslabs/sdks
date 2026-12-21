import { demos } from "@/websdk"

import { DemosWebAuth } from "@/websdk"

describe("COMMUNICATION TESTS", () => {
    beforeAll(async () => {
        const rpc_url = "https://node2.demos.sh"
        await demos.connect(rpc_url)
    })

    test.skip("getLastBlockHash", async () => {
        // const txs = await demos.getAllTxs()
        // console.log(txs)

        // const txHash = txs[0].hash
        // console.log("txHash: ", txHash)

        // const tx = await demos.getTxByHash(txHash)
        // console.log("tx: ", tx)

        // =================

        const blockhash = await demos.getLastBlockHash()

        expect(typeof blockhash).toBe("string")
        console.log("blockhash:", blockhash)

        const block = await demos.getBlockByHash(blockhash)
        console.log("block:", block)
    })

    test.skip("getAddressInfo", async () => {
        const res = await demos.getAddressInfo("X-USER-1")
        console.log("res:", res)
    })

    test.skip("getBlockByNumber", async () => {
        const latestBlock = await demos.getLastBlockNumber()
        console.log("latestBlock:", latestBlock)

        const block = await demos.getBlockByNumber(latestBlock)
        console.log("type of block", typeof block)
        console.log("block:", block)
    })


    test.only("demos.connectWallet", async () => {
        const mnemonic =
            "legal winner thank year wave sausage worth useful legal winner thank yellow"

        const publicKey = await demos.connectWallet(mnemonic)
        expect(publicKey).toBe("0xaac8381cb0f464a48ddb8ef8829829de69ae8236b9318ed481c8d6589b6895bb")
    })

})
