import { IncomingHttpHeaders, OutgoingHttpHeaders } from "http"
import { SigningAlgorithm } from "../cryptography"
import { Ed25519Material } from "../keyMaterial"

export interface IParam {
    name: string
    value: unknown
}

export interface IWeb2Result {
    status: number
    statusText: string
    headers: IncomingHttpHeaders
    data: unknown
    responseHash: string
    responseHeadersHash: string
    requestHash?: string
    txHash?: string
}

export interface IWeb2Request {
    raw: IRawWeb2Request
    result: unknown
    hash: string
    signature?: {
        type: SigningAlgorithm
        data: string
    }
}

export interface IWeb2Payload {
    message: {
        sessionId: string
        payload: unknown
        authorization: unknown
        web2Request: IWeb2Request
    }
}

export type Web2Method = "GET" | "POST" | "PUT" | "DELETE" | "PATCH"

export enum EnumWeb2Actions {
    CREATE = "create",
    START_PROXY = "startProxy",
}

export interface IRawWeb2Request {
    action: EnumWeb2Actions
    parameters: IParam[]
    method: Web2Method
    url: string
    headers?: OutgoingHttpHeaders
    stage: {
        origin: {
            identity: Ed25519Material
            connection_url: string
        }
    }
}

export interface ISendHTTPRequestParams {
    web2Request: IWeb2Request
    targetMethod: Web2Method
    targetHeaders: OutgoingHttpHeaders
    payload: unknown
    targetAuthorization: string
}

export interface IAuthorizationException {
    urlPattern: RegExp
    methods: Web2Method[]
}

export interface IAuthorizationConfig {
    requireAuthForAll: boolean
    exceptions: IAuthorizationException[]
    authTimeout?: number
}

export interface IWeb2RequestOptions {
    headers?: OutgoingHttpHeaders
    payload?: unknown
    authorization?: string
    nonce?: number
}

export interface IStartProxyParams {
    url: string
    method: Web2Method
    options?: IWeb2RequestOptions
    /**
     * Opt in to receiving proxied responses whose HTTP status is not 2xx.
     * When set, it is forwarded to the node via the request parameters so the
     * node returns the non-success response instead of collapsing it to a
     * failed envelope. Defaults to false.
     */
    allowNonSuccessStatus?: boolean
}

export interface IDAHRStartProxyParams {
    url: string
    method: Web2Method
    headers: OutgoingHttpHeaders
    payload?: IWeb2RequestOptions["payload"]
    authorization?: IWeb2RequestOptions["authorization"]
}
