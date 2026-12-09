import type { ErrorCode } from "@/instant_messaging/l2ps_types"

// Offline (compile-time) test for issue #331: the ErrorCode union was missing
// L2PS_DISABLED, L2PS_BACKLOG_FULL and QUEUE_FULL. These assignments only
// type-check if those literals are members of the union.

describe("ErrorCode union (#331)", () => {
    test("includes the three previously-missing codes", () => {
        const disabled: ErrorCode = "L2PS_DISABLED"
        const backlog: ErrorCode = "L2PS_BACKLOG_FULL"
        const queue: ErrorCode = "QUEUE_FULL"

        expect([disabled, backlog, queue]).toEqual([
            "L2PS_DISABLED",
            "L2PS_BACKLOG_FULL",
            "QUEUE_FULL",
        ])
    })
})
