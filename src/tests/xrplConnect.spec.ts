/**
 * XRPL.connect() retries a failed socket open and subscribes to the client.
 * These tests use a fake client so they never open a WebSocket.
 */
jest.mock("xrpl", () => {
    const { EventEmitter } = require("events")

    class FakeClient extends EventEmitter {
        connect = jest.fn(async () => undefined)
        disconnect = jest.fn(async () => undefined)
        request = jest.fn()
    }

    return {
        Client: FakeClient,
        Wallet: class Wallet {},
        xrpToDrops: (amount: unknown) => String(amount),
        convertStringToHex: (value: string) => value,
    }
})

import { XRPL } from "@/multichain/core/xrp"

function attempts(chain: XRPL): jest.Mock {
    return chain.provider.connect as unknown as jest.Mock
}

describe("XRPL.connect", () => {
    let log: jest.SpyInstance

    beforeEach(() => {
        log = jest.spyOn(console, "log").mockImplementation(() => undefined)
    })

    afterEach(() => {
        log.mockRestore()
    })

    it("returns true when the socket opens on the first attempt", async () => {
        const chain = new XRPL("wss://xrpl.example")

        await expect(chain.connect(false)).resolves.toBe(true)

        expect(chain.connected).toBe(true)
        expect(attempts(chain)).toHaveBeenCalledTimes(1)
    })

    it("returns true when a later attempt opens the socket", async () => {
        const chain = new XRPL("wss://xrpl.example")
        attempts(chain)
            .mockRejectedValueOnce(new Error("connection reset"))
            .mockResolvedValueOnce(undefined)

        await expect(chain.connect(false)).resolves.toBe(true)

        expect(chain.connected).toBe(true)
        expect(attempts(chain)).toHaveBeenCalledTimes(2)
    })

    it("returns false after three failed attempts", async () => {
        const chain = new XRPL("wss://xrpl.example")
        attempts(chain).mockRejectedValue(new Error("connection refused"))

        await expect(chain.connect(false)).resolves.toBe(false)

        expect(chain.connected).toBe(false)
        expect(attempts(chain)).toHaveBeenCalledTimes(3)
    })

    it("keeps a single listener for each connection event across reconnects", async () => {
        const chain = new XRPL("wss://xrpl.example")

        await chain.connect(true)
        await chain.connect(true)

        expect(chain.provider.listenerCount("connected")).toBe(1)
        expect(chain.provider.listenerCount("disconnected")).toBe(1)
        expect(chain.provider.listenerCount("error")).toBe(1)

        chain.provider.emit("connected")
        chain.provider.emit("error", "E_CONN", "reset", {})

        expect(log).toHaveBeenCalledTimes(2)
        expect(log).toHaveBeenCalledWith("Successfully connected to XRPL.")
        expect(log).toHaveBeenCalledWith("XRPL Client Error: E_CONN, reset")
    })

    it("drops the reconnect listener when reconnect is disabled", async () => {
        const chain = new XRPL("wss://xrpl.example")

        await chain.connect(true)
        await chain.connect(false)

        expect(chain.provider.listenerCount("connected")).toBe(1)
        expect(chain.provider.listenerCount("error")).toBe(1)
        expect(chain.provider.listenerCount("disconnected")).toBe(0)
    })

    it("stores the result of a successful reconnect retry", async () => {
        const chain = new XRPL("wss://xrpl.example")
        await chain.connect(true)
        const [onDisconnect] = chain.provider.listeners("disconnected") as Array<
            (code: number) => Promise<void>
        >
        attempts(chain).mockReset()
        attempts(chain)
            .mockRejectedValueOnce(new Error("connection reset"))
            .mockResolvedValueOnce(undefined)

        await onDisconnect(1006)

        expect(chain.connected).toBe(true)
        expect(attempts(chain)).toHaveBeenCalledTimes(2)
        expect(chain.provider.listenerCount("disconnected")).toBe(1)
    })
})
