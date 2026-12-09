import { readdirSync, readFileSync, statSync } from "node:fs"

const manifest = JSON.parse(readFileSync("package.json", "utf8"))

function collectExportTargets(value, targets) {
    if (typeof value === "string") {
        if (!value.includes("*")) targets.add(value)
        return
    }
    if (Array.isArray(value)) {
        for (const entry of value) collectExportTargets(entry, targets)
        return
    }
    if (value && typeof value === "object") {
        for (const entry of Object.values(value)) {
            collectExportTargets(entry, targets)
        }
    }
}

/**
 * Stat every non-wildcard `exports` target.
 * Directory entries are compared by exact spelling because stat can accept
 * the wrong case on case-insensitive hosts.
 */
function assertExportTarget(target) {
    const relative = target.startsWith("./") ? target.slice(2) : target
    const segments = relative.split("/").filter(Boolean)
    let current = "."

    for (const segment of segments) {
        let entries
        try {
            entries = readdirSync(current, { withFileTypes: true })
        } catch {
            fail(target)
        }
        if (!entries.some(entry => entry.name === segment)) fail(target)
        current = `${current}/${segment}`
    }

    try {
        statSync(current)
    } catch {
        fail(target)
    }
}

function fail(target) {
    console.error(
        `Cannot pack: missing built entrypoint ${target}. Run npm run build first.`,
    )
    process.exit(1)
}

const targets = new Set()
collectExportTargets(manifest.exports, targets)
for (const target of targets) assertExportTarget(target)
