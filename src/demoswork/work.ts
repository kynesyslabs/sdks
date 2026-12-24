import { Transaction } from "@/types"
import { resolveNonce } from "@/utils"
import { DemoScript } from "@/types/demoswork"
import type { Conditional } from "@/types/demoswork/steps"

import { Demos, DemosTransactions } from "@/websdk"
import executeScript from "./executor"
import { DemosWorkOperation } from "./operations"
import { runSanityChecks } from "./validator"
import { IKeyPair } from "@/websdk/types/KeyPair"

function isRecord(value: unknown): boolean {
    if (value === null || typeof value !== "object") return false
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null
}

// Only restore the container toJSON lowered. Nested conditions can be
// referenced by other conditions without appearing in the top-level order.
function restoreConditions(
    value: Map<string, Conditional> | Record<string, Conditional>,
    order: readonly string[],
) {
    if (value instanceof Map) return value
    if (!isRecord(value)) throw new TypeError("Expected conditions keyed by condition id")
    const conditions = new Map(Object.entries(value))
    for (const entry of conditions.values()) {
        if (
            !isRecord(entry) ||
            (entry.operator !== null && typeof entry.operator !== "string") ||
            !("value_a" in entry) ||
            !("value_b" in entry)
        ) {
            throw new TypeError("Expected a condition record")
        }
    }
    if (!Array.isArray(order) || order.some(id => !conditions.has(id))) {
        throw new TypeError("Expected every ordered condition to be present")
    }
    return conditions
}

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
        const operations = { ...script.operations }
        for (const [uid, operation] of Object.entries(operations)) {
            if (operation.operationType !== "conditional") continue

            // Reverse toJSON's keyed object before validation walks the Map.
            // The caller may also pass a live builder or frozen saved JSON.
            const conditions = restoreConditions(operation.conditions, operation.order)
            if (conditions !== operation.conditions) {
                operations[uid] = { ...operation, conditions }
            }
        }
        // push() extends both dictionaries. Don't share one with the caller.
        this.script = {
            ...script,
            operations,
            steps: { ...script.steps },
            operationOrder: new Set(script.operationOrder),
        }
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
                ([uid, { id, ...step }]) => [uid, step],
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
