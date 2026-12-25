# @aigamestation/mcp

MCP server for **[AI Game Station](https://aigamestation.com)** — the curated platform where players discover, play and rate AI-made browser games.

Let any MCP-compatible AI agent (Claude Code, Cursor, Claude Desktop, Codex, Windsurf, …) publish and manage your AI games without leaving the editor.

## What it can do

| Tool | What it does |
|---|---|
| `whoami` | Show the creator account behind the token |
| `game_list` | List your games and their status |
| `game_create` | Create a new game draft |
| `game_set_metadata` | Set name, description, tags, age rating, AI disclosure, links |
| `game_upload_build` | Validate `aigame.json`, zip the folder and upload the build |
| `game_submit_review` | Queue the game for automated + human review |
| `game_get_status` | Poll review state, scores and issues to fix |
| `game_get_analytics` | Plays, unique players, ratings, average play time |

## Quick start

1. Create a creator API token at <https://aigamestation.com/developers/tokens>.
2. Add the server to your MCP client.

**Claude Code**

```bash
claude mcp add aigamestation \
  --env AIGAMESTATION_TOKEN=ags_xxx \
  -- npx -y @aigamestation/mcp
```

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
| `AIGAMESTATION_TOKEN` | yes | — | Creator API token (`ags_…`). Never commit it. |
| `AIGAMESTATION_API_URL` | no | `https://api.aigamestation.com` | Override for staging/local development |

## Publishing workflow

The server instructions ask the agent to follow this order:

1. `whoami` — confirm the connection.
2. `game_create` — get a `gameId`.
3. `game_set_metadata` — fill in storefront details.
4. `game_upload_build` — point at the local folder containing `aigame.json`.
5. `game_submit_review` — queue automated + human review (usually < 24 h).
6. `game_get_status` — read scores and fix any issues.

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
  "screenshots": ["screenshots/cover.png"],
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
| `screenshots` | no | Up to 6 paths inside the project |
| `previewVideo` | no | Path inside the project |
| `externalDomains` | no | Origins the game calls at runtime |
| `repositoryUrl` | no | Public source repo |

Uploads skip `.git`, `node_modules`, `.env*`, `.DS_Store`. Max build size: **50 MB**.

## API contract

The MCP server is a thin client over the platform REST API:

| Method | Path | Used by |
|---|---|---|
| `GET` | `/v1/me` | `whoami` |
| `GET` | `/v1/games?mine=1` | `game_list` |
| `POST` | `/v1/games` | `game_create` |
| `PATCH` | `/v1/games/:id` | `game_set_metadata` |
| `POST` | `/v1/games/:id/builds` (multipart `build`) | `game_upload_build` |
| `POST` | `/v1/games/:id/submit-review` | `game_submit_review` |
| `GET` | `/v1/games/:id` | `game_get_status` |
| `GET` | `/v1/games/:id/analytics` | `game_get_analytics` |

Auth: `Authorization: Bearer <token>`.

## Development

```bash
pnpm install
pnpm test        # 15 tests
pnpm typecheck
pnpm build       # → dist/, run with: node dist/index.js
```

## Security

See [SECURITY.md](SECURITY.md). In short: the server never executes uploaded code, never spawns a shell, enforces HTTPS, rejects path traversal / escaping symlinks / oversized builds, and never logs your token. Every game is reviewed by the platform (automated checks + human review) before going live.

## License

MIT
