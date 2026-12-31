#!/usr/bin/env node
import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { nonNegativeInt } from "../src/filter.js";
import { runMcp } from "../src/mcp.js";
import { runPipe } from "../src/pipe.js";
import { DEFAULT_HOST, DEFAULT_PORT, startServer } from "../src/server.js";
import { createStore, DEFAULT_CAPACITY } from "../src/store.js";
import { runTail } from "../src/tail.js";
import { errorMessage } from "../src/util.js";

const HELP = `tiny-log-mcp ${pkg.version} — live app logs for coding agents, kept in local memory

Usage: tiny-log-mcp [command] [options]

  mcp     MCP server over stdio, plus the log listener and web UI (default)
  serve   log listener and web UI only
  pipe    copy stdin to stdout and send each line to a listener
  tail    print matching logs as they arrive

mcp, serve
  --port <n>          listener port [${DEFAULT_PORT}]            TINY_LOG_PORT
  --host <address>    listener address [${DEFAULT_HOST}]    TINY_LOG_HOST
  --capacity <n>      entries kept in memory [${DEFAULT_CAPACITY}]  TINY_LOG_CAPACITY

pipe, tail
  --url <url>         listener to use                 TINY_LOG_URL
                      [http://${DEFAULT_HOST}:${DEFAULT_PORT}]
  --port <n>          same, for a local listener on another port

pipe
  --source <name>     label for these logs, such as api
  --quiet             do not copy stdin to stdout

tail
  --include <regex>   only logs whose text or metadata matches
  --exclude <regex>   drop logs whose text or metadata matches
  --source <regex>    only logs from matching sources
  --level-min <level> trace, debug, info, warn, error or fatal
  --after <seq>       replay logs after this one first [start from now]
  --until <regex>     stop after the first match
  --max-chars <n>     cut long logs here; 0 never cuts [800]
  --json              print JSON objects

  -h, --help
  -v, --version

Examples:
  claude mcp add tiny-log -- npx -y tiny-log-mcp
  codex mcp add tiny-log -- npx -y tiny-log-mcp
  npm run dev 2>&1 | npx -y tiny-log-mcp pipe --source api
  npx -y tiny-log-mcp tail --include 'checkout|error' --until 'order placed'
`;

/** @type {Record<string, string[]>} */
const COMMANDS = {
  mcp: ["port", "host", "capacity"],
  serve: ["port", "host", "capacity"],
  pipe: ["url", "port", "source", "quiet"],
  tail: [
    "url",
    "port",
    "include",
    "exclude",
    "source",
    "level-min",
    "after",
    "until",
    "max-chars",
    "json",
  ],
};
const FLAGS = ["quiet", "json"];

try {
  await main();
} catch (err) {
  fail(errorMessage(err));
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      ...Object.fromEntries(
        Object.values(COMMANDS)
          .flat()
          .map((name) => [name, { type: FLAGS.includes(name) ? "boolean" : "string" }]),
      ),
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
    allowPositionals: true,
  });
  const [command = "mcp", extra] = positionals;
  if (values.help || command === "help") return void process.stdout.write(HELP);
  if (values.version) return void process.stdout.write(`${pkg.version}\n`);
  if (!Object.hasOwn(COMMANDS, command)) fail(`unknown command: ${command}`);
  if (extra) fail(`unexpected argument: ${extra}`);
  for (const name of Object.keys(values)) {
    if (!COMMANDS[command].includes(name)) fail(`--${name} does not apply to ${command}`);
  }

  const options = /** @type {Record<string, any>} */ (values);
  const env = process.env;
  const port = nonNegativeInt(options.port || env.TINY_LOG_PORT, DEFAULT_PORT, "port");
  if (port > 65535) fail("port must be at most 65535");
  const url = options.url || (!options.port && env.TINY_LOG_URL) || `${DEFAULT_HOST}:${port}`;
  // An empty host would bind every interface.
  const host = options.host || env.TINY_LOG_HOST || DEFAULT_HOST;
  const createBuffer = () =>
    createStore({
      capacity: nonNegativeInt(
        options.capacity || env.TINY_LOG_CAPACITY,
        DEFAULT_CAPACITY,
        "capacity",
      ),
    });

  switch (command) {
    case "mcp":
      if (process.stdin.isTTY) {
        process.stderr.write(
          "tiny-log-mcp: waiting for an MCP client on stdin. To use it by hand, run: tiny-log-mcp serve\n",
        );
      }
      return runMcp({ store: createBuffer(), defaults: { port, host } });

    case "serve": {
      const listener = await startServer(createBuffer(), { port, host });
      if (port !== 0 && listener.port !== port) console.log(`Port ${port} is busy.`);
      console.log(`tiny-log-mcp listening at ${listener.url}`);
      for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, listener.close);
      return;
    }

    case "pipe":
      if (process.stdin.isTTY) {
        fail("pipe reads from stdin: npm run dev 2>&1 | npx -y tiny-log-mcp pipe --source api");
      }
      // Ctrl-C reaches the whole pipeline. Outlive the app, to pass on what it
      // prints while shutting down; its exit ends our stdin.
      for (const signal of ["SIGINT", "SIGHUP"]) process.on(signal, () => {});
      return runPipe({ url, source: options.source, quiet: options.quiet });

    case "tail": {
      const clean = await runTail({
        url,
        query: {
          include: options.include,
          exclude: options.exclude,
          level_min: options["level-min"],
          source: options.source,
          after: options.after,
          until: options.until,
          format: options.json ? "json" : undefined,
          max_chars: options["max-chars"],
        },
      });
      if (!clean) process.exitCode = 1;
    }
  }
}

/** @param {string} message @returns {never} */
function fail(message) {
  process.stderr.write(`tiny-log-mcp: ${message}\nRun tiny-log-mcp --help for usage.\n`);
  process.exit(1);
}
