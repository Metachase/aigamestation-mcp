# AGENTS.md — for AI agents working on (or with) @aigamestation/mcp

This repository is the official MCP server for **AI Game Station** (https://aigamestation.com), a curated platform where players discover, play and rate AI-made browser games. Any MCP-capable agent can publish games through these tools.

## Publishing a game through the MCP server (what tools to call)

1. `creator_register` with a display name (no email, no password) — or `creator_link` with an existing `ags_…` token. The token is saved to `~/.config/aigamestation/credentials.json`.
2. `game_inspect_build { path }` — works on a game folder or a ready-made `.zip`, uploads nothing. Read its `next` list: it reports the detected title and language, image sizes, cover candidates, external scripts the play sandbox blocks (CSP), Game Center usage and missing fields.
3. `game_publish { path, name, description, tags, ageRating, aiDisclosure, coverPath | coverUrl }` — creates the game, uploads the build and cover, applies the listing and submits for review. Use English listing text; the AI disclosure is mandatory (ask the user when unsure); a cover is optional but ask the user or offer to make one from a screenshot.
4. `game_get_status { gameId }` — poll until the review finishes; fix reported issues and upload a new build (`game_upload_build` + `game_submit_review`, or `game_publish { gameId, … }` for a live game) to update an approved game without taking it offline.

To update a live game, upload a new build and submit it again: the approved version keeps serving until the update is approved, and a rejected update leaves the game live.

## Working on the code

- TypeScript ESM, Node >= 20, pnpm. `src/server.ts` registers the tools, `src/manifest.ts` + `src/build.ts` validate and pack builds, `src/inspect.ts` is the read-only preflight, `src/archive.ts` reads/repacks zips, `src/images.ts` reads image dimensions.
- Commands: `pnpm test` (vitest), `pnpm typecheck`, `pnpm build` (writes `dist/`).
- Never log or echo the creator token. The server never executes uploaded game code and never shells out.
- Tool results are JSON in a text content block (`ok(data)`) or `Error: …` with `isError: true`; keep new tools consistent and update `test/server.test.ts`'s tool list.
- User-facing wording is English-first, short and concrete; the same goes for the agent instructions in `INSTRUCTIONS` (they are what other LLMs read first).
