import { L2PSMessagingPeer } from "@/instant_messaging/L2PSMessagingPeer"

/**
 * The register proof names the subnet, so a proof seen on one subnet cannot
 * register the same key on another while its timestamp is fresh.
 */
describe("L2PSMessagingPeer register proof", () => {
    it("signs the subnet, the key and the frame's timestamp", async () => {
        const signed: string[] = []
        const peer = new L2PSMessagingPeer({
            serverUrl: "ws://unused",
            publicKey: "ab".repeat(32),
            l2psUid: "subnet_1",
            signFn: message => {
                signed.push(message)
                return "cd".repeat(64)
            },
        })
        const frames: any[] = []
        const internals = peer as any
        internals.sendFrame = (frame: any) => frames.push(frame)
        internals.waitForResponse = async () => ({ onlinePeers: [] })

        await internals.register()

        expect(frames).toHaveLength(1)
        expect(signed).toEqual([`register:subnet_1:${"ab".repeat(32)}:${frames[0].timestamp}`])
        expect(frames[0].payload).toEqual({ publicKey: "ab".repeat(32), l2psUid: "subnet_1", proof: "cd".repeat(64) })
    })
})
