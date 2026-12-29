
/**
 * The brief a developer pastes into their own AI assistant (Claude Code,
 * Cursor, …) so that assistant knows how to build and publish a game on AI
 * Game Station. Printed by `aigamestation-mcp prompt` and returned by the
 * game_start tool.
 */
export const START_PROMPT = `Help me build a browser game and publish it on AI Game Station (aigamestation.com) — a curated platform where people discover, play and rate AI-made games. Publishing is done through the AI Game Station MCP server; the tools below are named exactly as they appear there.

MCP setup (skip if the aigamestation tools are already available to you):
  Claude Code:  claude mcp add aigamestation -- npx -y @aigamestation/mcp
  Cursor / other clients:  {"mcpServers":{"aigamestation":{"command":"npx","args":["-y","@aigamestation/mcp"]}}}
  No account yet? Ask me for a display name and call creator_register (email optional); otherwise call whoami.

What to build
- One self-contained folder with index.html at the root and relative asset paths.
- The play sandbox blocks external <script>, <link> and <iframe> URLs (CDNs): bundle libraries, fonts and styles into the folder. Inline scripts and data:/blob: URLs work.
- Runs in a browser at any size; mouse/touch and keyboard both work. Keep the zip under 50 MB and 2000 files.
- Game Center leaderboard (automatic, nothing to install): at game over call window.AIGameStation.submitScore(score) after feature-detecting it, so the game still works when opened locally.
- Listing in English: name, a one-sentence description, 3–6 tags, age rating (all / 13+ / 16+ / 18+), and an honest AI disclosure (how the game uses AI).

Images (no manual resizing needed — the MCP compresses them)
- Cover: any 16:9 PNG/JPEG/WebP at 1280x720 or larger. The easiest is a screenshot of the running game; the MCP crops it to 16:9, resizes it to 1280x720 and re-encodes it as JPEG before upload. Without a cover the platform draws a poster from the title.
- Screenshots: 3–6 at 1280x720 inside the build (e.g. screenshots/01.png). Keep them small — they travel inside the zip.

Publish
1. game_inspect_build { path } — reports the entry, detected title, blocked external assets, image sizes and what is missing. Fix everything it lists.
2. game_publish { path, name, description, tags, ageRating, aiDisclosure, coverPath } — creates the game, uploads the build and the cover, applies the listing and submits it for review.
3. game_get_status — review usually finishes within 24 hours. Fix the issues it reports and publish again.
Updates: upload the new build with game_upload_build, then call game_submit_review. Players stay on the current live version until the update is approved.

Docs: https://aigamestation.com/docs/mcp/`;

/** Markdown fence-free block suitable for copying as-is. */
export function startPrompt(): string {
  return START_PROMPT;
}
