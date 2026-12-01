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
    get.mockResolvedValueOnce({ data: { success: false } })
    expect(await StorageProgram.searchByName(rpc, name)).toEqual([])
})

test("rejects identity-bound requests before making a public request", async () => {
    const get = jest.spyOn(axios, "get")
    await expect(StorageProgram.getByAddress(rpc, storageAddress, "owner")).rejects.toThrow("connected wallet")
    await expect(StorageProgram.searchByName(rpc, "bindings", { identity: "owner" })).rejects.toThrow("public searches")
    expect(get).not.toHaveBeenCalled()
})
