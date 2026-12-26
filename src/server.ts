import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ApiClient, ApiError } from './client.js';
import { ManifestError, packProject } from './manifest.js';

export const SERVER_NAME = 'aigamestation';
export const SERVER_VERSION = '0.2.0';

const INSTRUCTIONS = [
  'AI Game Station is a curated platform where players discover, play and rate AI-made browser games.',
  '',
  'Publishing workflow (use these tools in order):',
  '1. whoami — confirm the creator account behind AIGAMESTATION_TOKEN.',
  '2. game_create — create a draft and get its gameId.',
  '3. game_set_metadata — fill in name, description, tags, age rating and AI disclosure.',
  '4. game_upload_build — point at the local game folder; it must contain aigame.json and the entry HTML file. The tool validates, zips and uploads the build.',
  '5. game_submit_review — queue the game for automated + human review. Review usually takes under 24 hours.',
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
  'Rules: never ask the user for their password; the token is provided via AIGAMESTATION_TOKEN.',
  'Every game is reviewed before it goes live. Review scores (originality, fun, AI use, polish, performance, compliance) drive discovery — they cannot be bought.',
].join('\n');

export interface ServerOptions {
  client: ApiClient;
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
  const { client } = options;
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: INSTRUCTIONS },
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
        const upload = await client.uploadBuild(args.gameId, packed.zip);
        return ok({
          upload,
          manifest: packed.manifest,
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
    'game_submit_review',
    {
      title: 'Submit game for review',
      description:
        'Submit the game for automated + human review. Review checks content safety, playability, performance, AI cost and compliance, then assigns editorial scores. Poll progress with game_get_status.',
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
