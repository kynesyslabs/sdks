import { Identities } from "@/abstraction"
import { Demos, DemosWebAuth } from "@/websdk"
import { testSecret } from "@/tests/utils/testSecrets"

describe("IDENTITIES PQC", () => {
    // let rpc = "https://node2.demos.sh"
    const rpc = "http://localhost:53550"
    const demos = new Demos()
    const identities = new Identities()

    beforeAll(async () => {
        const identity = new DemosWebAuth()
        await identity.login(testSecret("DEMOS_TEST_PRIVATE_KEY"))
        await demos.connect(rpc)
        await demos.connectWallet(identity.keypair.privateKey)
    })

    test.only("Adding PQC identities", async () => {
        const validityData = await identities.bindPqcIdentity(demos, "all")
        expect(validityData.result).toBe(200)

        const res = await demos.broadcast(validityData)
        console.log(res)

        expect(res.result).toBe(200)
    })

    test.only("Removing PQC identities", async () => {
        const validityData = await identities.removePqcIdentity(demos, "all")
        expect(validityData.result).toBe(200)

        const res = await demos.broadcast(validityData)
        console.log(res)

        expect(res.result).toBe(200)
    })
})
