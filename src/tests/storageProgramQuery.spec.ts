import axios from "axios"
import {
    StorageProgram,
    StorageProgramQueryError,
} from "@/storage/StorageProgram"

const RPC = "http://127.0.0.1:9"

function envelope(result: number, response: unknown) {
    return { data: { result, response } } as Awaited<ReturnType<typeof axios.post>>
}

function httpError(status: number) {
    return new axios.AxiosError(
        `HTTP ${status}`,
        axios.AxiosError.ERR_BAD_RESPONSE,
        undefined,
        undefined,
        {
            status,
            statusText: "error",
            data: {},
            headers: {},
            config: { headers: {} } as never,
        },
    )
}

describe("StorageProgram nodeCall reliability", () => {
    let post: jest.SpiedFunction<typeof axios.post>

    beforeEach(() => {
        post = jest.spyOn(axios, "post")
    })

    afterEach(() => {
        post.mockRestore()
    })

    test("posts with an explicit deadline and abort signal", async () => {
        post.mockResolvedValueOnce(envelope(200, null))

        await StorageProgram.getByAddress(RPC, "stor-missing")

        expect(post).toHaveBeenCalledWith(
            RPC,
            expect.objectContaining({
                method: "nodeCall",
                params: [
                    expect.objectContaining({ message: "getStorageProgram" }),
                ],
            }),
            expect.objectContaining({
                timeout: StorageProgram.NODE_CALL_TIMEOUT_MS,
                signal: expect.any(AbortSignal),
            }),
        )
        expect(StorageProgram.NODE_CALL_TIMEOUT_MS).toBe(120_000)
    })

    test("aborts a hung nodeCall when the deadline passes", async () => {
        post.mockImplementation((_url, _body, config) => {
            const signal = (config as { signal?: AbortSignal } | undefined)?.signal
            return new Promise((_resolve, reject) => {
                signal?.addEventListener("abort", () => {
                    reject(new axios.CanceledError("storage nodeCall deadline"))
                })
            })
        })

        await expect(
            (
                StorageProgram as unknown as {
                    nodeCall: (
                        rpcUrl: string,
                        message: string,
                        data: Record<string, unknown>,
                        timeoutMs: number,
                    ) => Promise<unknown>
                }
            ).nodeCall(RPC, "getStorageProgram", {}, 40),
        ).rejects.toBeInstanceOf(axios.CanceledError)
    })

    test("returns null only for a confirmed miss", async () => {
        post.mockResolvedValueOnce(envelope(200, null))
        await expect(
            StorageProgram.getByAddress(RPC, "stor-missing"),
        ).resolves.toBeNull()

        post.mockResolvedValueOnce(
            envelope(200, {
                storageAddress: "stor-1",
                owner: "demos1owner",
                programName: "cfg",
                encoding: "json",
                storageLocation: "onchain",
                sizeBytes: 4,
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            }),
        )
        await expect(
            StorageProgram.getByAddress(RPC, "stor-1"),
        ).resolves.toMatchObject({ storageAddress: "stor-1" })

        post.mockRejectedValueOnce(httpError(404))
        await expect(StorageProgram.getAll(RPC, "stor-missing")).resolves.toBeNull()

        post.mockRejectedValueOnce(httpError(404))
        await expect(StorageProgram.getFields(RPC, "stor-missing")).resolves.toBeNull()
    })

    test("returns an empty list only when the node confirms it", async () => {
        post.mockResolvedValueOnce(envelope(200, []))
        await expect(StorageProgram.getByOwner(RPC, "demos1owner")).resolves.toEqual([])

        post.mockResolvedValueOnce(envelope(200, null))
        await expect(
            StorageProgram.searchByName(RPC, "missing"),
        ).resolves.toEqual([])

        post.mockResolvedValueOnce(
            envelope(200, [
                {
                    storageAddress: "stor-1",
                    programName: "cfg",
                    encoding: "json",
                    sizeBytes: 4,
                    storageLocation: "onchain",
                    createdAt: "2026-01-01T00:00:00.000Z",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                },
            ]),
        )
        await expect(StorageProgram.getByOwner(RPC, "demos1owner")).resolves.toHaveLength(1)
    })

    test("propagates transport failures and non-200 envelopes", async () => {
        post.mockRejectedValueOnce(new axios.AxiosError("refused", "ECONNREFUSED"))
        await expect(StorageProgram.getByOwner(RPC, "demos1owner")).rejects.toMatchObject({
            code: "ECONNREFUSED",
        })

        post.mockRejectedValueOnce(httpError(503))
        await expect(StorageProgram.searchByName(RPC, "cfg")).rejects.toBeInstanceOf(
            axios.AxiosError,
        )

        post.mockResolvedValueOnce(envelope(500, null))
        await expect(StorageProgram.getByAddress(RPC, "stor-1")).rejects.toBeInstanceOf(
            StorageProgramQueryError,
        )

        post.mockResolvedValueOnce(envelope(404, null))
        await expect(StorageProgram.getFields(RPC, "stor-1")).rejects.toMatchObject({
            resultCode: 404,
        })

        post.mockResolvedValueOnce(envelope(200, { not: "a list" }))
        await expect(StorageProgram.searchByName(RPC, "cfg")).rejects.toBeInstanceOf(
            StorageProgramQueryError,
        )

        post.mockRejectedValueOnce(new axios.AxiosError("reset", "ECONNRESET"))
        await expect(
            StorageProgram.getValue(RPC, "stor-1", "theme"),
        ).rejects.toMatchObject({ code: "ECONNRESET" })

        post.mockRejectedValueOnce(httpError(500))
        await expect(
            StorageProgram.getItem(RPC, "stor-1", "users", 0),
        ).rejects.toBeInstanceOf(axios.AxiosError)

        post.mockResolvedValueOnce(envelope(503, null))
        await expect(
            StorageProgram.hasField(RPC, "stor-1", "theme"),
        ).rejects.toMatchObject({ resultCode: 503 })

        post.mockResolvedValueOnce({ data: "not-json-envelope" } as Awaited<
            ReturnType<typeof axios.post>
        >)
        await expect(
            StorageProgram.getFieldType(RPC, "stor-1", "theme"),
        ).rejects.toBeInstanceOf(StorageProgramQueryError)
    })
})
