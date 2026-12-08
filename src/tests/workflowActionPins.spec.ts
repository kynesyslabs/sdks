import { readdirSync, readFileSync } from "fs"
import { join } from "path"

/**
 * Guards third-party actions in every workflow except the npm publish
 * pipeline (.github/workflows/publish.yml, owned by a separate change) and
 * .github/dependabot.yml (not a workflow, and owned by a separate change).
 */
const ROOT = join(__dirname, "..", "..")
const WORKFLOWS = join(ROOT, ".github", "workflows")
const EXCLUDED = new Set(["publish.yml"])

function workflowFiles(): string[] {
    return readdirSync(WORKFLOWS)
        .filter(name => name.endsWith(".yml") || name.endsWith(".yaml"))
        .filter(name => !EXCLUDED.has(name))
        .sort()
}

describe("non-publish workflows pin third-party actions", () => {
    const files = workflowFiles()

    it("leaves the publish workflow out of this check", () => {
        expect(files.length).toBeGreaterThan(0)
        expect(files).not.toContain("publish.yml")
        expect(readdirSync(WORKFLOWS)).toContain("publish.yml")
    })

    it("pins every action ref to a 40-character commit SHA with a version comment", () => {
        const problems: string[] = []
        for (const name of files) {
            const source = readFileSync(join(WORKFLOWS, name), "utf8")
            const uses = [...source.matchAll(/^[ \t]*(?:-\s*)?uses:\s*(\S+)([^\n]*)$/gm)]
            if (uses.length === 0) problems.push(`${name}: no uses:`)
            for (const match of uses) {
                const ref = match[1]
                const comment = match[2]
                const pin = ref.includes("@") ? ref.slice(ref.lastIndexOf("@") + 1) : ""
                if (!/^[0-9a-f]{40}$/.test(pin)) problems.push(`${name}: ${ref}`)
                if (!/#\s*\S+/.test(comment)) problems.push(`${name}: ${ref} has no version comment`)
            }
        }
        expect(problems).toEqual([])
    })

    it("sets an explicit permissions block", () => {
        for (const name of files) {
            const source = readFileSync(join(WORKFLOWS, name), "utf8")
            expect(source).toMatch(/^permissions:/m)
        }
    })
})

describe("the release pre-push hook", () => {
    const hook = readFileSync(join(ROOT, ".github", "hooks", "pre-push"), "utf8")

    it("builds with the repo package manager and prefers bun", () => {
        expect(hook).not.toMatch(/yarn build/)
        expect(hook).toMatch(/\$PM run build/)
        const bun = hook.indexOf('PM="bun"')
        const npm = hook.indexOf('PM="npm"')
        const yarn = hook.indexOf('PM="yarn"')
        expect(bun).toBeGreaterThan(-1)
        expect(bun).toBeLessThan(npm)
        expect(npm).toBeLessThan(yarn)
        expect(hook).toMatch(/release\*/)
    })
})
