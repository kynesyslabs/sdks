import { once } from "node:events"
import { createServer } from "node:http"
import { Demos } from "@/websdk"

// A dispatched nodeCall can return HTTP 200 with an RPC-level refusal.
// Exercise call()'s unwrapping rather than mocking the typed reader.
async function withReply(
    result: number,
    response: number | string | null,
    read: (client: Demos) => Promise<void>,
) {
    const calls: string[] = []
    const server = createServer((req, res) => {
        if (req.method === "GET") {
            res.end("ok")
            return
        }
        let body = ""
        req.on("data", chunk => (body += chunk))
        req.on("end", () => {
            const { method, params } = JSON.parse(body)
            calls.push(`${method}:${params[0].message}`)
            res.end(
                JSON.stringify({
                    result,
                    response,
                    require_reply: false,
                    extra: result === 200 ? null : { message: "not ready" },
                }),
            )
        })
    })
    server.listen(0, "127.0.0.1")
    try {
        await once(server, "listening")
        const address = server.address()
        if (!address || typeof address === "string") throw new Error("No port")
        const demos = new Demos()
        await demos.connect(`http://127.0.0.1:${address.port}`)
        await read(demos)
        return calls
    } finally {
        server.closeAllConnections()
        await new Promise<void>(resolve => server.close(() => resolve()))
    }
}

it.each(["getLastBlockNumber", "getLastBlockHash"] as const)(
    "%s rejects STATE_NOT_READY without changing raw nodeCall",
    async method => {
        const calls = await withReply(503, "STATE_NOT_READY", async demos => {
            await expect(demos.nodeCall(method)).resolves.toBe(
                "STATE_NOT_READY",
            )
            await expect(demos[method]()).rejects.toThrow(
                `${method}: STATE_NOT_READY`,
            )
        })
        expect(calls).toEqual([`nodeCall:${method}`, `nodeCall:${method}`])
    },
)

it("accepts height zero", async () => {
    const calls = await withReply(200, 0, async demos => {
        await expect(demos.getLastBlockNumber()).resolves.toBe(0)
    })
    expect(calls).toEqual(["nodeCall:getLastBlockNumber"])
})

it.each([null, "ab".repeat(32)])("accepts a hash or null: %s", async hash => {
    const calls = await withReply(200, hash, async demos => {
        await expect(demos.getLastBlockHash()).resolves.toBe(hash)
    })
    expect(calls).toEqual(["nodeCall:getLastBlockHash"])
})
