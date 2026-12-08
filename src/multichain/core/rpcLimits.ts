import axios, { AxiosAdapter, AxiosError } from "axios"

import { ChainDisconnectedError, ChainRpcError, rethrowChainGuard } from "./chainErrors"

/**
 * Live limits for chain RPC calls. Read on each request so a caller can
 * tighten them without rebuilding the client. 20s and 8 MiB stop a silent
 * or hostile endpoint from hanging the process or buffering an unbounded body.
 */
export const chainRpcLimits = {
    timeoutMs: 20_000,
    maxResponseBytes: 8 * 1024 * 1024,
}

export function axiosRpcConfig(): {
    timeout: number
    maxContentLength: number
    maxBodyLength: number
} {
    return {
        timeout: chainRpcLimits.timeoutMs,
        maxContentLength: chainRpcLimits.maxResponseBytes,
        maxBodyLength: chainRpcLimits.maxResponseBytes,
    }
}

export function toChainRpcError(chain: string, error: unknown): ChainRpcError {
    if (error instanceof AxiosError) {
        if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
            return new ChainRpcError(chain, `${chain} RPC timed out`, "timeout")
        }
        if (
            typeof error.message === "string" &&
            error.message.includes("maxContentLength")
        ) {
            return new ChainRpcError(
                chain,
                `${chain} RPC response exceeded the size limit`,
                "too_large",
            )
        }
    }
    return new ChainRpcError(chain, `${chain} RPC request failed`, "failed")
}

function isAbortError(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "name" in error &&
        (error as { name?: string }).name === "AbortError"
    )
}

async function readCappedBody(
    response: Response,
    maxBytes: number,
    chain: string,
): Promise<Uint8Array> {
    const reader = response.body?.getReader()
    if (!reader) {
        const buffered = new Uint8Array(await response.arrayBuffer())
        if (buffered.byteLength > maxBytes) {
            throw new ChainRpcError(
                chain,
                `${chain} RPC response exceeded ${maxBytes} bytes`,
                "too_large",
            )
        }
        return buffered
    }

    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
            await reader.cancel()
            throw new ChainRpcError(
                chain,
                `${chain} RPC response exceeded ${maxBytes} bytes`,
                "too_large",
            )
        }
        chunks.push(value)
    }

    const body = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
        body.set(chunk, offset)
        offset += chunk.byteLength
    }
    return body
}

/**
 * Fetch wrapper for SDKs that accept a custom `fetch` (Solana, Aptos).
 * One deadline covers headers and body. Oversized bodies are dropped.
 */
export function createBoundedFetch(chain: string): typeof fetch {
    return async (input, init) => {
        const timeoutMs = chainRpcLimits.timeoutMs
        const maxBytes = chainRpcLimits.maxResponseBytes
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        const parent = init?.signal
        if (parent) {
            if (parent.aborted) controller.abort()
            else parent.addEventListener("abort", () => controller.abort(), { once: true })
        }

        // Solana's client attaches a Node `agent`. Undici fetch rejects that field.
        const { agent: _agent, ...rest } = (init ?? {}) as RequestInit & {
            agent?: unknown
        }

        try {
            const response = await fetch(input, {
                ...rest,
                signal: controller.signal,
            })
            const declared = Number(response.headers.get("content-length"))
            if (Number.isFinite(declared) && declared > maxBytes) {
                await response.body?.cancel()
                throw new ChainRpcError(
                    chain,
                    `${chain} RPC response exceeded ${maxBytes} bytes`,
                    "too_large",
                )
            }
            const body = await readCappedBody(response, maxBytes, chain)
            return new Response(Buffer.from(body), {
                status: response.status,
                statusText: response.statusText,
                headers: new Headers(response.headers),
            })
        } catch (error) {
            rethrowChainGuard(error)
            if (isAbortError(error)) {
                throw new ChainRpcError(
                    chain,
                    `${chain} RPC timed out after ${timeoutMs}ms`,
                    "timeout",
                )
            }
            throw new ChainRpcError(chain, `${chain} RPC request failed`, "failed")
        } finally {
            clearTimeout(timer)
        }
    }
}

const aptosFetch = createBoundedFetch("aptos")

/**
 * Aptos `@aptos-labs/aptos-client` uses `got` with no timeout and no size cap.
 * This client is the `AptosConfig.client` replacement.
 */
export const boundedAptosClient = {
    async provider<Req, Res>(request: {
        url: string
        method: "GET" | "POST"
        body?: Req
        params?: Record<string, unknown>
        headers?: Record<string, unknown>
    }): Promise<{
        status: number
        statusText: string
        data: Res
        headers: Record<string, string>
    }> {
        const url = new URL(request.url)
        if (request.params) {
            for (const [key, value] of Object.entries(request.params)) {
                if (value === undefined || value === null) continue
                url.searchParams.append(
                    key,
                    typeof value === "bigint" ? value.toString() : String(value),
                )
            }
        }

        const headers = new Headers()
        if (request.headers) {
            for (const [key, value] of Object.entries(request.headers)) {
                if (value === undefined || value === null) continue
                headers.set(key, String(value))
            }
        }

        let body: BodyInit | undefined
        if (request.body instanceof Uint8Array) {
            body = Buffer.from(request.body)
        } else if (request.body !== undefined) {
            body = JSON.stringify(request.body)
        }

        const response = await aptosFetch(url, {
            method: request.method,
            headers,
            body,
        })
        const text = await response.text()
        let data: unknown = null
        if (text) {
            try {
                data = JSON.parse(text)
            } catch {
                data = text
            }
        }

        const headerObj: Record<string, string> = {}
        response.headers.forEach((value, key) => {
            headerObj[key] = value
        })
        return {
            status: response.status,
            statusText: response.statusText,
            data: data as Res,
            headers: headerObj,
        }
    },
}

type JsonRpcProviderLike = {
    sendJsonRpc: (method: string, params: unknown) => Promise<unknown>
    connection?: {
        url?: string
        headers?: Record<string, string | number>
    }
}

/**
 * near-api-js retries a fetch with no deadline up to 12 times. Replace
 * `sendJsonRpc` with one capped POST. The method returns the JSON-RPC
 * `result`, matching `JsonRpcProvider.sendJsonRpc`.
 */
export function installBoundedJsonRpc(provider: unknown): void {
    const rpc = provider as JsonRpcProviderLike | null
    if (!rpc || typeof rpc.sendJsonRpc !== "function") return
    if ((rpc.sendJsonRpc as { bounded?: boolean }).bounded) return

    const send = async (method: string, params: unknown) => {
        const url = rpc.connection?.url
        if (!url) throw new ChainDisconnectedError("near")
        const headers: Record<string, string> = {
            "Content-Type": "application/json",
        }
        for (const [key, value] of Object.entries(rpc.connection?.headers ?? {})) {
            headers[key] = String(value)
        }
        return boundedJsonRpc("near", url, method, params, headers)
    }
    ;(send as { bounded?: boolean }).bounded = true
    rpc.sendJsonRpc = send
}

export async function boundedJsonRpc(
    chain: string,
    url: string,
    method: string,
    params: unknown,
    headers?: Record<string, string>,
): Promise<unknown> {
    const response = await createBoundedFetch(chain)(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method,
            params,
        }),
    })
    const text = await response.text()
    let payload: unknown
    try {
        payload = text ? JSON.parse(text) : null
    } catch {
        throw new ChainRpcError(chain, `${chain} RPC response was not JSON`, "failed")
    }
    if (!payload || typeof payload !== "object") {
        throw new ChainRpcError(chain, `${chain} RPC response was empty`, "failed")
    }
    const body = payload as { error?: unknown; result?: unknown }
    if (body.error) {
        const message =
            typeof body.error === "object" &&
            body.error !== null &&
            "message" in body.error
                ? String((body.error as { message: unknown }).message)
                : `${chain} RPC returned an error`
        throw new ChainRpcError(chain, message, "failed")
    }
    if (!("result" in body)) {
        throw new ChainRpcError(
            chain,
            `${chain} RPC response was missing a result`,
            "failed",
        )
    }
    return body.result
}

/**
 * TON's HttpApi posts through axios and only sets `timeout` when the client
 * was constructed with one. The adapter also caps the body size, which axios
 * leaves unlimited by default.
 */
export function limitingAxiosAdapter(chain: string): AxiosAdapter {
    return async config => {
        const client = axios.create(axiosRpcConfig())
        const next = { ...config, adapter: undefined }
        try {
            return await client.request(next)
        } catch (error) {
            rethrowChainGuard(error)
            throw toChainRpcError(chain, error)
        }
    }
}
