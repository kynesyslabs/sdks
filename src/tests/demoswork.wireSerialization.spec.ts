// Build the in-memory workflow without loading the transaction SDK.
jest.mock("@/websdk", () => ({ DemosTransactions: {}, skeletons: {} }))
jest.mock("@/types", () => ({ ...require("@/types/demoswork/datatypes"), EnumWeb2Actions: {} }))

import {
    BaseOperation,
    Condition,
    ConditionalOperation,
    DemosWork,
    NativeWorkStep,
} from "@/demoswork"

const nativeStep = (amount: number) =>
    new NativeWorkStep({ nativeOperation: "send", args: ["fixture", amount] })

// #346: ConditionalOperation.conditions is a Map. Serialising the work used to
// copy the operation verbatim, so JSON.stringify emitted `{}` for the Map and
// every condition was lost on the wire.
test("conditional operations serialise their conditions keyed by condition id", () => {
    const source = nativeStep(1)
    const action = nativeStep(2)
    const condition = new Condition({
        operator: "not",
        value_a: source.output.ready,
        action,
    })
    const operation = new ConditionalOperation(condition)

    const work = new DemosWork()
    work.push(operation)

    const wire = JSON.parse(JSON.stringify(work.toJSON()))
    const conditions = wire.operations[operation.id].conditions

    expect(conditions).not.toEqual({})
    expect(Object.keys(conditions)).toContain(condition.id)
    expect(conditions[condition.id]).toMatchObject({ operator: "not" })
})

// #321: base operations must re-emit their step array under `id` for the node's
// refusal check; the generic serialiser otherwise strips `id` entirely.
test("base operations serialise their step order under id", () => {
    const s1 = nativeStep(1)
    const s2 = nativeStep(2)
    const operation = new BaseOperation(s1, s2)

    const work = new DemosWork()
    work.push(operation)

    const wire = JSON.parse(JSON.stringify(work.toJSON()))

    expect(wire.operations[operation.id].id).toEqual([s1.id, s2.id])
    expect(wire.operations[operation.id].order).toEqual([s1.id, s2.id])
})

test("each base step reaches the node with its own id and empty result object", () => {
    const steps = [nativeStep(1), nativeStep(2)]
    const work = new DemosWork()
    work.push(new BaseOperation(...steps))

    const wire = JSON.parse(JSON.stringify(work.toJSON()))
    for (const step of steps) {
        expect(wire.steps[step.id].id).toBe(step.id)
        expect(wire.steps[step.id].output).toStrictEqual({})
        expect(wire.steps[step.id].content).toEqual(step.content)
    }
})
