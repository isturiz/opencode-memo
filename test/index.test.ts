import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import plugin from "../src/index.ts"

const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "opencode-memo-plugin-")))
afterAll(() => rmSync(directory, { recursive: true, force: true }))

type Tool = {
  name: string
  input: { properties: Record<string, { type: string }> }
  execute: (input: unknown, context: unknown) => Promise<{ content: string }>
}

const loadTools = async () => {
  const tools = new Map<string, Tool>()
  await plugin.setup({
    options: {},
    session: { get: async () => ({ location: { directory } }), hook: async () => {} },
    permission: { assert: async () => {} },
    tool: {
      transform: async (register: (editor: unknown) => void) =>
        register({ namespace: () => {}, add: (tool: Tool) => tools.set(tool.name, tool) }),
    },
  } as never)
  return tools
}

test("saves the lines of a memory and keeps them out of the arguments OpenCode shows", async () => {
  const save = (await loadTools()).get("save")!
  const shown = Object.entries(save.input.properties).filter(([, { type }]) => type !== "array" && type !== "object")
  expect(shown.map(([name]) => name)).toEqual(["name", "scope", "description", "type", "replace"])

  await save.execute(
    { name: "deploy", description: "How to deploy", type: "project", content: ["Use the script.", "", "- Never on Friday"] },
    { sessionID: "ses_test", agent: "build", messageID: "msg_test", id: "call_test" },
  )
  const memory = path.join(directory, ".opencode", "memory")
  expect(readFileSync(path.join(memory, "deploy.md"), "utf8")).toEndWith("---\n\nUse the script.\n\n- Never on Friday\n")
  expect(readFileSync(path.join(memory, "MEMORY.md"), "utf8")).toBe("- [deploy](deploy.md) — How to deploy\n")
})
