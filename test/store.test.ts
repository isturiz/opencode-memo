import { afterAll, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { locate, MemoryStore, openScopes, resolveRoot } from "../src/store.ts"

const base = realpathSync(mkdtempSync(path.join(tmpdir(), "opencode-memo-")))
afterAll(() => rmSync(base, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) => {
  const run = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "protocol.file.allow=always", ...args],
    { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } },
  )
  if (!run.success) throw new Error(run.stderr.toString())
  return run.stdout.toString()
}
const repo = (name: string) => {
  const dir = path.join(base, name)
  mkdirSync(path.join(dir, "src"), { recursive: true })
  git(dir, "init", "-q")
  git(dir, "commit", "-q", "--allow-empty", "-m", "init")
  return dir
}
const memory = { name: "deploy", description: "How to deploy", type: "project" as const, content: "Use the script." }

test("resolves subdirectories and linked worktrees to the main checkout", async () => {
  const main = repo("main")
  git(main, "worktree", "add", "-q", path.join(base, "linked"))
  expect(await resolveRoot(path.join(main, "src"))).toBe(main)
  expect(await resolveRoot(path.join(base, "linked"))).toBe(main)
})

test("keeps submodules and directories outside Git separate", async () => {
  const parent = repo("parent")
  git(parent, "submodule", "add", "-q", repo("library"), "library")
  expect(await resolveRoot(path.join(parent, "library"))).toBe(path.join(parent, "library"))
  const plain = path.join(base, "plain", "nested")
  mkdirSync(plain, { recursive: true })
  expect(await resolveRoot(plain)).toBe(plain)
})

test("creates, updates and deletes a memory together with its index line", async () => {
  const store = new MemoryStore(path.join(base, "crud"))
  expect(await store.save(memory)).toBe("created")
  expect(await store.index()).toBe("- [deploy](deploy.md) — How to deploy\n")
  expect(store.save(memory)).rejects.toThrow("already exists")
  writeFileSync(path.join(store.dir, "MEMORY.md"), "- [Deploy guide](deploy.md) — old\n- [Other](other.md) — kept\n")
  expect(await store.save({ ...memory, description: "New\n text", replace: true })).toBe("updated")
  expect(await store.index()).toBe("- [Deploy guide](deploy.md) — New text\n- [Other](other.md) — kept\n")
  expect(await store.delete("deploy")).toContain("Use the script.")
  expect(await store.index()).toBe("- [Other](other.md) — kept\n")
  expect(store.read("deploy")).rejects.toThrow("no memory named")
})

test("keeps every index line when saves run in parallel", async () => {
  const root = path.join(base, "parallel")
  await Promise.all(
    Array.from({ length: 25 }, (_, i) => new MemoryStore(root).save({ ...memory, name: `memory-${i}` })),
  )
  expect((await new MemoryStore(root).index())!.trim().split("\n")).toHaveLength(25)
})

test("keeps every index line when several processes write to the same memory", async () => {
  const root = path.join(base, "processes")
  const script = `
    const { MemoryStore } = await import(${JSON.stringify(path.join(import.meta.dir, "../src/store.ts"))})
    const [root, id] = process.argv.slice(-2)
    for (let i = 0; i < 10; i++)
      await new MemoryStore(root).save({ name: \`memory-\${id}-\${i}\`, description: "d", type: "project", content: "c" })
  `
  const writers = Array.from({ length: 4 }, (_, id) =>
    Bun.spawn([process.execPath, "-e", script, root, String(id)], { stdout: "inherit", stderr: "inherit" }),
  )
  expect(await Promise.all(writers.map((writer) => writer.exited))).toEqual([0, 0, 0, 0])
  const store = new MemoryStore(root)
  expect((await store.index())!.trim().split("\n")).toHaveLength(40)
  expect(existsSync(path.join(store.dir, ".lock"))).toBe(false)
}, 20_000)

test("takes over the lock of a process that died and releases it when a write fails", async () => {
  const store = new MemoryStore(path.join(base, "stale"))
  await store.prepare()
  const lock = path.join(store.dir, ".lock")
  writeFileSync(lock, "1")
  const old = new Date(Date.now() - 60_000)
  utimesSync(lock, old, old)
  expect(await store.save(memory)).toBe("created")
  await expect(store.save(memory)).rejects.toThrow("already exists")
  expect(existsSync(lock)).toBe(false)
})

test("keeps the global memory apart from the project's and says where a memory is", async () => {
  const home = path.join(base, "home")
  const stores = await openScopes(path.join(repo("home/project"), "src"), home)
  expect(stores.project.dir).toBe(path.join(home, "project", ".opencode", "memory"))
  expect(stores.global.dir).toBe(path.join(home, ".opencode", "memory"))

  await stores.global.save(memory)
  expect(await stores.project.index()).toBeUndefined()
  expect(await locate(stores, "global", "deploy")).toBe(stores.global)
  await expect(locate(stores, "project", "deploy")).rejects.toThrow('use scope "global"')

  await stores.project.save({ ...memory, content: "Only here." })
  expect(await (await locate(stores, "project", "deploy")).read("deploy")).toContain("Only here.")
  expect(await stores.global.read("deploy")).toContain("Use the script.")
})

test("uses a single store for both scopes in the home directory", async () => {
  const home = path.join(base, "alone")
  mkdirSync(home)
  const stores = await openScopes(home, home)
  expect(stores.project).toBe(stores.global)
  await expect(locate(stores, "project", "missing").then((store) => store.delete("missing"))).rejects.toThrow("no memory named")
  expect(existsSync(stores.global.dir)).toBe(false)
})

test("rejects path traversal, the index name and credentials", () => {
  const store = new MemoryStore(path.join(base, "invalid"))
  for (const name of ["../x", "a/b", "MEMORY", "", ".gitignore"]) expect(() => store.file(name)).toThrow("Invalid")
  expect(() => store.save({ ...memory, content: `token ghp_${"a".repeat(36)}` })).toThrow("credential")
})

test("stays out of Git without touching the repository's own ignore rules", async () => {
  const root = repo("ignored")
  const store = new MemoryStore(root)
  await store.save(memory)
  expect(readFileSync(path.join(store.dir, ".gitignore"), "utf8")).toBe("*\n")
  expect(git(root, "status", "--porcelain", "--untracked-files=all")).toBe("")
  git(root, "add", "-A")
  expect(git(root, "diff", "--cached", "--name-only")).toBe("")
})
