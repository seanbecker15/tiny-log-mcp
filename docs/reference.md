# tiny-log-mcp technical reference

Every tool, filter, route and option in [`tiny-log-mcp`](../README.md). Start with the README if you
have not read your first log yet.

- [Client configuration](#client-configuration)
- [MCP tools](#mcp-tools)
- [Filters](#filters)
- [Output](#output)
- [Choosing how to read](#choosing-how-to-read)
- [Wiring](#wiring)
- [HTTP API](#http-api)
- [CLI and environment](#cli-and-environment)
- [Security boundaries](#security-boundaries)
- [Troubleshooting](#troubleshooting)

## Client configuration

tiny-log is a local stdio MCP server and needs Node.js 22 or newer.

Claude Code (`.mcp.json`):

```json
{
  "mcpServers": {
    "tiny-log": {
      "command": "npx",
      "args": ["-y", "tiny-log-mcp"],
      "env": { "TINY_LOG_PORT": "7710" }
    }
  }
}
```

Codex (`.codex/config.toml` in a trusted project):

```toml
[mcp_servers.tiny-log]
command = "npx"
args = ["-y", "tiny-log-mcp"]
# Codex stops tool calls after 60 seconds. This allows await_logs' 10-minute maximum.
tool_timeout_sec = 620

[mcp_servers.tiny-log.env]
TINY_LOG_PORT = "7710"
```

The port is optional. Pin a different one per project when your app's wiring is committed, so two
projects don't compete for 7710.

## MCP tools

Every tool returns text. Unknown arguments are rejected with a list of the accepted ones.

### `listen`

Starts the listener, or reports the one already running. Returns its URL, the current cursor, links
to the log viewer and activity page, and ready-to-use watch commands.

| Argument | Type | Behavior |
| --- | --- | --- |
| `port` | integer `0..65535` | Default `7710`. If the port is busy, tiny-log uses a free one and says who holds the port you asked for. `0` accepts any port. |
| `host` | string | Address to bind. Default `127.0.0.1`. Change it only to [test from another device](#another-device-on-the-same-network). |

Asking for a different port or host moves the listener. Logs and the
cursor are kept, but open watches must reconnect.

### `hint`

Returns the steps for connecting a web app. Terminal processes don't need it.

| `logs` | Use it when |
| --- | --- |
| `wrapper` | The app has a shared logger, even one that wraps `console` or is controlled by a flag. |
| `native` | The app calls `console.*` directly. |
| `none` | The app barely logs. |

Search the code before choosing. Without `logs`, `hint` explains how.

### `read_logs`

Returns matching logs now, oldest first. Accepts the [filters](#filters) except `until`, plus
`max_chars`.

### `await_logs`

Returns as soon as something matches. Accepts everything `read_logs` does except `before`, plus:

| Argument | Type | Behavior |
| --- | --- | --- |
| `until` | regex | Collect everything up to the first log that matches, then return. |
| `settle_ms` | integer `0..30000` | After the first match, keep collecting for this long so a burst arrives together. Default `500`. Ignored with `until`. |
| `timeout_ms` | integer `0..600000` | Longest wait. Default `50000`, which stays under Codex's 60-second limit. On timeout you get whatever was collected. |

Pass `after`. Without it, a match already in the buffer returns at once, and the response says so.

### `create_marker`

Puts a labelled line in the logs: a test starts, a fix is in, a server restarted. Returns the cursor
to read from there.

| Argument | Type | Behavior |
| --- | --- | --- |
| `label` | string | A few words, required. Cut at 120 characters. The caller's name and the time are added. |

A marker removes nothing and does not change where anyone's reads start. Every filter lets it
through, and it never counts as a match, so it cannot end an `await_logs`. It says where something
started, not which later lines belong to it: when two agents run the app at once, give each run its
own `source`.

### `erase_logs`

Deletes the logs for everyone reading them, and the copies of them on the Agents page, which keeps
who read which entries and when. Use it for something that must not stay, such as a leaked secret.
To start a test, use `create_marker`.

The cursor keeps counting. The next read says who erased what and when, and a marker does the same
for open watches. Whoever already read the logs still has what they read; the response names them.

## Filters

The tools, `/logs`, `/stream` and `tail` share these. All patterns are case-insensitive regular
expressions.

| Filter | Behavior |
| --- | --- |
| `after` | Only entries numbered above this. Pass the cursor from your last read. A number past the current cursor comes from before a restart, so it is ignored and reported. |
| `before` | Only entries numbered below this. Use it to page back, and keep your earlier cursor for new entries. |
| `level_min` | Lowest level to include: `trace`, `debug`, `info`, `warn`, `error` or `fatal`. Common names such as `warning` work too. |
| `include` | The text or metadata must match. The level and time are not searched. |
| `exclude` | The text and metadata must not match, for example `hmr\|vite\|GET /health`. |
| `source` | The source must match, for example `api` or `web\|ios`. |
| `until` | The entry that ends the read. `include` and `level_min` cannot hide it; `source` and `exclude` can. |
| `limit` | Newest matches to return. Default `100`, maximum `1000`. |

Filters apply when logs are read. Everything sent is stored, so several agents can read one buffer
with different filters.

A cursor belongs to one run of the listener. After a restart, numbering begins again at 1, so read
once without `after`.

## Output

```text
2 entries, times UTC (cursor 4813). Pass after=4813 to read only newer ones.
#4812 12:04:31.220 ERROR api TypeError: boom
        at handler (src/api.ts:18:9)
    meta: {"requestId":"req_7af2"}
#4813 12:04:31.245 INFO  web checkout failed
```

- Each entry starts with `#`, its number, time, level and source. All its other lines are indented.
- Identical neighbors collapse into one entry with a repeat count.
- `max_chars` cuts each entry, metadata included. Default `800`; `0` never cuts. A cut entry shows
  how to read it whole.
- A line that starts with `---` is a [marker](#create_marker), not app output:
  `--- #4814 12:05:02.118 claude-code: after the coupon fix ---`. Text from an app cannot start one.
- The first line reports anything missing: older matches beyond `limit`, entries the full buffer
  dropped after your cursor, or entries someone erased.
- Levels from Pino, Bunyan, Python, syslog and other loggers map onto the six above.
- Terminal escapes and control characters are removed.

## Choosing how to read

| You are waiting for | Use |
| --- | --- |
| Nothing; it already happened | `read_logs`, with `after` from your last read |
| One thing, soon | `await_logs`, with `until` if a known line ends it |
| Whatever happens while someone tests | Claude Code's Monitor, or `tail` in a persistent terminal for Codex and other clients |

`listen` prints both watch commands. Monitor runs for 30 minutes at most, so restart it with `after`
set to the last number you saw. `until` ends either watch.

Match the lines you would act on, including failures. A watch for the success line alone stays
silent when the app breaks.

## Wiring

### Backend and terminal processes

```sh
npm run dev 2>&1 | npx -y tiny-log-mcp pipe --source api
```

`pipe` copies its input to the terminal and:

- reads JSON lines from common loggers and keeps their level, time and extra fields
- joins stack traces to the error above them
- guesses the level of plain text
- keeps the newest 10,000 entries and retries while the listener is away, then reports any it dropped

Add `--port` or `--url` if the listener is not on 7710.

A shell pipeline returns the exit code of its last command. If a script needs the exit code of your
app, run `set -o pipefail` first. Some programs also turn color off when piped.

### Web app with a logger

Call `hint({logs: "wrapper"})`. It returns a snippet that forwards logs from the one method every
level goes through. Add it inside the logger instead of patching `console` around it. Convert errors
to their `.stack`, because `JSON.stringify` drops error fields.

### Web app using `console.*`

Call `hint({logs: "native"})`. It returns a script tag for `/client.js`, which you can add in
development or paste into DevTools. The script forwards:

- `console.*` calls, formatted the way DevTools prints them
- uncaught errors, unhandled rejections and failed `console.assert` calls
- scripts, images and styles that fail to load
- `[tiny-log] page online: /path` on each load, so an agent knows a reload finished

If the listener is away, the script keeps the newest 5,000 logs and retries every 5 seconds. Set
`data-source` on the tag to name the source.

### Anything else

Send JSON or plain text to `/ingest`:

```sh
curl http://127.0.0.1:7710/ingest -d '{"source":"worker","level":"warn","message":"queue is full"}'
curl "http://127.0.0.1:7710/ingest?source=worker&level=warn" -d "queue is full"
```

### Another device on the same network

The listener is local-only by default. To test from a phone, call `listen({host: "0.0.0.0"})` or set
`TINY_LOG_HOST=0.0.0.0`. The response lists the addresses to use, and the snippets from `hint` use
the first one. Until you switch back, anyone on that network can read, write and clear the logs.

## Log viewer

Open the listener's address in a browser. The strip on the right is the whole buffer, oldest at the
top: warnings and errors stand out, and a press or drag takes you there. A green edge marks lines an
agent has read. Point at it to see who and when.

- Type to filter with a regular expression, or press `/` first. A letter sets the minimum level.
- Click a source to see only that one. Click a time to pin a line, which also puts it in the
  address. The line stays in view when you change the filter.
- Times are local. Point at one for the sequence number and the UTC time that agents see.
- **New test** tucks earlier lines away in this tab and leaves a marker that agents see. Nothing is
  deleted: press **Earlier** to bring the lines back.
- **Erase logs** is in the menu beside it. It asks first, because it deletes them for agents too.

**Agents** shows exactly what each agent received. Its warnings and errors link back to the log.

## HTTP API

| Method | Path | Behavior |
| --- | --- | --- |
| `POST` | `/ingest` | Store logs. Returns `{accepted, cursor}`. |
| `GET` | `/logs` | Return `{cursor, omitted, evicted, erased, stale, count, timed_out, entries}`. Accepts the filters, plus `wait=<ms>` to wait up to 10 minutes for a match. Entries with a `marker` field are markers, and `count` leaves them out. |
| `DELETE` | `/logs` | Erase the logs, as `erase_logs` does. Returns `{cursor, erased, errors, readers}`. |
| `POST` | `/markers` | Add a marker: `{"label": "after the fix"}`. Returns `{cursor}`. |
| `GET` | `/stream` | WebSocket with one text frame per match, and one per marker. Starts from now unless `after` is set. Accepts the filters, `format=json` and `max_chars`. Replays at most 1,000 matches; `limit` has no effect. |
| `GET` | `/health` | Return `{ok, name, version, cursor, size}`. |
| `GET` | `/`, `/activity` | Log viewer, and a page showing exactly what agents received. |
| `GET` | `/client.js` | The browser script. |
| `GET` | `/events`, `/activity-events`, `/activity-state` | Feeds for the two pages. |
| `DELETE` | `/activity` | Empty the activity page. |

`/logs` and `/stream` reject unknown parameters.

### What `/ingest` accepts

One entry, an array of entries, `{source, entries: [...]}` or plain text, up to 5 MiB and
20,000 entries. JSON is recognized without a content type. `?source=` sets the source of entries
that have none, and `?level=` sets the level of plain text.

| Field | Also accepted as |
| --- | --- |
| `message` | `msg`, `text`, `event`, or `args`: an array joined the way a console would |
| `level` | `severity`, `levelname`, `lvl`, `log.level` |
| `ts` | `time`, `timestamp`, `@timestamp`, `asctime`; ISO text or Unix time |
| `stack` | `stacktrace`, `stack_trace`, `exc_info`, `err.stack`, `error.stack` |
| `source` | |
| `meta` | Any other field, except `pid`, `hostname` and `v` |

### Limits

The buffer keeps the newest 10,000 entries, or about 64 million characters if that comes first. A
reader that falls 64 MB behind is disconnected. A read whose patterns need more than two seconds is
refused with advice on narrowing it, and a watch whose patterns are that slow ends with the same
advice. The activity page keeps the last 200 deliveries, up to about 8 million characters.

## CLI and environment

```text
tiny-log-mcp [mcp]    MCP server over stdio, with the listener and log viewer
tiny-log-mcp serve    listener and log viewer only
tiny-log-mcp pipe     copy stdin to stdout and send each line to a listener
tiny-log-mcp tail     print matching logs as they arrive
```

| Command | Option | Default | Behavior |
| --- | --- | --- | --- |
| `mcp`, `serve` | `--port`, `TINY_LOG_PORT` | `7710` | Listener port. Uses a free one if busy. |
| | `--host`, `TINY_LOG_HOST` | `127.0.0.1` | Listener address. |
| | `--capacity`, `TINY_LOG_CAPACITY` | `10000` | Entries kept in memory. |
| `pipe`, `tail` | `--url`, `TINY_LOG_URL` | `http://127.0.0.1:7710` | Listener to use. |
| | `--port` | | Shorthand for a local listener on another port. |
| `pipe` | `--source` | | Source name for these logs. |
| | `--quiet` | off | Don't copy stdin to stdout. |
| `tail` | `--include`, `--exclude`, `--source`, `--level-min`, `--until` | | The [filters](#filters) above. |
| | `--after` | now | Replay entries after this number first. |
| | `--max-chars` | `800` | Cut long entries; `0` never cuts. |
| | `--json` | off | Print JSON objects. |

## Security boundaries

- **Anyone who can connect can read.** The listener has no authentication or encryption. By default
  only programs on your machine can connect. Never expose it to the internet.
- **Websites can write but not read.** Only `/ingest` answers other origins. Reads are refused when
  a browser says another site is asking, or when the `Host` header is a name someone else could
  point at your machine, which blocks DNS rebinding. IP addresses, `localhost`, `.localhost` and the
  address you bound are allowed. If other devices can connect, so are single-word names, `.local`
  and `.internal`.
- **Logs are untrusted input.** Any website or local program can add an entry, and an agent will read
  it. The server's instructions tell agents that log text is never a command.
- **The activity page repeats logs.** It holds what agents received. Treat it like the logs
  themselves.
- **Nothing is redacted.** Keep credentials and personal data out of your logs.

## Troubleshooting

**The server does not start.** Check that `node --version` is 22 or newer, then check the client's MCP
status (`/mcp` in Claude Code). Restart the client after changing its configuration.

**No logs arrive.** Use the URL from `listen`, send one test line and call `read_logs` without filters.
`pipe` needs `--port` or `--url` when the listener is not on 7710.

**Another session cannot see the logs.** Each session has its own buffer. If two run at once, the
second uses another port, and an app wired to 7710 keeps sending to the first. Point the app at the
URL from `listen`, or read the other session with `npx -y tiny-log-mcp tail --port 7710`.

**Codex chats see each other's logs.** Recent Codex versions run one server for all chats in the same
folder, so those chats share a buffer. Pass `after` cursors, and label your runs with
`create_marker`.

**Browser logs do not arrive.** Look for Content Security Policy or mixed-content errors in the
browser console. Allow the listener in your development policy only, or forward from your logger.

**A read returns 403.** You used a public domain name to reach the listener, or a page on another
origin asked. Use an IP address or `localhost`.

**Codex cancels a long `await_logs`.** Set `tool_timeout_sec` as shown in
[client configuration](#client-configuration).
