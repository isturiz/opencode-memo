# opencode-memo

Persistent memory for **OpenCode V2 (2.7.0 or newer)**, in plain Markdown files.

The agent saves what will matter in a later session, such as your preferences,
decisions and where things live, and finds it again next time. There is no
database, no service and no extra model call.

## Installation

```sh
opencode plugin add opencode-memo@latest
```

Or add it to `~/.config/opencode/opencode.jsonc` yourself, keeping your other
entries:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-memo@latest"]
}
```

With `@latest`, OpenCode installs new versions on its own. To stay on one
version, use `opencode-memo@0.1.0`.

Or point it to a local checkout with an absolute path:

```jsonc
{
  "plugins": ["/absolute/path/opencode-memo"]
}
```

Sessions opened after that have the memory.

### Language

By default the agent writes memories in the language you write in. To always use
the same one, set `language` to its name:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-memo@latest",
      "options": { "language": "English" }
    }
  ]
}
```

The default is `"auto"`. Existing memories are not translated.

## How it works

There are two memories:

| Scope | Directory | Seen by |
| --- | --- | --- |
| `project` (default) | `<project>/.opencode/memory` | Sessions in that repository, including its linked worktrees |
| `global` | `~/.opencode/memory` | Sessions in every project |

Each memory is one Markdown file with a name, a description and a type
(`feedback`, `project`, `reference` or `user`). `MEMORY.md` is the index, with
one line per memory.

A session starts with both indexes in its instructions, and the agent opens a
memory in full only when it needs it. What is saved during a session shows up in
the indexes of later ones. Subagents don't get the indexes.

Outside Git, the project is the directory the session runs in. In your home
directory both scopes are the same memory.

## Usage

The agent saves on its own. You can also ask:

- "Remember that we deploy from the release branch."
- "Remember globally that I prefer pnpm."
- "Forget what you saved about the old server."

When it saves, you see a one-sentence summary, which is also the memory's line in
the index. Click the call to read the whole memory.

The files are yours to read and edit. If you change a description, or delete a
file, update its line in `MEMORY.md` too.

The agent has three tools, all with an optional `scope`:

| Tool | What it does |
| --- | --- |
| `memory_read` | Reads one memory, or the index when no name is given |
| `memory_save` | Creates a memory, or updates it with `replace: true` |
| `memory_delete` | Deletes a memory and its index line |

## Safety

- **Out of Git:** the memory directory ignores itself, without touching your
  repository's `.gitignore`. This also means Git doesn't back it up.
- **Permissions:** saving and deleting follow the agent's `edit` rules, so
  read-only agents can't change the memory.
- **Credentials:** a memory with a private key or a common token format (GitHub,
  Anthropic, OpenAI, Slack, AWS) is rejected. This catches mistakes; it is not a
  secret scanner.
- **Parallel sessions:** a lock file keeps sessions from overwriting each
  other's index lines.

Memories are sent to your model provider as part of the conversation, like any
other file the agent reads.

## Development

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm typecheck
```

Tests need [Bun](https://bun.sh).

## License

[MIT](LICENSE)
