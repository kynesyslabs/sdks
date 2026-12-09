/**
 * Compile-time checks for the public payload envelopes in `src/types`.
 * `tsc` fails this file if an exported field widens back to `any`, or if a
 * caller can read an untyped payload without narrowing it.
 */
import { DataTypes } from "@/types/demoswork/datatypes"
import type { demosStepResult, demosResult, demosStepType } from "@/types/communication/demosWork"
import type { Bundle, BundleContent } from "@/types/communication/transmit"
import type {
    BrowserRequest,
    NodeCall,
    RPCRequest,
    RPCResponse,
} from "@/types/communication/rpc"
import type { Operand } from "@/types/demoswork/steps"
import type { Block } from "@/types/blockchain/blocks"
import type { RawTransaction } from "@/types/blockchain/rawTransaction"
import type {
    GCREditAssignIdentity,
    GCREditBalance,
    GCREditSmartContract,
    GCREditStorageProgram,
} from "@/types/blockchain/GCREdit"
import type { ContractCallPayload } from "@/types/blockchain/TransactionSubtypes/ContractCallTransaction"
import type { ContractDeployPayload } from "@/types/blockchain/TransactionSubtypes/ContractDeployTransaction"
import type { StoragePayload } from "@/types/blockchain/TransactionSubtypes/StorageTransaction"
import type { StorageProgramPayload } from "@/types/blockchain/TransactionSubtypes/StorageProgramTransaction"
import { isTransactionDataType } from "@/types/blockchain/TransactionSubtypes/utils"
import type { Transaction } from "@/types/blockchain/Transaction"
import type { ExecutionResult } from "@/types/network/ExecutionResult"
import type { Operation } from "@/types/gls/Operation"
import type {
    IParam,
    IWeb2Payload,
    IWeb2Request,
    IWeb2Result,
} from "@/types/web2"
import type { TelegramVerificationResponse } from "@/types/web2/telegram"
import type { TweetEntities } from "@/types/web2/twitter"
import type { SolTransaction } from "@/types/xm/apiTools"

type Expect<T extends true> = T
type IsAny<T> = 0 extends 1 & T ? true : false
type NotAny<T> = IsAny<T> extends true ? false : true

type StorageVariables = NonNullable<
    GCREditStorageProgram["context"]["data"]
>["variables"]

type _publicFieldsAreNotAny = [
    Expect<NotAny<RPCResponse["response"]>>,
    Expect<NotAny<RPCResponse["extra"]>>,
    Expect<NotAny<RPCRequest["params"]>>,
    Expect<NotAny<NodeCall["data"]>>,
    Expect<NotAny<BrowserRequest["data"]>>,
    Expect<NotAny<IWeb2Result["data"]>>,
    Expect<NotAny<IWeb2Request["result"]>>,
    Expect<NotAny<IParam["value"]>>,
    Expect<NotAny<IWeb2Payload["message"]["authorization"]>>,
    Expect<NotAny<ContractCallPayload["args"]>>,
    Expect<NotAny<ContractDeployPayload["constructorArgs"]>>,
    Expect<NotAny<StoragePayload["metadata"]>>,
    Expect<NotAny<NonNullable<StorageProgramPayload["data"]>>>,
    Expect<NotAny<Operand>>,
    Expect<NotAny<demosStepResult["result"]["result"]>>,
    Expect<NotAny<demosResult["results"]>>,
    Expect<NotAny<ExecutionResult["response"]>>,
    Expect<NotAny<ExecutionResult["extra"]>>,
    Expect<NotAny<Operation["params"]>>,
    Expect<NotAny<BundleContent["sender"]>>,
    Expect<NotAny<BundleContent["receiver"]>>,
    Expect<NotAny<BundleContent["data"]>>,
    Expect<NotAny<Bundle["signature"]>>,
    Expect<NotAny<Block["validation_data"]>>,
    Expect<NotAny<RawTransaction["from"]>>,
    Expect<NotAny<RawTransaction["to"]>>,
    Expect<NotAny<GCREditSmartContract["args"]>>,
    Expect<NotAny<GCREditSmartContract["value"]>>,
    Expect<NotAny<GCREditSmartContract["result"]>>,
    Expect<NotAny<GCREditAssignIdentity["identity"]>>,
    Expect<NotAny<StorageVariables>>,
    Expect<NotAny<TelegramVerificationResponse["unsignedTransaction"]>>,
    Expect<NotAny<TweetEntities["hashtags"]>>,
    Expect<NotAny<SolTransaction["tokenTransfers"]>>,
    Expect<NotAny<SolTransaction["transactionError"]>>,
]

function web2Step(step: demosStepType): IWeb2Request | undefined {
    if (step.context === "web2") return step.payload
    return undefined
}

function balanceAmount(edit: GCREditBalance | { type: "nonce" }): number | string | undefined {
    if (edit.type === "balance") return edit.amount
    return undefined
}

function storageBytes(tx: Transaction): string | undefined {
    if (!isTransactionDataType(tx, "storage")) return undefined
    return tx.content.data[1].bytes
}

test("public payload producers still accept concrete values", () => {
    const param: IParam = { name: "q", value: ["a", 1, { nested: true }] }
    const call: ContractCallPayload = {
        contractAddress: "contract",
        method: "transfer",
        args: ["alice", 1, { memo: "hi" }],
    }
    const deploy: ContractDeployPayload = {
        source: "contract Demo {}",
        constructorArgs: [],
    }
    const stored: StorageProgramPayload = {
        operation: "WRITE_STORAGE",
        storageAddress: "stor-1",
        encoding: "json",
        data: { hello: "world" },
    }
    const operand: Operand = { type: DataTypes.static, value: "ok" }
    const step = web2Step({
        context: "web2",
        payload: {
            raw: {
                action: "create" as IWeb2Request["raw"]["action"],
                parameters: [param],
                method: "GET",
                url: "https://example.com",
                stage: { origin: { identity: "", connection_url: "" } },
            },
            result: { ok: true },
            hash: "h",
        },
    })

    expect(param.value).toEqual(["a", 1, { nested: true }])
    expect(call.args).toHaveLength(3)
    expect(deploy.constructorArgs).toEqual([])
    expect(stored.data).toEqual({ hello: "world" })
    expect(operand.type).toBe(DataTypes.static)
    expect(step?.hash).toBe("h")
    expect(balanceAmount({ type: "balance", isRollback: false, operation: "add", account: "a", amount: 1, txhash: "t" })).toBe(1)
    expect(storageBytes({ content: { data: ["storage", { bytes: "YQ==" }] } } as Transaction)).toBe("YQ==")

    const opaque: IWeb2Result["data"] = { status: 200 }
    // @ts-expect-error response bodies are unknown until the caller narrows them
    const status: number = opaque.status
    expect(status).toBe(200)

    // @ts-expect-error contract arguments are unknown until the caller narrows them
    const recipient: string = call.args[0]
    expect(recipient).toBe("alice")

    if (operand.type === DataTypes.static) {
        // @ts-expect-error static operands are unknown until the caller narrows them
        const text: string = operand.value
        expect(text).toBe("ok")
    }

    if (stored.metadata) {
        // @ts-expect-error storage metadata values are unknown until the caller narrows them
        const filename: string = stored.metadata.filename
        expect(filename).toBeUndefined()
    }
})
