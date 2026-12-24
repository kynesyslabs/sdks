import { Transaction } from "@/types"
import { resolveNonce } from "@/utils"
import { DemoScript } from "@/types/demoswork"

import { Demos, DemosTransactions } from "@/websdk"
import executeScript from "./executor"
import { DemosWorkOperation } from "./operations"
import { runSanityChecks } from "./validator"
import { IKeyPair } from "@/websdk/types/KeyPair"

export class DemosWork {
    script: DemoScript = {
        operationOrder: new Set<string>(),
        operations: {},
        steps: {},
    }

    // INFO: Step results indexed by stepUID
    results: Record<string, any> = {}

    push(operation: DemosWorkOperation) {
        // @ts-expect-error
        // INFO: Add operation to the script
        this.script.operations[operation.operationScript.id] =
            operation.operationScript
        this.script.operationOrder.add(operation.operationScript.id)

        // INFO: Add steps used by the operation to the script
        for (const stepUID in operation.steps) {
            this.script.steps[stepUID] = operation.steps[stepUID]
        }

        // INFO: Add operations used by the operation to the script
        for (const op of operation.operations) {
            // @ts-expect-error
            this.script.operations[op.operationScript.id] = op.operationScript
        }
    }

    validate(script: DemoScript) {
        runSanityChecks(script)
    }

    fromJSON(script: Omit<DemoScript, "operationOrder"> & {
        operationOrder: DemoScript["operationOrder"] | readonly string[]
    }) {
        this.script = { ...script, operationOrder: new Set(script.operationOrder) }
        return this
    }

    // async execute() {
    //     return await executeScript(this)
    // }

    toJSON() {
        // Validate the builder's live script first: the step validator walks
        // each conditional operation's `conditions` Map, and the wire snapshot
        // below lowers that Map to a plain object (#346), which it cannot walk.
        this.validate(this.script)

        const snapshot = {
            ...this.script,
            operationOrder: [...this.script.operationOrder],
            steps: Object.fromEntries(Object.entries(this.script.steps).map(
                // The node writes results to step.output[step.id]. Use the
                // lookup key and a fresh result object, not the builder's
                // output proxy or results from an imported script.
                ([uid, step]) => [uid, { ...step, id: uid, output: {} }],
            )),
            operations: Object.fromEntries(Object.entries(this.script.operations).map(
                ([uid, { id, ...operation }]) => {
                    // #346: ConditionalOperation.conditions is a Map. JSON.stringify
                    // emits `{}` for a Map, dropping every condition from the wire
                    // payload. Serialise it to a plain object keyed by condition id.
                    if (operation.operationType === "conditional" &&
                        operation.conditions instanceof Map) {
                        operation = {
                            ...operation,
                            // @ts-expect-error wire payload carries a plain object, not a Map.
                            conditions: Object.fromEntries(operation.conditions),
                        }
                    }

                    // #321: the node's refusal check expects a base operation to
                    // carry its step array under `id`. The generic strip above
                    // removes `id`, so re-emit it from the operation's order array.
                    if (operation.operationType === "base") {
                        return [uid, { ...operation, id: [...operation.order] }]
                    }

                    return [uid, operation]
                },
            )),
        }

        // @ts-expect-error DemoScript describes the builder's Set, not the wire array.
        const script: DemoScript = snapshot
        return script
    }

    // TODO: Add static methods for adding and retrieving step results
}

export async function prepareDemosWorkPayload(
    work: DemosWork,
    demos: Demos,
): Promise<Transaction> {
    const script = work.toJSON()
    const tx = DemosTransactions.empty()
    const address = await demos.getEd25519Address()
    tx.content.to = address
    tx.content.nonce = await resolveNonce(
        undefined,
        () => demos.getAddressNonce(address),
        demos._nonceReserver(address),
    )
    tx.content.type = "demoswork"

    tx.content.data = ["demoswork", script]
    tx.content.timestamp = Date.now()
    return demos.sign(tx)
}
