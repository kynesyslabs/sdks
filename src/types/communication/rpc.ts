import { ValidityData } from "../blockchain/ValidityData"

/** Property bag for an untyped RPC value. Non-objects are null. */
export function rpcRecord(value: unknown): Record<string, unknown> | null {
    if (typeof value === "object" && value !== null) {
        return value as Record<string, unknown>
    }
    return null
}

export interface RPCRequest {
    method: string
    params: unknown[]
}

export interface RPCResponse {
    result: number // HTTP status code
    response: unknown
    require_reply: boolean
    extra: unknown
}

export interface RPCResponseWithValidityData extends RPCResponse {
    response: ValidityData
}

export interface BrowserRequest {
    message: string
    data: unknown
}

export interface ConsensusRequest {
    message: string
    sender: string
}

export type VoteRequest = {
    parameter: string
    timestamp: number
}

export interface NodeCall {
    message: string
    data: unknown
    muid: string
}

export interface HelloPeerRequest {
    url: string
    port: number
    publicKey: string
}

// ANCHOR BrowserRequest
export const emptyResponse: RPCResponse = {
    result: 0,
    response: true,
    require_reply: false,
    extra: null,
}
