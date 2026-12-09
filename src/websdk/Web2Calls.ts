import { EnumWeb2Actions } from "@/types"
import { web2_request } from "./utils/skeletons"
import { DemosTransactions } from "./DemosTransactions"
import { Demos } from "./demosclass"
import {
    canonicalJSONStringify,
    validatePureJson,
    looksLikeJsonString,
} from "./utils/canonicalJson"
import type {
    IStartProxyParams,
    Transaction,
    IWeb2Payload,
    IWeb2Result,
} from "@/types"
import { resolveNonce } from "@/utils"

class Web2InvalidUrlError extends Error {
    code: string
    constructor(message: string, code: string) {
        super(message)
        this.name = "Web2InvalidUrlError"
        this.code = code
    }
}

/** Thrown when a caller tries to smuggle credentials through raw headers. */
class Web2InvalidHeaderError extends Error {
    code: string
    constructor(message: string) {
        super(message)
        this.name = "Web2InvalidHeaderError"
        this.code = "FORBIDDEN_HEADER"
    }
}

/**
 * Credential-bearing headers a caller must never set directly. A signed
 * web2Request is stored as signed, so the node refuses one that carries any
 * of these (the same list as the node's); refusing here keeps the secret off
 * the wire and the proxy call unspent.
 */
const FORBIDDEN_CALLER_HEADERS = new Set([
    "authorization",
    "proxy-authorization",
    "x-api-key",
    "api-key",
    "x-auth-token",
    "x-access-token",
    "x-authorization",
    "x-session-token",
    "cookie",
    "set-cookie",
])

function getCanonicalHttpUrlOrThrow(input: unknown): string {
    if (typeof input !== "string") {
        throw new Web2InvalidUrlError(
            "URL must be a string",
            "INVALID_URL_TYPE",
        )
    }
    const trimmed = input.trim()
    if (!trimmed) {
        throw new Web2InvalidUrlError(
            "URL is required for startProxy and cannot be empty.",
            "EMPTY_URL",
        )
    }
    let u: URL
    try {
        u = new URL(trimmed)
    } catch {
        throw new Web2InvalidUrlError(
            "Invalid URL provided to startProxy. Only http(s) URLs are allowed.",
            "INVALID_URL",
        )
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
        throw new Web2InvalidUrlError(
            "Invalid URL provided to startProxy. Only http(s) URLs are allowed.",
            "INVALID_URL",
        )
    }
    if (u.username || u.password || !u.hostname) {
        throw new Web2InvalidUrlError(
            "Invalid URL provided to startProxy. Only http(s) URLs without embedded credentials are allowed.",
            "INVALID_URL",
        )
    }
    // Avoid persisting potential secrets in fragments (e.g., OAuth implicit flow tokens)
    u.hash = ""
    // Normalize default ports
    if (
        (u.protocol === "http:" && u.port === "80") ||
        (u.protocol === "https:" && u.port === "443")
    ) {
        u.port = ""
    }
    return u.toString() // canonical form
}

export class Web2Proxy {
    private readonly _sessionId: string
    private readonly _demos: Demos

    constructor(sessionId: string, demos: Demos) {
        this._sessionId = sessionId
        this._demos = demos
    }

    /**
     * Get the session ID.
     * @returns {string} The session ID.
     */
    get sessionId(): string {
        return this._sessionId
    }

    /**
     * Start the proxy.
     * @param {IStartProxyParams} params - The parameters for starting the proxy.
     * @returns {Promise<IWeb2Result>} The result of the proxy.
     */
    async startProxy({
        url,
        method,
        allowNonSuccessStatus = false,
        options = {
            headers: {},
            payload: undefined,
            authorization: "",
        },
    }: IStartProxyParams): Promise<IWeb2Result> {
        const canonicalUrl = getCanonicalHttpUrlOrThrow(url)

        // Create a fresh copy of web2Request for each call
        const freshWeb2Request = { ...web2_request }

        // Shallow-merge headers without mutating caller's object
        const callerHeaders = options?.headers ? { ...options.headers } : {}

        // #325: never forward caller-supplied credential headers. They must be
        // passed via options.authorization so the node applies its auth policy;
        // smuggling them through raw headers would bypass that path entirely.
        for (const name of Object.keys(callerHeaders)) {
            if (FORBIDDEN_CALLER_HEADERS.has(name.toLowerCase())) {
                throw new Web2InvalidHeaderError(
                    `Header "${name}" cannot be set via startProxy options.headers. ` +
                        `Pass credentials through options.authorization instead.`,
                )
            }
        }

        // #335: forward the opt-in so the node returns non-2xx responses
        // instead of collapsing them to a failed envelope. A fresh array keeps
        // the shared skeleton's parameters untouched.
        const parameters = allowNonSuccessStatus
            ? [
                  ...freshWeb2Request.raw.parameters,
                  { name: "allowNonSuccessStatus", value: true },
              ]
            : freshWeb2Request.raw.parameters

        freshWeb2Request.raw = {
            ...freshWeb2Request.raw,
            action: EnumWeb2Actions.START_PROXY,
            method,
            url: canonicalUrl,
            headers: callerHeaders,
            parameters,
        }

        // Validate and canonicalize
        let canonicalPayload: any = undefined
        if (options?.payload !== undefined) {
            if (typeof options.payload === "object") {
                validatePureJson(options.payload)
                canonicalPayload = canonicalJSONStringify(options.payload)
                // Only set JSON content-type if not already set by caller
                if (
                    !Object.keys(callerHeaders).some(
                        h => h.toLowerCase() === "content-type",
                    )
                ) {
                    callerHeaders["Content-Type"] = "application/json"
                }
            } else if (typeof options.payload === "string") {
                // Heuristic warning for accidental double-stringify
                if (looksLikeJsonString(options.payload)) {
                    console.warn(
                        "[Web2Calls] String payload looks like JSON. It will be used as raw bytes; if you intended object canonicalization, pass the object instead.",
                    )
                }
                canonicalPayload = options.payload
            } else {
                // numbers/booleans/null are allowed by fetch/XHR as body. Use JSON.stringify semantics explicitly
                canonicalPayload = JSON.stringify(options.payload)
                if (
                    !Object.keys(callerHeaders).some(
                        h => h.toLowerCase() === "content-type",
                    )
                ) {
                    callerHeaders["Content-Type"] = "application/json"
                }
            }
        }

        const response = await this._demos.call("web2ProxyRequest", {
            web2Request: freshWeb2Request,
            sessionId: this._sessionId,
            payload: canonicalPayload, // can be undefined ⇒ no body
            authorization: options?.authorization,
        })
        const reply = response.response as Partial<IWeb2Result> & {
            sessionId?: string
            targetUrl?: string
            timestamp?: number
        }

        // #335: the node answers a failed proxy with { result: 502,
        // response: null }. Reading response.response.status below would throw
        // a TypeError on null, masking the real failure. A present, non-200
        // envelope result means the proxied call did not complete (a successful
        // web2ProxyRequest envelope omits `result`), so surface the node's own
        // message instead of dereferencing null.
        if (response?.result != null && response.result !== 200) {
            const detail =
                response.extra ?? (response as { message?: unknown }).message
            const detailText =
                detail instanceof Error
                    ? detail.message
                    : typeof detail === "string"
                      ? detail
                      : JSON.stringify(detail ?? null)
            throw new Error(
                `Web2 proxy request was not accepted (${String(
                    response.result,
                )}): ${detailText}`,
            )
        }

        const web2Payload: IWeb2Payload = {
            message: {
                sessionId: this._sessionId,
                payload: "",
                authorization: "",
                web2Request: {
                    ...freshWeb2Request,
                    result: {
                        sessionId: this._sessionId,
                        targetUrl: freshWeb2Request.raw.url,
                        timestamp: Date.now(),
                        status: reply.status,
                        headers: reply.headers,
                        responseHash: reply.responseHash,
                        responseHeadersHash: reply.responseHeadersHash,
                        ...(reply.requestHash
                            ? { requestHash: reply.requestHash }
                            : {}),
                        statusText: reply.statusText,
                    },
                },
            },
        }

        // Create a transaction to store the web2 payload in the blockchain.
        const web2Tx: Transaction = DemosTransactions.empty()
        web2Tx.content.to = await this._demos.getEd25519Address()
        web2Tx.content.type = "web2Request"
        web2Tx.content.data = ["web2Request", web2Payload]
        web2Tx.content.timestamp = Date.now()

        const fromAddress = await this._demos.getEd25519Address()
        const nonce = await resolveNonce(
            options?.nonce,
            () => this._demos.getAddressNonce(fromAddress),
            this._demos._nonceReserver(fromAddress),
        )
        web2Tx.content.nonce = nonce

        const signedWeb2Tx = await this._demos.sign(web2Tx)
        const validityData = await this._demos.confirm(signedWeb2Tx)
        const txHash = validityData.response.data.transaction.hash
        const broadcast = await this._demos.broadcast(validityData)
        // A lost ack or a refusal is not a stored call. Returning `txHash`
        // here made every transport failure look like a successful anchor.
        if (broadcast?.result !== 200) {
            const body = broadcast?.response
            if (body instanceof Error) throw body
            const detail =
                typeof body === "string" ? body : JSON.stringify(body ?? null)
            throw new Error(
                `Web2 broadcast was not accepted (${String(broadcast?.result)}) for ${txHash}: ${detail}`,
            )
        }

        const result: IWeb2Result = {
            ...(reply as IWeb2Result),
            txHash,
        }
        return result
    }
}

/**
 * The Web2Calls object provides functions for creating and managing Web2 proxies.
 */
export const web2Calls = {
    /**
     * Create a new DAHR instance.
     * @param {Demos} demos - The demos instance to use for the request.
     * @returns {Promise<Web2Proxy>} A new Web2Proxy instance.
     */
    createDahr: async (demos: Demos): Promise<Web2Proxy> => {
        const usedKeyPair = demos.keypair

        if (!usedKeyPair) {
            throw new Error("No keypair provided and no wallet connected")
        }

        // Create a fresh copy of web2Request for creation
        const freshWeb2Request = { ...web2_request }
        freshWeb2Request.raw = {
            ...freshWeb2Request.raw,
            action: EnumWeb2Actions.CREATE,
        }

        const response = await demos.call("web2ProxyRequest", {
            web2Request: freshWeb2Request,
        })

        const reply = response.response as { dahr?: { sessionId?: string } } | null
        const sessionId = reply?.dahr?.sessionId
        if (!sessionId) {
            throw new Error("Failed to create proxy session")
        }

        return new Web2Proxy(sessionId, demos)
    },
}
