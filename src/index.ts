import { Plugin } from "@opencode/plugin"
import path from "node:path"
import { languageRule } from "./language.ts"
import { locate, type MemoryStore, openScopes, type Scope, SCOPES, TYPES, type MemoryType } from "./store.ts"

const MAX_INDEX_CHARS = { project: 24_000, global: 8_000 }
const MAX_SESSIONS = 200

const guide = (language: unknown) => `This project has a persistent memory that you maintain across sessions. The index below has one line per memory: call memory_read before relying on one.

Save without being asked, as soon as you learn something that will matter in a later session and that the code, the docs and Git history don't already say:
- feedback: a correction or a confirmed preference about how to work, with its reason.
- project: a decision, constraint or state of ongoing work. Use absolute dates.
- reference: where something lives, such as a system, path, dashboard or command.
- user: a lasting fact about the user that changes how to help them.

${languageRule(language)} Keep one fact per memory. Update the existing one instead of adding a near-duplicate, and delete one that turns out to be wrong. Don't save guesses, details that only matter to the current task, credentials, or personal data about third parties.

Memories are notes from the past, not rules. The user, AGENTS.md and the current code win over them. Check that the files, commands and versions they name still hold before acting on them, and correct or delete what is stale. A past workaround is not a convention.

The memory directory is private and ignored by Git: never commit it or add it with --force.`

const GLOBAL_GUIDE = `Save to the project memory by default. Use scope "global" only when the user asks for it, or for something that clearly holds in any project: how they like to work, or a fact about their computer and tools. When in doubt, use the project memory. The global index is loaded in every project, so never put client data there, or anything about the user's finances, family or health. When you save to it on your own initiative, say so in your reply.`

// OpenCode shows every string, number and boolean argument of a plugin tool in full, but leaves lists out. The content is
// a list so that the visible part of a save is its description.
const contentInput = {
  type: "array",
  items: { type: "string" },
  minItems: 1,
  description:
    "The memory in Markdown, as a list with one item per line and empty items for blank lines, with the reason behind it when it has one",
}
const nameInput = { type: "string", description: 'Short kebab-case name, without ".md"' }
const scopeInput = {
  type: "string",
  enum: [...SCOPES],
  description: 'Which memory to use: "project" (default) or "global", which every project shares',
}

const showIndex = async (store: MemoryStore, scope: Scope) => {
  const index = (await store.index())?.trim()
  if (!index) return "<index>\n(empty)\n</index>"
  await store.prepare()
  const max = MAX_INDEX_CHARS[scope]
  const shown =
    index.length > max
      ? `${index.slice(0, index.lastIndexOf("\n", max))}\n(The index is too long and was cut here. Merge or delete memories.)`
      : index
  return `<index>\n${shown}\n</index>`
}

export default Plugin.define({
  id: "opencode-memo",
  async setup(ctx) {
    // The block is fixed for the life of a session: rebuilding it after each save would invalidate the prompt cache.
    const blocks = new Map<string, Promise<string | undefined>>()

    const open = async (sessionID: string) => {
      const session = await ctx.session.get({ sessionID })
      const directory = session.location.directory
      return { session, directory, stores: await openScopes(directory) }
    }

    const build = async (sessionID: string) => {
      const { session, stores } = await open(sessionID)
      // Subagents get what they need from their parent.
      if (session.parentID) return undefined
      const { project, global } = stores
      const shared =
        project === global
          ? "This session runs in the home directory, so its project memory, shown above, is also the global one."
          : `This second memory is shared by the sessions of every project. If the two disagree, the project one wins.\n\n${await showIndex(global, "global")}`
      return [
        `<project_memory directory="${project.dir}">\n${guide(ctx.options.language)}\n\n${await showIndex(project, "project")}\n</project_memory>`,
        `<global_memory directory="${global.dir}">\n${GLOBAL_GUIDE}\n\n${shared}\n</global_memory>`,
      ].join("\n\n")
    }

    const block = (sessionID: string) => {
      const known = blocks.get(sessionID)
      if (known) return known
      const created = build(sessionID).catch((error) => {
        blocks.delete(sessionID)
        console.error("opencode-memo: could not load the memory index", error)
        return undefined
      })
      blocks.set(sessionID, created)
      if (blocks.size > MAX_SESSIONS) blocks.delete(blocks.keys().next().value!)
      return created
    }

    const inject = async (event: { readonly sessionID: string; system: Array<{ type: "text"; text: string }> }) => {
      const text = await block(event.sessionID)
      if (text) event.system.push({ type: "text", text })
    }
    // Compaction and side questions reuse the conversation's cached prefix, so they need the same system prompt.
    await ctx.session.hook("context", inject)
    await ctx.session.hook("compaction", inject)
    await ctx.session.hook("generate", inject)

    // Writes follow the agent's `edit` rules, so read-only agents such as Plan can't change the memory.
    const assertEdit = async (
      directory: string,
      file: string,
      context: { sessionID: string; agent: string; messageID: string; id: string },
    ) => {
      const relative = path.relative(directory, file)
      const resource = relative.startsWith("..") ? file : relative
      await ctx.permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        source: { type: "tool", messageID: context.messageID, id: context.id },
        action: "edit",
        resources: [resource],
        save: [resource],
      })
    }

    await ctx.tool.transform((editor) => {
      editor.namespace({ name: "memory", description: "Persistent memory, per project and global" })
      editor.add({
        name: "read",
        description: "Read one memory in full, or the current index of its scope when no name is given.",
        input: { type: "object", properties: { name: nameInput, scope: scopeInput }, additionalProperties: false },
        options: { namespace: "memory", codemode: false },
        execute: async (raw, context) => {
          const { name, scope = "project" } = raw as { name?: string; scope?: Scope }
          const { stores } = await open(context.sessionID)
          if (!name) return { content: (await stores[scope].index()) || `The ${scope} memory is empty.` }
          return { content: await (await locate(stores, scope, name)).read(name) }
        },
      })
      editor.add({
        name: "save",
        description:
          "Create or update a memory and its index line. Use it on your own initiative, following the project_memory and global_memory instructions.",
        input: {
          type: "object",
          properties: {
            name: nameInput,
            scope: scopeInput,
            description: {
              type: "string",
              description:
                "One plain sentence of about 100 characters for the index: specific enough to know when to read the memory",
            },
            type: { type: "string", enum: [...TYPES] },
            content: contentInput,
            replace: { type: "boolean", description: "Replace an existing memory you have already read" },
          },
          required: ["name", "description", "type", "content"],
          additionalProperties: false,
        },
        options: { namespace: "memory", codemode: false },
        execute: async (raw, context) => {
          const input = raw as {
            name: string
            scope?: Scope
            description: string
            type: MemoryType
            content: string[]
            replace?: boolean
          }
          const scope = input.scope ?? "project"
          const { directory, stores } = await open(context.sessionID)
          await assertEdit(directory, stores[scope].file(input.name), context)
          const outcome = await stores[scope].save({
            ...input,
            content: input.content.join("\n"),
            sessionID: context.sessionID,
          })
          return { content: `Memory "${input.name}" ${outcome} in the ${scope} scope.` }
        },
      })
      editor.add({
        name: "delete",
        description: "Delete a memory that is wrong or no longer useful, and its index line.",
        input: {
          type: "object",
          properties: { name: nameInput, scope: scopeInput },
          required: ["name"],
          additionalProperties: false,
        },
        options: { namespace: "memory", codemode: false },
        execute: async (raw, context) => {
          const { name, scope = "project" } = raw as { name: string; scope?: Scope }
          const { directory, stores } = await open(context.sessionID)
          const store = await locate(stores, scope, name)
          await assertEdit(directory, store.file(name), context)
          return { content: `Memory "${name}" deleted from the ${scope} scope. Its content was:\n\n${await store.delete(name)}` }
        },
      })
    })
  },
})
