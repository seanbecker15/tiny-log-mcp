# tiny-log-mcp — notes for coding agents

Ephemeral local log collector + MCP server. Zero runtime dependencies, Node ≥ 22, ESM.

## Commands

- `pnpm install` — pnpm 11 via mise (`mise.toml`). Lifecycle scripts are disabled repo-wide; never re-enable them.
- `pnpm test` — `node --test`. One file per module, plus the CLI, the browser client and the docs.
- `pnpm typecheck` — `tsc` over the JSDoc types in `src/` and `bin/` (no build; TypeScript + @types/node are dev-only). Keep it at zero errors.
- `pnpm lint` / `pnpm format` — Biome (lint + format). CI runs lint, typecheck and tests on Node 22/24/26.
- `pnpm start` — HTTP listener + web UI at http://127.0.0.1:7710 (`pnpm dev` restarts on change).

## CI, versions and releases

- `.github/workflows/ci.yml` runs on pull requests and pushes to `main`. It installs with
  `pnpm install --frozen-lockfile`, then runs lint, typecheck and the full test suite on every
  supported Node line (22, 24 and 26). Run the same three checks before pushing.
- Use SemVer. For this pre-1.0 package, use a minor bump for substantial user-facing features or
  compatibility changes and a patch bump for fixes. Never reuse or move a version tag that has
  been pushed.
- A release is a version-only commit named `X.Y.Z` and a signed `vX.Y.Z` tag. The tag,
  `package.json` and both versions in `server.json` must match exactly. `pnpm version` does not
  update `server.json`, so change both files, commit, then tag.
- **Pushing a `v*` tag starts a release, and a maintainer finishes it.** `.github/workflows/release.yml`
  is triggered by the tag, verifies it against `package.json` and `server.json`, repeats
  lint/typecheck/test and stages the version on npm through trusted publishing (OIDC). Nobody can
  install it until a maintainer approves it with 2FA, under Staged Packages on npmjs.com or with
  `npm stage approve`. The workflow then installs the version from npm, tests it with
  `.github/smoke.js`, creates the GitHub release and lists it in the MCP Registry.
- After pushing a tag, tell the maintainer which version waits for approval. Never approve it
  yourself, and never run `npm publish` or `mcp-publisher publish`. The workflow waits an hour; after
  that, approve and then re-run only the failed jobs, because a version can be staged only once.
- A plain branch push does not publish. A release push should use `git push --follow-tags` (or push
  `main` and the intended tag explicitly), then monitor the Release workflow to completion and
  verify the npm version, GitHub release and registry listing. Report a failed or partial release
  precisely before retrying; never paper over it with a new tag or a manual publish.
- Keep GitHub Actions pinned to full commit SHAs and preserve least-privilege workflow permissions.

## Layout

- `bin/tiny-log-mcp.js` — CLI: `mcp` (default), `serve`, `pipe`, `tail`.
- `src/store.js` — ring buffer: `add`, `read` (one page plus its cursor), `wait`, `mark`,
  `subscribe`, `erase`.
- `src/filter.js` — the one filter vocabulary, shared by HTTP, `/stream`, `tail` and MCP.
- `src/record.js` — turns any logger's JSON record into an entry; shared by `/ingest` and `pipe`.
- `src/deadline.js` — stops a regular expression that runs too long.
- `src/levels.js` — level names and numbers from other loggers, and the guess for plain text.
- `src/format.js` — entries and the header line as text for agents.
- `src/server.js` — `node:http` routes, the origin and `Host` checks, `/stream`. `src/ws.js` is the
  server side of WebSocket.
- `src/mcp.js` — tool schemas and handlers. `src/jsonrpc.js` is the stdio transport.
- `src/prompts.js` — the text agents read: `INSTRUCTIONS`, what `listen` returns and the `hint` recipes.
- `src/activity.js` — presence and the transcript of what agents received.
- `src/pipe.js`, `src/tail.js` — the CLI's writer and reader.
- `public/` — `index.*` is the log viewer and `activity.*` the page of what agents read. They share
  `page.js` (feed, following, folding) and `index.css`. `core.js` draws the strip that
  replaces the scrollbar. `client.js` is the browser drop-in. No build step.

## Rules

- No runtime dependencies. Reach for Node built-ins first; a new dependency needs a reason in the PR.
- Types live in JSDoc (`Entry`, `Filter`, `Store`, `Listener`, …). Annotate new functions; `pnpm typecheck` must stay clean.
- Filtering is read-time only. Never drop entries at ingest — several agents may read the same buffer with different filters.
- Never skip an entry silently. A page and its cursor come from one synchronous `store.read`, and
  the header reports whatever `limit`, eviction or an erase left out. The writers (`pipe`, `client.js`) report
  what they drop. Keep `seq` monotonic across `erase()`.
- Starting over and deleting are separate acts. A marker removes nothing and changes nobody's reads;
  only `erase` deletes, and it tells every reader. The viewer's **New test** hides lines in its own
  tab and nowhere else.
- Reject unknown or invalid parameters. An ignored filter looks to an agent like one that worked.
- Only `/ingest` answers other origins. Every new read route goes behind `refuseRead`, or a website
  can read dev logs.
- Prompt text (`src/prompts.js`, tool descriptions) is product surface: change it deliberately, from
  observed agent behavior, and don't overfit it to one incident.
- `hint` stays a lookup keyed by the log implementation. A verdict engine, an options menu and an
  elicitation dialog were each tried, and each lost to wrong inputs or skipped prose. Recipes for
  more ecosystems are welcome.
- Every change to the tool surface needs a matching update in `test/mcp.test.js`, the README table
  and `docs/reference.md`. `test/docs.test.js` checks that the reference names every tool, argument,
  route and CLI option.
