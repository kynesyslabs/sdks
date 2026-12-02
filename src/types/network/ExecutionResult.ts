import { Operation } from '../gls/Operation'

export interface ExecutionResult {
    success: boolean
    response: unknown
    extra: unknown
    require_reply: boolean
    operations?: Operation[]
}
