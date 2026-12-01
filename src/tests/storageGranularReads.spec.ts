import axios from "axios"
import { StorageProgram } from "../storage/StorageProgram"

const rpc = "https://node.invalid/api/?network=test"
const address = "stor-" + "a".repeat(40)
const field = "a/b?% ü"
const base = "https://node.invalid/api/storage-program/" + address
const encodedField = "a%2Fb%3F%25%20%C3%BC"
const envelope = { success: true, storageAddress: address }

afterEach(() => jest.restoreAllMocks())

test("requests the field list and derives its count", async () => {
    const get = jest.spyOn(axios, "get").mockResolvedValue({ data: { ...envelope, fields: [field, ""] } })
    expect(await StorageProgram.getFields(rpc, address)).toEqual({ fields: [field, ""], count: 2 })
    expect(get).toHaveBeenCalledWith(base + "/fields?network=test")
})

test.each([
    ["number", 0], ["boolean", false], ["string", ""], ["array", [1]], ["object", {}], ["null", null], ["undefined", undefined],
])("reads a %s field and its type", async (type, value) => {
    const get = jest.spyOn(axios, "get").mockResolvedValue({ data: { ...envelope, field, type, value } })
    expect(await StorageProgram.getValue(rpc, address, field)).toEqual({ field, type, value })
    expect(await StorageProgram.getFieldType(rpc, address, field)).toEqual({ field, type })
    expect(get.mock.calls).toEqual([
        [base + "/field/" + encodedField + "?network=test"],
        [base + "/type/" + encodedField + "?network=test"],
    ])
})

test("returns a false existence result and the complete public program with metadata", async () => {
    const program = { ...envelope, owner: "owner", encoding: "binary", data: "AA==" }
    const get = jest.spyOn(axios, "get")
        .mockResolvedValueOnce({ data: { ...envelope, field, exists: false } })
        .mockResolvedValueOnce({ data: program })
    expect(await StorageProgram.hasField(rpc, address, field)).toEqual({ field, exists: false })
    expect(await StorageProgram.getAll(rpc, address)).toEqual(program)
    expect(get.mock.calls).toEqual([[base + "/has/" + encodedField + "?network=test"], [base + "?network=test"]])
})

test("resolves negative indices and length from one array snapshot", async () => {
    const get = jest.spyOn(axios, "get").mockResolvedValue({ data: { ...envelope, field, type: "array", value: [false, null] } })
    expect(await StorageProgram.getItem(rpc, address, field, -1)).toEqual({ field, index: 1, value: null, arrayLength: 2 })
    expect(get.mock.calls).toEqual([[base + "/field/" + encodedField + "?network=test"]])
    expect(await StorageProgram.getItem(rpc, address, field, 2)).toBeNull()
    await expect(StorageProgram.getItem(rpc, address, field, 0.5)).rejects.toThrow("safe integer")
})

const operations = [
    (identity?: string) => StorageProgram.getFields(rpc, address, identity),
    (identity?: string) => StorageProgram.getValue(rpc, address, field, identity),
    (identity?: string) => StorageProgram.getItem(rpc, address, field, 0, identity),
    (identity?: string) => StorageProgram.hasField(rpc, address, field, identity),
    (identity?: string) => StorageProgram.getFieldType(rpc, address, field, identity),
    (identity?: string) => StorageProgram.getAll(rpc, address, identity),
]

test("distinguishes missing data from HTTP failures and rejects unsigned identities", async () => {
    const get = jest.spyOn(axios, "get")
    for (const operation of operations) await expect(operation("owner")).rejects.toThrow("connected wallet")
    expect(get).not.toHaveBeenCalled()
    for (const operation of operations) {
        get.mockRejectedValueOnce({ isAxiosError: true, response: { status: 404 } })
        expect(await operation()).toBeNull()
        for (const status of [400, 403, 500]) {
            const error = { isAxiosError: true, response: { status } }
            get.mockRejectedValueOnce(error)
            await expect(operation()).rejects.toBe(error)
        }
    }
})

test("rejects malformed responses", async () => {
    jest.spyOn(axios, "get").mockResolvedValue({ data: envelope })
    for (const operation of operations.slice(0, 5)) await expect(operation()).rejects.toThrow("Invalid storage")
})

test.each(["", ".", ".."])("reads literal field %j from the requested public program", async (key) => {
    const get = jest.spyOn(axios, "get").mockResolvedValue({
        data: { ...envelope, encoding: "json", data: { [key]: [false, null] } },
    })
    expect(await StorageProgram.getValue(rpc, address, key)).toEqual({ field: key, value: [false, null], type: "array" })
    expect(await StorageProgram.hasField(rpc, address, key)).toEqual({ field: key, exists: true })
    expect(await StorageProgram.getFieldType(rpc, address, key)).toEqual({ field: key, type: "array" })
    expect(await StorageProgram.getItem(rpc, address, key, -1)).toEqual({ field: key, index: 1, value: null, arrayLength: 2 })
    expect(get.mock.calls).toEqual(Array(4).fill([base + "?network=test"]))

    get.mockResolvedValue({ data: { ...envelope, encoding: "json", data: Object.create({ [key]: true }) } })
    expect(await StorageProgram.getValue(rpc, address, key)).toBeNull()
    expect(await StorageProgram.hasField(rpc, address, key)).toEqual({ field: key, exists: false })
    get.mockResolvedValue({ data: { ...envelope, encoding: "binary", data: "AA==" } })
    await expect(StorageProgram.getValue(rpc, address, key)).rejects.toThrow("JSON object")
    expect(await StorageProgram.hasField(rpc, address, key)).toEqual({ field: key, exists: false })
    get.mockRejectedValue({ isAxiosError: true, response: { status: 404 } })
    expect(await StorageProgram.hasField(rpc, address, key)).toBeNull()
    expect(await StorageProgram.getFieldType(rpc, address, key)).toBeNull()
})
