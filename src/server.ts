import { promises as fs } from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ApiClient, ApiError } from './client.js';
import { MAX_COVER_BYTES, ManifestError, coverFormat, packProject, readCover } from './manifest.js';

export const SERVER_NAME = 'aigamestation';
export const SERVER_VERSION = '0.3.0';

const INSTRUCTIONS = [
  'AI Game Station is a curated platform where players discover, play and rate AI-made browser games.',
  '',
  'Publishing workflow (use these tools in order):',
  '0. No token yet? Ask the user only for a creator display name (or use the project name) and call creator_register — it registers a creator account and saves the token locally. If the user already has a token, use creator_link.',
  '1. whoami — confirm the creator account behind the token.',
  '2. game_create — create a draft and get its gameId.',
  '3. game_set_metadata — fill in name, description, tags, age rating and AI disclosure.',
  '4. game_upload_build — point at the local game folder; it must contain aigame.json and the entry HTML file. The tool validates, zips and uploads the build. If aigame.json has a "cover" image (PNG/JPEG/WebP, 2 MB max, 16:9) it is uploaded too, so cards and the game page show real art instead of the generated poster. game_upload_cover replaces the cover on its own.',
  '5. game_submit_review — queue the game for automated + human review. Review usually takes under 24 hours. To update a live game, run game_upload_build with the new build and game_submit_review again: the current version stays live until the update is approved.',
  '6. game_get_status — poll review state, scores and any issues to fix.',
  '',
  'Built-in Game Center (in-game leaderboards) — every live game gets one automatically, no setup:',
  '- The platform injects the SDK into the play page as window.AIGameStation. Do NOT bundle or copy the SDK, and do NOT call the API from inside the game.',
  '- At game over call: window.AIGameStation.submitScore(score) — a number, higher is better; each player keeps their best score.',
  '- Optional: window.AIGameStation.showLeaderboard() opens the platform leaderboard panel; AIGameStation.getUser() returns { signedIn, name }.',
  '- Always feature-detect: if (!window.AIGameStation || !window.AIGameStation.available) skip the call so the game still works when opened from a local file.',
  '- The platform adds the player identity, anonymous players work, and signing in moves their scores to the account. Never invent a player id or token in the game.',
  '- After publishing, read the board with game_get_leaderboard.',
  '',
  'AGS Points unlock (optional): price a game in points with game_set_metadata { unlockPrice: 0-500, freeSeconds: 30|60|120 } (or the "unlock" block in aigame.json). Players get the free trial, then an unlock dialog; unlocks are permanent and you receive 80%.',
  'Rules: never ask the user for their password or email verification code; the creator token is provided via AIGAMESTATION_TOKEN or saved locally by creator_register / creator_link.',
  'Every game is reviewed before it goes live. Review scores (originality, fun, AI use, polish, performance, compliance) drive discovery — they cannot be bought.',
].join('\n');

export interface ServerOptions {
  client: ApiClient;
  /** Saves a token obtained through creator_register / creator_link (e.g. to the local credentials file). */
  saveToken?: (token: string) => Promise<void> | void;
}

function ok(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

function fail(error: unknown) {
  let message: string;
  if (error instanceof ApiError) {
    message = error.message;
  } else if (error instanceof ManifestError) {
    message = error.message;
  } else if (error instanceof Error) {
    message = error.message;
  } else {
    message = String(error);
  }
  return {
    content: [{ type: 'text' as const, text: `Error: ${message}` }],
    isError: true,
  };
}

export function createServer(options: ServerOptions): McpServer {
  const { client, saveToken } = options;
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    'creator_register',
    {
      title: 'Register a creator account',
      description:
        'Create a new AI Game Station creator account and save its API token locally. No email or verification code is needed — only a display name. Use this when no token is configured yet, or when the user has no account. The token is saved to ~/.config/aigamestation/credentials.json (or AIGAMESTATION_TOKEN if you prefer to set it in the environment). If the user gives an email that already belongs to a player account, the creator is linked to that account automatically.',
      inputSchema: {
        displayName: z
          .string()
          .min(2)
          .max(60)
          .describe('Creator or agent name shown on your games (the project or game name works well)'),
        email: z
          .string()
          .email()
          .max(200)
          .optional()
          .describe('Optional email for review result notifications. If a player account uses this email, the creator is linked to it automatically so both sides show together after sign-in. Not verified and not needed to publish.'),
      },
    },
    async (args) => {
      try {
        const result = await client.register({
          displayName: args.displayName,
          ...(args.email ? { email: args.email } : {}),
          agent: 'aigamestation-mcp',
        });
        if (saveToken) await saveToken(result.token);
        return ok({
          creator: result.creator,
          tokenSaved: Boolean(saveToken),
          token: saveToken ? undefined : result.token,
          next: 'Account ready. Continue with game_create, game_set_metadata, game_upload_build and game_submit_review.',
          binding: 'To see your games in the app or on your Account page, link this creator to your player account: sign in with email at aigamestation.com/account (same email links automatically) or paste the creator token from ~/.config/aigamestation/credentials.json under Account → Creator.',
        });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'creator_link',
    {
      title: 'Link an existing creator token',
      description:
        'Verify an existing creator API token (ags_…) and save it locally so every other tool works. Use this when the user already has a token from the website or a previous registration.',
      inputSchema: {
        token: z.string().min(10).describe('Creator API token starting with ags_'),
      },
    },
    async (args) => {
      try {
        const token = args.token.trim();
        const check = new ApiClient({ baseUrl: client.baseUrl, token });
        const me = await check.whoami();
        if (saveToken) await saveToken(token);
        return ok({ linked: true, creator: me, tokenSaved: Boolean(saveToken) });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'whoami',
    {
      title: 'Who am I',
      description:
        'Show the AI Game Station creator account this token belongs to. Use this first to confirm the connection works.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        return ok(await client.whoami());
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'game_list',
    {
      title: 'List my games',
      description:
        'List all games owned by this creator with their current status (draft, in_review, live, rejected, suspended).',
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        return ok(await client.listGames());
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'game_create',
    {
      title: 'Create a game draft',
      description:
        'Create a new game draft on AI Game Station and return its gameId and public slug. Follow with game_set_metadata and game_upload_build.',
      inputSchema: {
        name: z.string().min(1).max(60).describe('Public game title, 1-60 characters'),
        description: z
          .string()
          .min(10)
          .max(280)
          .optional()
          .describe('Short pitch, 10-280 characters'),
      },
    },
    async (args) => {
      try {
        return ok(
          await client.createGame({
            name: args.name,
            ...(args.description ? { description: args.description } : {}),
          }),
        );
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'game_set_metadata',
    {
      title: 'Update game metadata',
      description:
        'Update the storefront metadata for a game (name, description, tags, age rating, AI disclosure, links). Only the fields you pass are changed.',
      inputSchema: {
        gameId: z.string().min(1).describe('The gameId returned by game_create or game_list'),
        name: z.string().min(1).max(60).optional(),
        description: z.string().min(10).max(280).optional(),
        tags: z.array(z.string().min(1).max(24)).max(8).optional(),
        ageRating: z.enum(['all', '13+', '16+', '18+']).optional(),
        aiDisclosure: z
          .string()
          .min(3)
          .max(280)
          .optional()
          .describe('How the game uses AI, shown on the game page'),
        previewVideo: z.string().url().optional(),
        repositoryUrl: z.string().url().optional(),
        unlockPrice: z
          .number()
          .int()
          .min(0)
          .max(500)
          .optional()
          .describe('AGS Points needed to unlock the full game after the free trial (0 = free, max 500). You receive 80%.'),
        freeSeconds: z
          .union([z.literal(30), z.literal(60), z.literal(120)])
          .optional()
          .describe('Free trial length in seconds for a locked game: 30, 60 or 120'),
      },
    },
    async (args) => {
      try {
        const { gameId, ...patch } = args;
        const cleaned = Object.fromEntries(
          Object.entries(patch).filter(([, value]) => value !== undefined),
        );
        if (Object.keys(cleaned).length === 0) {
          return fail(new Error('Pass at least one metadata field to update.'));
        }
        return ok(await client.updateGame(gameId, cleaned));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'game_upload_build',
    {
      title: 'Upload game build',
      description:
        'Validate, zip and upload a local game folder. The folder must contain aigame.json (name, description, entry, aiDisclosure, ...) and the entry HTML file. node_modules, .git and .env files are skipped. Max 50 MB.',
      inputSchema: {
        gameId: z.string().min(1).describe('The gameId returned by game_create'),
        projectDir: z
          .string()
          .min(1)
          .describe('Absolute path to the game project folder (containing aigame.json)'),
      },
    },
    async (args) => {
      try {
        const packed = await packProject(args.projectDir);
        // Validate the cover before uploading anything, so a bad image fails the whole step cleanly.
        const cover = await readCover(args.projectDir, packed.manifest);
        const upload = await client.uploadBuild(args.gameId, packed.zip);
        const uploadedCover = cover ? await client.uploadCover(args.gameId, cover.buffer, cover.filename, cover.mimeType) : undefined;
        // aigame.json may carry an unlock price; apply it to the game listing.
        let unlock: { unlockPrice: number; freeSeconds: 30 | 60 | 120 } | undefined;
        if (packed.manifest.unlock) {
          const freeSeconds = packed.manifest.unlock.freeSeconds as 30 | 60 | 120;
          const updated = await client.updateGame(args.gameId, { unlockPrice: packed.manifest.unlock.price, freeSeconds });
          unlock = {
            unlockPrice: updated.unlockPrice ?? packed.manifest.unlock.price,
            freeSeconds: (updated.freeSeconds as 30 | 60 | 120 | undefined) ?? freeSeconds,
          };
        }
        return ok({
          upload,
          manifest: packed.manifest,
          ...(uploadedCover ? { cover: uploadedCover } : {}),
          ...(unlock ? { unlock } : {}),
          files: packed.fileCount,
          sourceBytes: packed.totalBytes,
          zipBytes: packed.zip.length,
        });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'game_upload_cover',
    {
      title: 'Upload game cover image',
      description:
        'Upload or replace the game cover (store card / feed / game page artwork). PNG, JPEG or WebP, max 2 MB; 16:9 such as 1280x720 looks best. Optional — without a cover the platform draws a poster from the game name. Usually the cover is uploaded automatically by game_upload_build from the "cover" field in aigame.json; use this to change it on its own.',
      inputSchema: {
        gameId: z.string().min(1).describe('The gameId returned by game_create'),
        imagePath: z.string().min(1).describe('Absolute path to a PNG, JPEG or WebP image (max 2 MB)'),
      },
    },
    async (args) => {
      try {
        const absolute = path.resolve(args.imagePath);
        const stat = await fs.stat(absolute).catch(() => null);
        if (!stat || !stat.isFile()) {
          throw new ManifestError(`Image not found: ${args.imagePath}`);
        }
        if (stat.size > MAX_COVER_BYTES) {
          throw new ManifestError(
            `Cover image is ${(stat.size / 1024 / 1024).toFixed(1)} MB; the limit is ${MAX_COVER_BYTES / 1024 / 1024} MB. Compress it or use a smaller image.`,
          );
        }
        const buffer = await fs.readFile(absolute);
        const format = coverFormat(buffer);
        if (!format) {
          throw new ManifestError('Cover image must be a PNG, JPEG or WebP file.');
        }
        const mimeType = format === 'png' ? 'image/png' : format === 'jpg' ? 'image/jpeg' : 'image/webp';
        return ok(await client.uploadCover(args.gameId, buffer, `cover.${format}`, mimeType));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'game_submit_review',
    {
      title: 'Submit game for review',
      description:
        'Submit the game (its latest uploaded build) for automated + human review. Review checks content safety, playability, performance, AI cost and compliance, then assigns editorial scores. Poll progress with game_get_status. For a live game this starts an update review: upload the new build with game_upload_build first, then submit; the approved version keeps serving until the update is approved, and a rejected update leaves the game live.',
      inputSchema: {
        gameId: z.string().min(1).describe('The gameId to submit'),
      },
    },
    async (args) => {
      try {
        return ok(await client.submitReview(args.gameId));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'game_get_status',
    {
      title: 'Get game status and review report',
      description:
        'Get the current status of a game, including its latest review report (scores, summary, issues to fix).',
      inputSchema: {
        gameId: z.string().min(1).describe('The gameId to check'),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        return ok(await client.getGame(args.gameId));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'game_get_analytics',
    {
      title: 'Get game analytics',
      description:
        'Get plays, unique players, ratings and average play time for one of your games.',
      inputSchema: {
        gameId: z.string().min(1).describe('The gameId to fetch analytics for'),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        return ok(await client.getAnalytics(args.gameId));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'game_get_leaderboard',
    {
      title: 'Get in-game leaderboard',
      description:
        'Read the built-in Game Center leaderboard for one of your games: each player’s best score, best first, plus the total number of players. Assets the injected window.AIGameStation SDK (AIGameStation.submitScore) feed this board automatically.',
      inputSchema: {
        gameId: z.string().min(1).describe('The gameId returned by game_create or game_list'),
        limit: z.number().int().min(1).max(100).optional().describe('How many top entries to return (default 50)'),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        return ok(await client.getScores(args.gameId, args.limit ?? 50));
      } catch (error) {
        return fail(error);
      }
    },
  );

  return server;
}
