/** Start of the versioned memo, whose fields are a canonical JSON array. */
export const D402_MEMO_V1_PREFIX = "d402:v1:"

/**
 * The memo a d402 payment carries.
 *
 * Where the resource id leaves the legacy form unambiguous it stays
 * `resourceId:<id>`, followed by ` - <description>` when the requirement has
 * one, so servers that read only that form keep accepting it. Otherwise it is
 * the versioned memo (`d402MemoV1`): in the legacy form `a - b` and
 * `a` with the description `b` read the same.
 */
export function d402Memo(resourceId: string, description?: string): string {
    return legacyMemoUnambiguous(resourceId)
        ? legacyD402Memo(resourceId, description)
        : d402MemoV1(resourceId, description)
}

/** `d402:v1:` followed by the JSON array `[id]` or `[id, description]`. */
export function d402MemoV1(resourceId: string, description?: string): string {
    return D402_MEMO_V1_PREFIX + JSON.stringify(description ? [resourceId, description] : [resourceId])
}

/** `resourceId:<id>`, followed by ` - <description>` when there is one. */
export function legacyD402Memo(resourceId: string, description?: string): string {
    return description
        ? `resourceId:${resourceId} - ${description}`
        : `resourceId:${resourceId}`
}

/**
 * Whether no other id and description give the same legacy memo as this id.
 * Two legacy memos of different ids are equal only when the longer id
 * contains ` - `, or ends with the start of it (` ` or ` -`) so that the
 * separator after it completes one.
 */
export function legacyMemoUnambiguous(resourceId: string): boolean {
    return (
        !resourceId.includes(" - ") &&
        !resourceId.endsWith(" ") &&
        !resourceId.endsWith(" -")
    )
}
