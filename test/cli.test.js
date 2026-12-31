import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { observers, startListener, within } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/tiny-log-mcp.js", import.meta.url));
const NODE = JSON.stringify(process.execPath);
const CLI = `${NODE} ${JSON.stringify(BIN)}`;

/** Runs the CLI to completion. */
async function cli(args, { input = "", env = {} } = {}) {
  const child = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, ...env } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdin.end(input);
  const [code] = await within(5000, once(child, "close"), args.join(" "));
  return { code, stdout, stderr };
}

test("--help fits a terminal and --version prints the version", async () => {
  const help = await cli(["--help"]);
  assert.equal(help.code, 0);
  assert.deepEqual(
    help.stdout.split("\n").filter((line) => line.length > 80),
    [],
  );
  assert.match((await cli(["-v"])).stdout, /^\d+\.\d+\.\d+\n$/);
});

test("mistakes get one clear line, not a stack trace", async () => {
  const cases = [
    [["--nope"], /Unknown option '--nope'/],
    [["frobnicate"], /unknown command: frobnicate/],
    [["serve", "--port", "99999"], /port must be at most 65535/],
    [["serve", "--host", "203.0.113.1", "--port", "0"], /EADDRNOTAVAIL/],
    [["serve", "--include", "x"], /--include does not apply to serve/],
    [["tail", "--include", "("], /include is not a valid regular expression/],
    [["tail", "--level-min", "loud"], /level_min must be one of/],
    [["tail", "--url", "127.0.0.1:1"], /cannot connect to ws:\/\/127\.0\.0\.1:1/],
  ];
  await Promise.all(
    cases.map(async ([args, message]) => {
      const { code, stderr } = await cli(args);
      assert.equal(code, 1, args.join(" "));
      assert.match(stderr, message);
      assert.equal(stderr.trim().split("\n").length, 2, stderr);
    }),
  );
});

test("pipe delivers to the listener named by --port, --url or TINY_LOG_URL", async () => {
  const { listener, store } = await startListener();
  await cli(["pipe", "--port", String(listener.port)], { input: "by port\n" });
  await cli(["pipe", "--url", `127.0.0.1:${listener.port}`], { input: "by url\n" });
  await cli(["pipe"], { input: "by env\n", env: { TINY_LOG_URL: listener.url } });
  assert.deepEqual(
    store.read({ after: 0, limit: 9 }).entries.map((e) => e.text),
    ["by port", "by url", "by env"],
  );
  await listener.close();
});

const posixOnly = { skip: process.platform === "win32" && "needs POSIX signals and a shell" };

test("Ctrl-C: pipe passes on what the app prints while shutting down", posixOnly, async () => {
  const { listener, store } = await startListener();
  const app = `
    process.on("SIGINT", () => {
      console.log("closing");
      setTimeout(() => { console.log("closed"); process.exit(0); }, 200);
    });
    console.log("ready");
    setInterval(() => {}, 1000);`;
  const pipeline = `${NODE} -e '${app}' | ${CLI} pipe --port ${listener.port}`;
  const shell = spawn("sh", ["-c", pipeline], { detached: true });
  let stdout = "";
  const ready = new Promise((resolve) => {
    shell.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes("ready")) resolve();
    });
  });
  await within(5000, ready, "app start");
  process.kill(-shell.pid, "SIGINT"); // the whole process group, as a terminal does
  await within(5000, once(shell, "close"), "shutdown");
  assert.equal(stdout, "ready\nclosing\nclosed\n");
  assert.deepEqual(
    store.read({ after: 0, limit: 9 }).entries.map((e) => e.text),
    ["ready", "closing", "closed"],
  );
  await listener.close();
});

test("pipe and tail end quietly when `head` has seen enough", posixOnly, async () => {
  const { listener, store } = await startListener();
  store.add({ text: "one" });
  store.add({ text: "two" });
  const commands = [
    `printf 'a\\nb\\n' | ${CLI} pipe --port ${listener.port} | head -1`,
    `(printf 'a\\n'; sleep 0.5; printf 'b\\n'; sleep 0.2) | ${CLI} pipe --port ${listener.port} | head -1`,
    `${CLI} tail --after 0 --until two --port ${listener.port} | head -1`,
  ];
  await Promise.all(
    commands.map(async (command) => {
      const shell = spawn("sh", ["-c", command]);
      let stderr = "";
      shell.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      shell.stdout.resume();
      await within(5000, once(shell, "close"), command);
      assert.equal(stderr, "", command);
    }),
  );
  await listener.close();
});

test("serve stops on SIGINT with a watcher attached", posixOnly, async () => {
  const child = spawn(process.execPath, [BIN, "serve", "--port", "0"]);
  const [banner] = await once(child.stdout, "data");
  const url = String(banner).match(/http:\S+/)[0];
  const ws = new WebSocket(`${url.replace("http", "ws")}/stream`);
  await once(ws, "open");
  child.kill("SIGINT");
  const [code] = await within(10_000, once(child, "exit"), "exit");
  assert.equal(code, 0);
});

test("pipe --quiet prints nothing, and tail fails when the listener goes away", async () => {
  const { listener, store } = await startListener();
  const quiet = await cli(["pipe", "--quiet", "--port", `${listener.port}`], { input: "hidden\n" });
  assert.deepEqual([quiet.code, quiet.stdout, store.cursor], [0, "", 1]);
  const watching = cli(["tail", "--port", `${listener.port}`]);
  await observers(listener.activity, "streams", 1);
  await listener.close();
  const { code, stderr } = await watching;
  assert.equal(code, 1);
  assert.match(stderr, /stream closed: the listener stopped/);
});
