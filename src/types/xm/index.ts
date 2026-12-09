
export interface ITask {
    type: string
    /**
     * Chain-specific parameters. The shape depends on `type`.
     */
    params: unknown
    /**
     * Signed transactions the client already produced for this task.
     */
    signedPayloads: unknown[]
}
export interface IOperation {
    chain: string
    subchain: string
    is_evm: boolean
    rpc: string
    task: ITask
}

export interface XMScript {
    operations: { [key: string]: IOperation },
    operations_order: string[]
}