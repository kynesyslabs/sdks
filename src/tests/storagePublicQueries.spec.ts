import axios from "axios"
import { StorageProgram } from "../storage/StorageProgram"

const rpc = "https://node.invalid/rpc/?network=test"
const storageAddress = "stor-" + "a".repeat(40)
const row = { storageAddress, owner: "owner", encoding: "json", data: { value: 1 } }

afterEach(() => jest.restoreAllMocks())

test("reads a public program through the node's GET route without asserting a wallet identity", async () => {
    const get = jest.spyOn(axios, "get").mockResolvedValue({ data: { success: true, ...row } })
    expect(await StorageProgram.getByAddress(rpc, storageAddress)).toMatchObject(row)
    expect(get).toHaveBeenCalledWith(`https://node.invalid/rpc/storage-program/${storageAddress}?network=test`)
    get.mockRejectedValueOnce({ isAxiosError: true, response: { status: 404 } })
    expect(await StorageProgram.getByAddress(rpc, storageAddress)).toBeNull()
})

test("searches by encoded name and reads the programs array from the HTTP response", async () => {
    const get = jest.spyOn(axios, "get").mockResolvedValue({ data: { success: true, programs: [row], count: 1 } })
    const name = "bindings/a & b"
    expect(await StorageProgram.searchByName(rpc, name, { exactMatch: true, limit: 4, offset: 0 })).toEqual([row])
    expect(get).toHaveBeenCalledWith("https://node.invalid/rpc/storage-program/search?network=test&q=bindings%2Fa+%26+b&exact=true&limit=4&offset=0")
    get.mockResolvedValueOnce({ data: { success: true, programs: [] } })
    expect(await StorageProgram.searchByName(rpc, name)).toEqual([])
})

test("rejects identity-bound requests before making a public request", async () => {
    const get = jest.spyOn(axios, "get")
    await expect(StorageProgram.getByAddress(rpc, storageAddress, "owner")).rejects.toThrow("connected wallet")
    await expect(StorageProgram.searchByName(rpc, "bindings", { identity: "owner" })).rejects.toThrow("public searches")
    expect(get).not.toHaveBeenCalled()
})

test.each([403, 500])("propagates HTTP %i for reads and searches", async (status) => {
    const error = { isAxiosError: true, response: { status } }
    jest.spyOn(axios, "get").mockRejectedValue(error)
    await expect(StorageProgram.getByAddress(rpc, storageAddress)).rejects.toBe(error)
    await expect(StorageProgram.searchByName(rpc, "bindings")).rejects.toBe(error)
})

test("rejects failed and malformed successful HTTP responses", async () => {
    const get = jest.spyOn(axios, "get")
    for (const data of [{ success: false }, { success: true, storageAddress: "different" }]) {
        get.mockResolvedValueOnce({ data })
        await expect(StorageProgram.getByAddress(rpc, storageAddress)).rejects.toThrow("invalid program")
    }
    for (const data of [{ success: false, programs: [] }, { success: true, programs: {} }]) {
        get.mockResolvedValueOnce({ data })
        await expect(StorageProgram.searchByName(rpc, "bindings")).rejects.toThrow("invalid program list")
    }
})
