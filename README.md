# tiny-log-mcp

[![CI](https://github.com/seanbecker15/tiny-log-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/seanbecker15/tiny-log-mcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/tiny-log-mcp.svg)](https://www.npmjs.com/package/tiny-log-mcp)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](https://nodejs.org/)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

tiny-log lets coding agents read your app's logs while it runs. Your browser, backend and tests
send logs to one local buffer. The agent reads only the lines it needs, so you stop pasting
console output.

```text
38 entries, times UTC (cursor 4849). Pass after=4849 to read only newer ones.
#4812 12:04:31.220 ERROR api TypeError: Cannot read properties of undefined (reading 'id')
        at Service.load (src/service.ts:88:14)
    meta: {"reqId":"r1"}
#4813 12:04:31.221 WARN  web fetch /api/items 500
(repeated ×36, through #4849)
```

You see the same logs in the viewer. The green edge marks what the agent has read.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/seanbecker15/tiny-log-mcp/main/docs/images/viewer-dark.png">
  <img alt="The log viewer: a database error with its stack, the warnings before it, and a strip of the whole log on the right" src="https://raw.githubusercontent.com/seanbecker15/tiny-log-mcp/main/docs/images/viewer-light.png">
</picture>

Logs stay in memory on your machine. There are no runtime dependencies.

## Install

Requires Node.js 22 or newer.

```sh
# Claude Code
claude mcp add tiny-log -- npx -y tiny-log-mcp

# Codex CLI, desktop app and IDE extension
codex mcp add tiny-log -- npx -y tiny-log-mcp
```

Restart the client if it was already open. It starts and stops tiny-log with each session. Other
MCP clients can run the same `npx` command over stdio.

## Use it

Ask the agent:

```text
Use tiny-log to inspect my app logs.
```

The agent starts the listener, gives you a link to the live log viewer and helps connect your app:

- **Backend or terminal process:** pipe its output.

  ```sh
  npm run dev 2>&1 | npx -y tiny-log-mcp pipe --source api
  ```

- **Web app:** the agent checks how your app logs, then adds a small development-only hook. It
  forwards from your logger if you have one, and from `console.*` if you don't.

Then reproduce the problem. The agent reads what happened, or waits for it.

Once logs arrive, ask the agent to save the setup in `AGENTS.md` or `CLAUDE.md`. The next session
can then skip this step. The [wiring reference](docs/reference.md#wiring) covers phones, loggers
and other languages.

## MCP tools

| Tool | What it does |
| --- | --- |
| `listen` | Starts or reports the listener. Returns its URL and the commands for watching it. |
| `hint` | Returns the steps for connecting a web app, based on how it logs. |
| `read_logs` | Reads matching logs now. |
| `await_logs` | Waits for a matching log, or collects everything up to one. |
| `create_marker` | Labels a point in the logs, such as a new test or a fix. Everyone reading sees it. |
| `erase_logs` | Deletes the logs for everyone, for example after a secret leaked into them. |

Agents can filter by level, source, text or position. Each read returns a cursor, so the next read
can return only what is new. For longer tests, Claude Code's Monitor or
`npx -y tiny-log-mcp tail` delivers each match as it happens.

See the [technical reference](docs/reference.md) for every argument, the HTTP API and the CLI.

## What it saves

Filters save the tokens. We measured one synthetic development log: 1,000 lines of health checks,
hot reloads and requests, with one crash and 37 failed fetches inside.

| What the agent reads | Characters | Share of the raw log |
| --- | --- | --- |
| Raw log, pasted | 29,394 | 100% |
| `read_logs` with `level_min: "warn"` | 553 | 2% |
| `read_logs` with no arguments (newest 100) | 5,889 | 20% |
| `read_logs` with `limit: 1000` | 55,283 | 188% |

The last row costs more than pasting because every entry gains a number, time and level. The tool
definitions and instructions also add about 7,500 characters to a session, unless the client loads
tools on demand.

## Privacy and security

- The listener accepts connections only from your machine unless you change its address.
- Logs are never written to disk. They disappear when the session ends.
- Websites you visit can send logs to the listener but cannot read them.
- There is no authentication or encryption. Never expose the listener to the internet.
- Logs can contain tokens and personal data. Filters limit what the agent reads, not what the
  buffer holds, so keep secrets out of your logs.

Read the [security boundaries](docs/reference.md#security-boundaries) before you test from another
device. Report vulnerabilities [privately](SECURITY.md).

## If no logs arrive

1. Use the URL from `listen`. If port 7710 is busy, tiny-log picks another one.
2. Send one test line, then call `read_logs` without filters.
3. For a web app, look for Content Security Policy or mixed-content errors in the browser console.

Each session has its own buffer, so an app connected to one session is invisible to another. See
[troubleshooting](docs/reference.md#troubleshooting) for more.

## Contribute

Issues and pull requests are welcome. [`AGENTS.md`](AGENTS.md) describes the code layout, the rules
and the release process.

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
```

## Author

Built by [Sean Becker](https://seanbecker.me). For a worked example, read
[Giving Coding Agents Runtime Evidence](https://seanbecker.me/blog/giving-agents-runtime-evidence).

## License

MIT
