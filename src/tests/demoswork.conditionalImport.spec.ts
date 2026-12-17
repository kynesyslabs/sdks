// Exercise the real builder and validator without the transaction SDK.
jest.mock("@/websdk", () => ({ DemosTransactions: {}, skeletons: {} }))
jest.mock("@/types", () => ({
    ...require("@/types/demoswork/datatypes"),
    EnumWeb2Actions: {},
}))

import { Condition, ConditionalOperation, DemosWork, NativeWorkStep } from "@/demoswork"

function conditionalWork() {
    const source = new NativeWorkStep({ nativeOperation: "send", args: ["fixture", 1] })
    const action = new NativeWorkStep({ nativeOperation: "send", args: ["fixture", 2] })
    const condition = new Condition({ operator: "not", value_a: source.output.ready, action })
    const operation = new ConditionalOperation(condition)
    const work = new DemosWork()
    work.push(operation)
    return { work, operation, condition, source }
}

test("saved conditions survive validation and a second JSON round trip", () => {
    const { work, operation, condition } = conditionalWork()
    const saved = JSON.parse(JSON.stringify(work))
    const before = JSON.stringify(saved)
    Object.freeze(saved.operations[operation.id])
    Object.freeze(saved.operations)

    const restored = new DemosWork().fromJSON(saved)
    expect(JSON.parse(JSON.stringify(restored))).toStrictEqual(saved)
    expect(restored.script.operations[operation.id]).toMatchObject({
        conditions: new Map([[condition.id, saved.operations[operation.id].conditions[condition.id]]]),
    })
    expect(JSON.stringify(saved)).toBe(before)
})

test("reloaded conditions still reject a reference to a missing step", () => {
    const { work, source } = conditionalWork()
    const saved = JSON.parse(JSON.stringify(work))
    delete saved.steps[source.id]
    expect(() => new DemosWork().fromJSON(saved).toJSON()).toThrow(
        `Steps ${source.id} not included in final script`,
    )
})

test.each([null, [], "invalid"])("does not convert malformed conditions (%j) to an empty map", value => {
    const { work, operation } = conditionalWork()
    const saved = JSON.parse(JSON.stringify(work))
    saved.operations[operation.id].conditions = value
    expect(() => new DemosWork().fromJSON(saved)).toThrow(TypeError)
})

test("a Set cannot silently become an empty condition map", () => {
    const { work, operation } = conditionalWork()
    const saved = JSON.parse(JSON.stringify(work))
    const op = saved.operations[operation.id]
    op.conditions = new Set(Object.values(op.conditions))
    expect(() => new DemosWork().fromJSON(saved)).toThrow(TypeError)
})

test.each([null, false, [], {}, { operator: "not" }])("rejects a malformed condition entry %j", entry => {
    const { work, operation, condition } = conditionalWork()
    const saved = JSON.parse(JSON.stringify(work))
    saved.operations[operation.id].conditions[condition.id] = entry
    expect(() => new DemosWork().fromJSON(saved)).toThrow(TypeError)
})

test("an ordered condition must exist even when other conditions remain", () => {
    const { work, operation } = conditionalWork()
    const saved = JSON.parse(JSON.stringify(work))
    saved.operations[operation.id].order.push("cond_missing")
    expect(() => new DemosWork().fromJSON(saved)).toThrow(TypeError)
})

test("preserves nested conditions outside the order and an explicit else branch", () => {
    const { work, operation, condition } = conditionalWork()
    const nested = new Condition({ operator: "not", value_a: condition })
    const branch = new ConditionalOperation()
    const fallback = new NativeWorkStep({ nativeOperation: "send", args: ["fixture", 3] })
    branch.if(nested, "==", true).then(operation).else(fallback)
    work.push(branch)
    const saved = JSON.parse(JSON.stringify(work))
    const op = saved.operations[branch.id]
    expect(op.order).not.toContain(nested.id)
    expect(op.conditions[nested.id]).toBeDefined()
    expect(op.conditions[op.order[1]].operator).toBeNull()
    expect(JSON.parse(JSON.stringify(new DemosWork().fromJSON(saved)))).toStrictEqual(saved)
})

test("extending an imported workflow does not add steps to the original", () => {
    const { work, operation } = conditionalWork()
    const before = JSON.stringify(work)
    const restored = new DemosWork().fromJSON(work.script)
    const extra = conditionalWork().operation
    restored.push(extra)

    expect(JSON.stringify(work)).toBe(before)
    expect(restored.script.operations[operation.id]).toBe(work.script.operations[operation.id])
    expect(restored.toJSON().operations).toHaveProperty(extra.id)
})

test("importing an in-memory workflow keeps its conditions", () => {
    const { work } = conditionalWork()
    const restored = new DemosWork().fromJSON(work.script)
    expect(JSON.parse(JSON.stringify(restored))).toStrictEqual(JSON.parse(JSON.stringify(work)))
})
