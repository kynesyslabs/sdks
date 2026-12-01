import axios from "axios"
import { StorageProgram } from "../storage/StorageProgram"

const rpc = "https://node.invalid/rpc/?network=test"
const owner = "0x" + "a".repeat(64)

afterEach(() => jest.restoreAllMocks())

test("reads public metadata for the owner, using only the owner as the GCR argument", async () => {
    const metadata = {
        storageAddress: "stor-" + "b".repeat(40),
        programName: "config",
        encoding: "json",
        sizeBytes: 14,
        storageLocation: "onchain",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
    }
    const program = { ...metadata, data: { version: 1 }, acl: { mode: "public" } }
    const post = jest.spyOn(axios, "post").mockResolvedValue({ data: { result: 200, response: [program] } })
    await expect(StorageProgram.getByOwner(rpc, owner)).resolves.toEqual([metadata])
    expect(post).toHaveBeenCalledWith(rpc, {
        method: "gcr_routine",
        params: [{ method: "getStorageProgramsByOwner", params: [owner] }],
    })
    post.mockResolvedValueOnce({ data: { result: 200, response: [] } })
    await expect(StorageProgram.getByOwner(rpc, owner)).resolves.toEqual([])
})

test("rejects identity-scoped owner listings before dispatch", async () => {
    const post = jest.spyOn(axios, "post")
    await expect(StorageProgram.getByOwner(rpc, owner, owner)).rejects.toThrow("public listings")
    expect(post).not.toHaveBeenCalled()
})

test("distinguishes failed or malformed owner listings from empty lists", async () => {
    const post = jest.spyOn(axios, "post")
    for (const data of [{ result: 500, response: [] }, { result: 200, response: "unknown message" }]) {
        post.mockResolvedValueOnce({ data })
        await expect(StorageProgram.getByOwner(rpc, owner)).rejects.toThrow("invalid program list")
    }
    post.mockResolvedValueOnce({ data: { result: 200, response: [{ programName: "missing fields" }] } })
    await expect(StorageProgram.getByOwner(rpc, owner)).rejects.toThrow("invalid program metadata")
    const failure = new Error("temporary network failure")
    post.mockRejectedValueOnce(failure)
    await expect(StorageProgram.getByOwner(rpc, owner)).rejects.toBe(failure)
})
