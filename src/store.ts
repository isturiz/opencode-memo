import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

export const MEMORY_DIR = path.join(".opencode", "memory")
export const TYPES = ["feedback", "project", "reference", "user"] as const
export type MemoryType = (typeof TYPES)[number]
export const SCOPES = ["project", "global"] as const
export type Scope = (typeof SCOPES)[number]

const INDEX = "MEMORY.md"
const LOCK = ".lock"
// A write takes milliseconds, so an older lock was left by a process that died.
const LOCK_STALE_MS = 5_000
const LOCK_TIMEOUT_MS = 10_000
const NAME = /^[a-z0-9][a-z0-9_-]{0,79}$/i
const SECRET =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-ant-|sk-proj-|xox[abprs]-)[A-Za-z0-9_-]{16,}|\bAKIA[0-9A-Z]{16}\b/

const readOptional = (file: string) =>
  readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined
    throw error
  })

/**
 * Root whose `.opencode/memory` a directory uses. Linked worktrees resolve to the main checkout, so they share one
 * memory. A directory outside Git is its own root.
 */
export async function resolveRoot(directory: string): Promise<string> {
  for (let current = path.resolve(directory); ; current = path.dirname(current)) {
    const dotGit = path.join(current, ".git")
    const info = await stat(dotGit).catch(() => undefined)
    if (info?.isDirectory()) return current
    if (info?.isFile()) {
      const pointer = (await readFile(dotGit, "utf8")).match(/^gitdir:\s*(.+?)\s*$/m)?.[1]
      const gitDir = pointer && path.resolve(current, pointer)
      // Only linked worktrees have `commondir`; submodules keep their own root.
      const common = gitDir && (await readOptional(path.join(gitDir, "commondir")))
      const commonDir = gitDir && common && path.resolve(gitDir, common.trim())
      return commonDir && path.basename(commonDir) === ".git" ? path.dirname(commonDir) : current
    }
    if (current === path.dirname(current)) return path.resolve(directory)
  }
}

/** The memories a directory uses. In the home directory both scopes are the same store. */
export async function openScopes(directory: string, home = homedir()): Promise<Record<Scope, MemoryStore>> {
  const root = await resolveRoot(directory)
  const global = new MemoryStore(path.resolve(home))
  return { project: root === path.resolve(home) ? global : new MemoryStore(root), global }
}

/** Store of the given scope, unless the memory only exists in the other one: then the error says so. */
export async function locate(stores: Record<Scope, MemoryStore>, scope: Scope, name: string): Promise<MemoryStore> {
  const other = scope === "project" ? "global" : "project"
  if (!(await stores[scope].has(name)) && (await stores[other].has(name)))
    throw new Error(`There is no ${scope} memory named "${name}", but there is a ${other} one: use scope "${other}".`)
  return stores[scope]
}

export class MemoryStore {
  readonly dir: string
  private static queues = new Map<string, Promise<unknown>>()

  constructor(root: string) {
    this.dir = path.join(root, MEMORY_DIR)
  }

  file(name: string) {
    if (!NAME.test(name) || name.toLowerCase() === "memory")
      throw new Error(`Invalid memory name "${name}". Use a short kebab-case name without ".md".`)
    return path.join(this.dir, `${name}.md`)
  }

  index() {
    return readOptional(path.join(this.dir, INDEX))
  }

  async has(name: string) {
    return (await readOptional(this.file(name))) !== undefined
  }

  async read(name: string) {
    const text = await readOptional(this.file(name))
    if (text === undefined) throw new Error(`There is no memory named "${name}".`)
    return text
  }

  save(input: {
    name: string
    description: string
    type: MemoryType
    content: string
    replace?: boolean
    sessionID?: string
  }) {
    const file = this.file(input.name)
    const description = input.description.replace(/\s+/g, " ").trim()
    if (!description || !input.content.trim()) throw new Error("A memory needs a description and content.")
    if (SECRET.test(`${description}\n${input.content}`))
      throw new Error("This looks like it contains a credential. Say where the secret lives instead of its value.")
    return this.locked(async () => {
      const exists = await this.has(input.name)
      if (exists && !input.replace)
        throw new Error(
          `"${input.name}" already exists. Read it, merge what still holds, and save again with replace: true.`,
        )
      const header = [
        "---",
        `name: ${input.name}`,
        `description: ${JSON.stringify(description)}`,
        "metadata:",
        `  type: ${input.type}`,
        ...(input.sessionID ? [`  originSessionId: ${input.sessionID}`] : []),
        `  modified: ${new Date().toISOString()}`,
        "---",
      ].join("\n")
      await this.write(file, `${header}\n\n${input.content.trim()}\n`)
      await this.updateIndex(input.name, description)
      return exists ? ("updated" as const) : ("created" as const)
    })
  }

  async delete(name: string) {
    const file = this.file(name)
    // Fail before locking, which would create the directory of a project without memories.
    await this.read(name)
    return this.locked(async () => {
      const previous = await this.read(name)
      await rm(file)
      await this.updateIndex(name)
      return previous
    })
  }

  /** Creates the directory and the `.gitignore` that keeps it, itself included, out of Git. */
  async prepare() {
    await mkdir(this.dir, { recursive: true })
    await writeFile(path.join(this.dir, ".gitignore"), "*\n", { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error
    })
  }

  private async updateIndex(name: string, description?: string) {
    const lines = ((await this.index()) ?? "").split("\n").filter((line, i, all) => line || i < all.length - 1)
    const at = lines.findIndex((line) => line.includes(`](${name}.md)`))
    const title = at < 0 ? name : (lines[at].match(/\[(.+?)\]\(/)?.[1] ?? name)
    const entry = description === undefined ? [] : [`- [${title}](${name}.md) — ${description}`]
    if (at < 0) lines.push(...entry)
    else lines.splice(at, 1, ...entry)
    await this.write(path.join(this.dir, INDEX), lines.length ? `${lines.join("\n")}\n` : "")
  }

  private async write(file: string, text: string) {
    const temporary = `${file}.${process.pid}.tmp`
    await writeFile(temporary, text)
    await rename(temporary, file)
  }

  /** Takes the lock file that keeps other processes from writing, and returns how to release it. */
  private async acquire() {
    await this.prepare()
    const lock = path.join(this.dir, LOCK)
    const deadline = Date.now() + LOCK_TIMEOUT_MS
    while (true) {
      try {
        await writeFile(lock, String(process.pid), { flag: "wx" })
        return () => rm(lock, { force: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      }
      const info = await stat(lock).catch(() => undefined)
      if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) await rm(lock, { force: true })
      else if (Date.now() > deadline) throw new Error(`Another session is still writing to ${this.dir}. Try again.`)
      else await sleep(10 + Math.random() * 20)
    }
  }

  /**
   * Runs writes to one directory in order, so parallel sessions don't lose index lines. The queue orders this
   * process; the lock file covers the others, which all share the global memory.
   */
  private locked<T>(write: () => Promise<T>): Promise<T> {
    const run = async () => {
      const release = await this.acquire()
      return write().finally(release)
    }
    const result = (MemoryStore.queues.get(this.dir) ?? Promise.resolve()).then(run, run)
    MemoryStore.queues.set(
      this.dir,
      result.catch(() => undefined),
    )
    return result
  }
}
