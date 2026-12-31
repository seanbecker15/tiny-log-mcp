import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import pkg from "../package.json" with { type: "json" };
import server from "../server.json" with { type: "json" };
import { FILTER_KEYS } from "../src/filter.js";
import { createTools } from "../src/mcp.js";
import { createStore } from "../src/store.js";

const read = (/** @type {string} */ path) =>
  readFile(new URL(`../${path}`, import.meta.url), "utf8");
const [readme, reference, cli, routes] = await Promise.all(
  ["README.md", "docs/reference.md", "bin/tiny-log-mcp.js", "src/server.js"].map(read),
);

/** @param {string} text @param {Iterable<string>} terms */
function assertMentions(text, terms) {
  const missing = [...terms].filter((term) => !text.includes(`\`${term}\``));
  assert.deepEqual(missing, [], "missing from the docs");
}

test("the docs name every tool, argument and filter", () => {
  const { tools } = createTools({ store: createStore() });
  const names = tools.map((tool) => tool.name);
  assertMentions(readme, names);
  assertMentions(reference, names);
  assertMentions(
    reference,
    tools.flatMap((tool) => Object.keys(tool.inputSchema.properties)),
  );
  assertMentions(reference, FILTER_KEYS);
});

test("the reference names every CLI option, environment variable and route", () => {
  const documented = (/** @type {RegExp} */ pattern, /** @type {string} */ text) =>
    new Set(text.match(pattern));
  const options = documented(/--[a-z][a-z-]+/g, cli);
  options.delete("--help");
  options.delete("--version");
  assert.ok(options.size > 10);
  assertMentions(reference, options);
  assertMentions(reference, documented(/TINY_LOG_[A-Z]+/g, cli));

  const paths = [...routes.matchAll(/case "[A-Z]+ (\/[a-z-]+)"/g)].map(([, path]) => path);
  assert.ok(paths.length > 5);
  assertMentions(reference, [...paths, "/ingest", "/stream", "/client.js"]);
});

test("the README and the CLI help show the same install commands", () => {
  for (const client of ["claude", "codex"]) {
    const command = `${client} mcp add tiny-log -- npx -y tiny-log-mcp`;
    assert.ok(readme.includes(command));
    assert.ok(cli.includes(command));
  }
});

test("links between the docs resolve", async () => {
  /** @type {Record<string, string>} */
  const docs = { "README.md": readme, "docs/reference.md": reference };
  for (const [from, text] of Object.entries(docs)) {
    for (const [, target] of text.matchAll(/\]\((?!https?:)([^)]+)\)/g)) {
      const [path, anchor] = target.split("#");
      const file = path ? new URL(path, `file:///${from}`).pathname.slice(1) : from;
      const linked = docs[file] ?? (await read(file));
      if (!anchor) continue;
      const anchors = [...linked.matchAll(/^#+ (.+)$/gm)].map(([, heading]) =>
        heading
          .toLowerCase()
          .replace(/[^\w\s-]/g, "")
          .replaceAll(" ", "-"),
      );
      assert.ok(anchors.includes(anchor), `${from} links to missing ${target}`);
    }
  }
});

test("server.json describes this package", () => {
  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version);
  assert.equal(server.packages[0].identifier, pkg.name);
  assert.equal(server.packages[0].version, pkg.version);
});
