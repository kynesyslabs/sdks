import * as crypto from "crypto"
import * as path from "path"

// Node.js only; imported lazily so browser bundles never pull in fs.
const getFs = async () => await import("fs")

const OWNER_ONLY = 0o600

function currentUid(): number | null {
    return typeof process.getuid === "function" ? process.getuid() : null
}

/**
 * Writes secret material (private keys, encrypted key files) so that only the
 * current user can read it.
 *
 * The data goes to a fresh owner-only temp file in the target directory, is
 * flushed, and then renamed over the target, so the final file never exists
 * with wider permissions, whatever the umask or the old file's mode was.
 *
 * Refused, because each would hand the key to someone else or silently follow
 * a path the caller did not name: a target that is a symbolic link, a
 * directory or other non-regular file, a target owned by another user, a
 * read-only target, and a directory the process cannot write to.
 *
 * On Windows the POSIX mode and owner checks do not apply; protect the
 * directory with an ACL that only the current user can read.
 */
export async function writePrivateFile(
    targetPath: string,
    data: string | Uint8Array,
): Promise<void> {
    const fs = await getFs()
    const fsp = fs.promises
    const target = path.resolve(targetPath)
    const dir = path.dirname(target)

    const dirStat = await fsp.stat(dir).catch(() => null)
    if (!dirStat || !dirStat.isDirectory()) {
        throw new Error(`Cannot save key: directory does not exist: ${dir}`)
    }
    try {
        await fsp.access(dir, fs.constants.W_OK)
    } catch {
        throw new Error(`Cannot save key: directory is not writable: ${dir}`)
    }

    const existing = await fsp.lstat(target).catch(err => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
        throw err
    })
    if (existing) {
        if (existing.isSymbolicLink()) {
            throw new Error(`Cannot save key: target is a symbolic link: ${target}`)
        }
        if (!existing.isFile()) {
            throw new Error(`Cannot save key: target is not a regular file: ${target}`)
        }
        const uid = currentUid()
        if (uid !== null && existing.uid !== uid) {
            throw new Error(`Cannot save key: target is owned by another user: ${target}`)
        }
        try {
            await fsp.access(target, fs.constants.W_OK)
        } catch {
            throw new Error(`Cannot save key: target is read-only: ${target}`)
        }
    }

    const tmp = path.join(
        dir,
        `.${path.basename(target)}.${crypto.randomBytes(8).toString("hex")}.tmp`,
    )
    const flags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0)

    const handle = await fsp.open(tmp, flags, OWNER_ONLY)
    try {
        // The umask can only narrow the creation mode; set it explicitly anyway
        // so the result does not depend on the process environment.
        await handle.chmod(OWNER_ONLY)
        await handle.writeFile(data)
        await handle.sync()
    } catch (err) {
        await handle.close().catch(() => undefined)
        await fsp.unlink(tmp).catch(() => undefined)
        throw err
    }
    await handle.close()

    try {
        await fsp.rename(tmp, target)
    } catch (err) {
        await fsp.unlink(tmp).catch(() => undefined)
        throw err
    }
}
