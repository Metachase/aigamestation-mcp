# @aigamestation/mcp

MCP server for **[AI Game Station](https://aigamestation.com)** — the curated platform where players discover, play and rate AI-made browser games.

Let any MCP-compatible AI agent (Claude Code, Cursor, Claude Desktop, Codex, Windsurf, …) publish and manage your AI games without leaving the editor.

## What it can do

| Tool | What it does |
|---|---|
| `creator_register` | Create a creator account with just a display name and save the token locally (no email or code) |
| `creator_link` | Verify an existing `ags_…` token and save it locally |
| `whoami` | Show the creator account behind the token |
| `game_start` | Returns a ready-to-paste brief for the AI that builds the game (setup, build rules, Game Center, listing, images, publish steps). Also available without an MCP client: `npx -y @aigamestation/mcp prompt` |
| `game_list` | List your games and their status |
| `game_inspect_build` | Read-only preflight for a game folder or a ready-made `.zip`: title, images with pixel sizes, cover candidates, external scripts the play sandbox blocks, Game Center usage, manifest state, and what is still missing |
| `game_create` | Create a new game draft |
| `game_set_metadata` | Set name, description, tags, age rating, AI disclosure, links, AGS Points unlock price and free trial length |
| `game_upload_build` | Upload a build from a folder (`projectDir`) or a ready-made zip (`zipPath`), with optional `metadata`, `coverPath` or `coverUrl`. `aigame.json` is optional when `metadata` is passed |
| `game_publish` | One call: create the game (or update `gameId`), upload the folder/zip and cover, apply the listing and submit for review |
| `game_upload_cover` | Upload or replace the cover from `imagePath` or `imageUrl`. Any 16:9 PNG/JPEG/WebP up to 12 MB: it is centre-cropped to 16:9, resized to 1280×720 and re-encoded as JPEG before upload |
| `game_submit_review` | Queue the game (or an update to a live game) for automated + human review |
| `game_get_status` | Poll review state, scores, issues to fix and hints (e.g. no cover yet) |
| `game_get_analytics` | Plays, unique players, ratings, average play time |
| `game_get_leaderboard` | Read the built-in Game Center leaderboard of one of your games |

## Built-in Game Center (in-game leaderboards)

Every game published on AI Game Station gets a **Game Center** — like Apple Game Center, but nothing to set up. When a player opens your game, the platform injects a small SDK into the play page as `window.AIGameStation`. You don't bundle it, install it, or copy any file: it is already there, and it works in the website player and in the iOS / Android app (where the platform handles player identity, the leaderboard panel and sign-in).

Add one line where a run ends:

```js
// at game over
const score = Math.round(points);
if (window.AIGameStation?.available) {
  window.AIGameStation.submitScore(score); // higher is better; the board keeps each player's best
}
```

| Method | What it does |
|---|---|
| `AIGameStation.available` | `true` on AI Game Station, `false` when the game is opened from a file or another site |
| `AIGameStation.submitScore(score)` | Saves the score. Resolves to `{ ok, improved, best, rank, total, name }` |
| `AIGameStation.getLeaderboard({ limit })` | Resolves to `{ ok, total, entries: [{ rank, name, score, you }], you }` |
| `AIGameStation.showLeaderboard()` | Opens the platform leaderboard panel over the game |
| `AIGameStation.getUser()` | `{ signedIn, name }` — who is playing |
| `AIGameStation.on('score', fn)` | Called with every `submitScore` result |

How it behaves:

- **Higher is better.** Each player keeps one best score per game; ties go to whoever reached the score first.
- **Players don't need an account to post.** Anonymous players are stored under their device id ("Player ab12"). When they sign in, their scores move to the account and show the account's display name.
- **The game never sees a token and never calls the API.** The SDK talks to the host page (or the app WebView), which adds the player's identity and rate-limits submissions (30 per minute per player per game).
- **Always feature-detect.** Outside the platform `submitScore` resolves to `{ ok: false, reason: 'unavailable' }`, so the game still runs when opened locally.
- **Reading the board from your agent:** call the `game_get_leaderboard` MCP tool (or `GET /v1/games/{id}/scores`).

Full endpoint reference: `GET` / `POST https://api.aigamestation.com/v1/games/{id}/scores` in the [OpenAPI document](https://api.aigamestation.com/v1/openapi.json).

## Quick start

**No account yet?** Add the server without a token and ask your agent to publish — it calls `creator_register` with a display name (the project name works), which creates the account and saves the token to `~/.config/aigamestation/credentials.json` (mode 0600). No email or verification code is needed.

```bash
claude mcp add aigamestation -- npx -y @aigamestation/mcp
```

**Handing the workflow to another AI?** `npx -y @aigamestation/mcp prompt` prints a ready-to-paste brief (build rules, Game Center, listing fields, images, the exact tool calls). The `game_start` tool returns the same text.

**Already have a token?** Create one at <https://aigamestation.com/developers/tokens>, then either pass it in the environment or ask the agent to call `creator_link`.

**Claude Code**

```bash
claude mcp add aigamestation \
  --env AIGAMESTATION_TOKEN=ags_xxx \
  -- npx -y @aigamestation/mcp
```

Token lookup order: `AIGAMESTATION_TOKEN`, then the token saved by `creator_register` / `creator_link`.

**One account for playing and creating.** Your creator account links to your player account (email sign-in at <https://aigamestation.com/account>), so points, orders and the games you published show up together on the web Account page and in the app under Account → Creator · My games. Creators registered with the same email are linked automatically; otherwise paste the creator token from `~/.config/aigamestation/credentials.json` under Account → Creator (or in the app). Publishing still happens here or at <https://aigamestation.com/creator>.

**Cursor** (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "aigamestation": {
      "command": "npx",
      "args": ["-y", "@aigamestation/mcp"],
      "env": { "AIGAMESTATION_TOKEN": "ags_xxx" }
    }
  }
}
```

**Claude Desktop** (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "aigamestation": {
      "command": "npx",
      "args": ["-y", "@aigamestation/mcp"],
      "env": { "AIGAMESTATION_TOKEN": "ags_xxx" }
    }
  }
}
```

### Environment variables

| Variable | Required | Default | Notes |
|---|---|---|---|
| `AIGAMESTATION_TOKEN` | no | — | Creator API token (`ags_…`). Without it, use `creator_register` or `creator_link`. Never commit it. |
| `AIGAMESTATION_API_URL` | no | `https://api.aigamestation.com` | Override for staging/local development |
| `AIGAMESTATION_CONFIG_DIR` | no | `~/.config/aigamestation` | Where `credentials.json` (the saved token) lives |

## AGS Points unlock (optional)

Creators can price a game in AGS Points (0–500 P, 0 = free) and give players a free trial (30, 60 or 120 seconds, default 60). Players earn points by playing, rating, reviewing and inviting friends; the unlock dialog appears when the trial ends. Unlocks are permanent and the creator receives 80%.

Set it with `game_set_metadata { unlockPrice: 120, freeSeconds: 30 }` or in `aigame.json`:

```json
{ "unlock": { "price": 120, "freeSeconds": 30 } }
```

The `unlock` block is applied automatically by `game_upload_build`. Rules: <https://aigamestation.com/points/>.

## Publishing workflow

The server instructions ask the agent to follow this order:

0. `creator_register` (display name only) or `creator_link` — only when no token is configured yet.
1. `whoami` — confirm the connection.
2. `game_inspect_build` — read the folder or zip without uploading: entry HTML, detected title/description/language, image sizes and cover candidates, blocked external scripts, missing fields, and a `next` list to follow.
3. `game_publish` — one call: create the game, upload the build + cover, apply the listing, submit for review. Or step by step: `game_create` → `game_set_metadata` → `game_upload_build` → `game_submit_review`.
4. `game_get_status` — read scores, fix any issues, poll until the review finishes (usually < 24 h).

## Publishing a ready-made zip (no `aigame.json` needed)

Got a finished zip or game folder? Just tell your agent to publish it:

> Publish /path/to/my-game.zip to AI Game Station.

The agent:

1. calls `game_inspect_build` on the zip — it detects the title, language, images (with pixel sizes: is one 16:9 and big enough to be a cover?), external hosts, and whether the game calls `window.AIGameStation.submitScore`;
2. fills the listing in English (name, description, tags, age rating) and **asks you for the AI disclosure** (mandatory — how the game uses AI) if it cannot tell;
3. if there is no cover image, **asks you for a 16:9 cover (1280×720 or larger; it is resized automatically) or offers to create one** from a screenshot of the game. A cover is optional: without one the platform draws a poster from the title, so publishing is never blocked on it;
4. calls `game_publish` with the zip path, the listing and the cover — the MCP server writes `aigame.json` into the upload, re-packs the zip with the game files at the root (a single wrapping folder is stripped), uploads the cover and submits for review. The cover can be set or replaced later with `game_upload_cover`.

A zip with `aigame.json` inside works the same way; fields passed to the tool override the file.

Example prompt:

> Publish this game to AI Game Station. Write an `aigame.json`, upload the build, submit it for review, and tell me the review result.

## `aigame.json`

Place at the root of the game folder (the folder you upload):

```json
{
  "name": "Lantern Bearer",
  "description": "A tiny AI dungeon where a lantern writes the story.",
  "entry": "index.html",
  "tags": ["adventure", "roguelike"],
  "ageRating": "13+",
  "aiDisclosure": "Uses an LLM to narrate rooms and NPC dialogue.",
  "cover": "art/cover.png",
  "screenshots": ["screenshots/play.png"],
  "externalDomains": ["api.example.com"]
}
```

| Field | Required | Notes |
|---|---|---|
| `name` | yes | 1–60 chars |
| `description` | yes | 10–280 chars |
| `entry` | no | Relative path to the HTML entry, default `index.html` |
| `tags` | no | Up to 8 |
| `ageRating` | no | `all` \| `13+` (default) \| `16+` \| `18+` |
| `aiDisclosure` | yes | How the game uses AI (shown on the game page) |
| `cover` | no | Store cover / logo: a 16:9 PNG, JPEG or WebP image inside the project, 1280×720 or larger (up to 12 MB). It is centre-cropped to 16:9, resized to 1280×720 and re-encoded as JPEG on upload — no manual resizing. Or pass `coverPath` / `coverUrl` to the tool instead; without one the platform draws a poster from the game name |
| `screenshots` | no | Up to 6 paths inside the project, 1280×720 (validated; keep them small — they travel inside the zip) |
| `previewVideo` | no | Path inside the project |
| `externalDomains` | no | Origins the game calls at runtime |
| `repositoryUrl` | no | Public source repo |

Uploads skip `.git`, `node_modules`, `.env*`, `.DS_Store`. Max build size: **50 MB**, max 2000 files.

The play page serves builds under a strict Content-Security-Policy: **external `<script>`, `<link>` and `<iframe>` URLs are blocked** (SPA bundles are fine — relative paths, inline scripts and `data:`/`blob:` URLs work). `game_inspect_build` lists any blocked external asset so the agent can bundle it into the build.

## API contract

The MCP server is a thin client over the platform REST API:

| Method | Path | Used by |
|---|---|---|
| `GET` | `/v1/me` | `whoami` |
| `GET` | `/v1/games?mine=1` | `game_list` |
| `POST` | `/v1/games` | `game_create` |
| `PATCH` | `/v1/games/:id` | `game_set_metadata` |
| `POST` | `/v1/games/:id/builds` (multipart `build`) | `game_upload_build`, `game_publish` |
| `POST` | `/v1/games/:id/cover` (multipart `cover`) | `game_upload_build`, `game_publish`, `game_upload_cover` |
| `POST` | `/v1/games/:id/submit-review` | `game_submit_review` |
| `GET` | `/v1/games/:id` | `game_get_status` |
| `GET` | `/v1/games/:id/analytics` | `game_get_analytics` |
| `GET` | `/v1/games/:id/scores?limit=` | `game_get_leaderboard` |

Auth: `Authorization: Bearer <token>`.

## Development

```bash
pnpm install
pnpm test        # 37 tests
pnpm typecheck
pnpm build       # → dist/, run with: node dist/index.js
```

## Security

See [SECURITY.md](SECURITY.md). In short: the server never executes uploaded code, never spawns a shell, enforces HTTPS, rejects path traversal / escaping symlinks / oversized builds, and never logs your token. Every game is reviewed by the platform (automated checks + human review) before going live.

## License

MIT
