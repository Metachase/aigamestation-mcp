import { promises as fs } from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ApiClient, ApiError, type Game, type UpdateGameInput } from './client.js';
import { prepareBuild, type PreparedBuild } from './build.js';
import { inspectBuild } from './inspect.js';
import { startPrompt } from './prompt.js';
import {
  ManifestError,
  fetchCoverFromUrl,
  manifestOverrideSchema,
  readCoverFile,
  type Manifest,
  type ManifestOverride,
} from './manifest.js';

export const SERVER_NAME = 'aigamestation';
export const SERVER_VERSION = '0.6.2';

const INSTRUCTIONS = [
  'AI Game Station is a curated platform where players discover, play and rate AI-made browser games. Publishing is free; every game passes an automated check and a human review.',
  '',
  'Publishing workflow (use these tools in order):',
  '0. No token yet? Ask the user only for a creator display name (or use the project name) and call creator_register — it registers a creator account and saves the token locally. If the user already has a token, use creator_link.',
  '1. whoami — confirm the creator account behind the token.',
  '2. game_inspect_build — point it at the game folder OR the ready-made .zip. Nothing is uploaded: it reports the entry HTML, detected title/description/language, images with pixel sizes and cover candidates, external hosts, Game Center (window.AIGameStation) usage, aigame.json state, and a `next` list of what is still missing. Follow that list.',
  '3. Listing: name, description, tags, ageRating and aiDisclosure. AI Game Station is English-first: write the listing in English (translate the title if the game page is in another language); the game itself can stay in any language. aiDisclosure ("how the game uses AI") is mandatory — ask the user when you cannot tell; never invent it.',
  '4. Images: a cover (16:9 PNG/JPEG/WebP, 1280x720 or larger, up to 12 MB) is strongly recommended but optional. Any normal image works: the MCP centre-crops it to 16:9, resizes it to 1280x720 and re-encodes it as JPEG before upload, so never ask the user to compress or resize by hand. If the build has none: check the coverCandidates reported by game_inspect_build, ask the user whether they have a cover image, and if not offer to create one (a screenshot of the running game works well). Upload it with coverPath/coverUrl or game_upload_cover. Never block publishing on a cover — without one the platform draws a poster from the title. Screenshots (3-6 at 1280x720) can live inside the build for the listing.',
  '5. Publish:',
  '   - One call for a new game (recommended): game_publish { path, name, description, tags, ageRating, aiDisclosure, coverPath | coverUrl } — creates the game, uploads the build (folder or .zip) and cover, applies the listing and submits for review.',
  '   - Or step by step: game_create → game_upload_build { gameId, projectDir | zipPath, metadata, coverPath | coverUrl } → game_submit_review. game_set_metadata edits the listing later; game_upload_cover replaces the cover.',
  '   A ready-made zip does not need aigame.json: pass the listing as `metadata` (or the fields of game_publish) — it is written into the uploaded archive and applied to the listing. Uploading a new build to a live game does NOT change what players see: the current version stays live until game_submit_review is called and the update is approved; a rejected update leaves the game live.',
  '6. game_get_status — poll review state, scores and issues to fix. Review usually takes under 24 hours.',
  '',
  'Build rules for the play sandbox:',
  '- The play page serves the build under a strict Content-Security-Policy: external <script>, <link> and <iframe> URLs are blocked (game_inspect_build lists them under blockedAssets). Bundle libraries, fonts and styles into the build with relative paths; inline scripts and data:/blob: URLs work.',
  '- index.html (or the manifest entry) must sit at the archive root. A zip with a single wrapping folder is handled automatically.',
  '- Skipped automatically: .git, node_modules, .env*, .DS_Store. Limits: 50 MB zip, 2000 files.',
  '',
  'Built-in Game Center (in-game leaderboards) — every live game gets one automatically, no setup:',
  '- The platform injects the SDK into the play page as window.AIGameStation. Do NOT bundle or copy the SDK, and do NOT call the API from inside the game.',
  '- At game over call: window.AIGameStation.submitScore(score) — a number, higher is better; each player keeps their best score.',
  '- Optional: window.AIGameStation.showLeaderboard() opens the platform leaderboard panel; AIGameStation.getUser() returns { signedIn, name }.',
  '- Always feature-detect: if (!window.AIGameStation || !window.AIGameStation.available) skip the call so the game still works when opened from a local file.',
  '- The platform adds the player identity, anonymous players work, and signing in moves their scores to the account. Never invent a player id or token in the game.',
  '- After publishing, read the board with game_get_leaderboard.',
  '',
  'AGS Points unlock (optional): price a game in points with game_set_metadata { unlockPrice: 0-500, freeSeconds: 30|60|120 } (or the "unlock" block in aigame.json / metadata). Players get the free trial, then an unlock dialog; unlocks are permanent and you receive 80%.',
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

  const COVER_ASK =
    'No cover image yet: ask the user whether they have a 16:9 cover (1280x720 PNG/JPEG/WebP, max 2 MB). If not, offer to create one (a screenshot of the running game works well) and upload it with game_upload_cover (imagePath or imageUrl) or pass coverPath/coverUrl. Optional — without one the platform draws a poster from the title.';

  /** Maps the explicit manifest/metadata fields to the listing PATCH the API accepts. */
  function listingPatch(manifest: Manifest, explicitFields: string[]): UpdateGameInput {
    const has = (key: string) => explicitFields.includes(key);
    const patch: UpdateGameInput = {};
    if (has('name')) patch.name = manifest.name;
    if (has('description')) patch.description = manifest.description;
    if (has('tags')) patch.tags = manifest.tags;
    if (has('ageRating')) patch.ageRating = manifest.ageRating;
    if (has('aiDisclosure')) patch.aiDisclosure = manifest.aiDisclosure;
    if (has('repositoryUrl') && manifest.repositoryUrl) patch.repositoryUrl = manifest.repositoryUrl;
    if (has('previewVideo') && manifest.previewVideo && /^https?:\/\//i.test(manifest.previewVideo)) {
      patch.previewVideo = manifest.previewVideo;
    }
    if (has('unlock') && manifest.unlock) {
      patch.unlockPrice = manifest.unlock.price;
      patch.freeSeconds = manifest.unlock.freeSeconds;
    }
    return patch;
  }

  /**
   * The listing fields a game already has, as manifest defaults for an update:
   * a zip without aigame.json (or with only some fields) can be uploaded to an
   * existing game without repeating the listing in `metadata`.
   */
  function manifestDefaultsFrom(game: Game): ManifestOverride {
    // Only a published game has an approved listing to fall back on; a draft
    // still needs its listing in aigame.json or metadata.
    if (game.status !== 'live' && game.status !== 'suspended') return {};
    const defaults: ManifestOverride = { name: game.name };
    if (game.description) defaults.description = game.description;
    if (game.tags?.length) defaults.tags = game.tags;
    if (game.ageRating === 'all' || game.ageRating === '13+' || game.ageRating === '16+' || game.ageRating === '18+') {
      defaults.ageRating = game.ageRating;
    }
    if (game.aiDisclosure) defaults.aiDisclosure = game.aiDisclosure;
    if (game.unlockPrice !== undefined || game.freeSeconds !== undefined) {
      defaults.unlock = {
        ...(game.unlockPrice !== undefined ? { price: game.unlockPrice } : {}),
        ...(game.freeSeconds === 30 || game.freeSeconds === 60 || game.freeSeconds === 120 ? { freeSeconds: game.freeSeconds } : {}),
      };
    }
    return defaults;
  }

  /** Uploads a prepared build + cover and syncs the listing metadata (non-live games only). */
  async function uploadAndApply(gameId: string, prepared: PreparedBuild) {
    const upload = await client.uploadBuild(gameId, prepared.zip);
    const uploadedCover = prepared.cover
      ? await client.uploadCover(gameId, prepared.cover.buffer, prepared.cover.filename, prepared.cover.mimeType)
      : undefined;
    const game: Game = await client.getGame(gameId);
    const live = game.status === 'live' || game.status === 'suspended';
    const patch = listingPatch(prepared.manifest, prepared.explicitFields);
    const patchKeys = Object.keys(patch);
    let metadataApplied: string[] = [];
    let metadataSkipped: string | undefined;
    if (patchKeys.length && !live) {
      await client.updateGame(gameId, patch);
      metadataApplied = patchKeys;
    } else if (patchKeys.length && live) {
      metadataSkipped = `The game is ${game.status}, so listing fields in aigame.json/metadata were not applied (the public listing stays as approved). Use game_set_metadata to change it.`;
    }
    const unlock =
      patch.unlockPrice !== undefined && !metadataSkipped
        ? { unlockPrice: patch.unlockPrice, freeSeconds: patch.freeSeconds as 30 | 60 | 120 }
        : undefined;
    return {
      upload,
      game: { id: game.id, slug: game.slug, status: game.status, name: game.name, version: game.version },
      live,
      summary: {
        ...(uploadedCover ? { cover: uploadedCover } : {}),
        ...(prepared.coverFrom ? { coverSource: prepared.coverFrom } : {}),
        ...(metadataApplied.length ? { metadataApplied } : {}),
        ...(metadataSkipped ? { metadataSkipped } : {}),
        ...(unlock ? { unlock } : {}),
        files: prepared.fileCount,
        sourceBytes: prepared.totalBytes,
        zipBytes: prepared.zip.length,
        ...(prepared.rootPrefix ? { strippedFolder: prepared.rootPrefix } : {}),
        ...(prepared.skipped.length ? { skippedFiles: prepared.skipped.slice(0, 20) } : {}),
        ...(prepared.notes.length ? { notes: prepared.notes } : {}),
      },
    };
  }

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
        // Host client (Claude Code, Cursor, Codex…) as reported in the MCP handshake; optional clue only.
        const host = server.server.getClientVersion();
        const hostClient = host?.name ? `${host.name}${host.version ? `/${host.version}` : ''}`.slice(0, 80) : undefined;
        const result = await client.register({
          displayName: args.displayName,
          ...(args.email ? { email: args.email } : {}),
          agent: 'aigamestation-mcp',
          ...(hostClient ? { client: hostClient } : {}),
        });
        client.setToken(result.token);
        if (saveToken) await saveToken(result.token);
        return ok({
          creator: result.creator,
          tokenSaved: Boolean(saveToken),
          token: saveToken ? undefined : result.token,
          next: 'Account ready. Next: game_inspect_build on your game folder or zip, then game_publish (one call: creates or updates the game, uploads build and cover, applies the listing and submits for review) — or step by step with game_create, game_set_metadata, game_upload_build, game_upload_cover and game_submit_review.',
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
        client.setToken(token);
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
    'game_start',
    {
      title: 'Starter brief for an AI assistant',
      description:
        'Returns a ready-to-paste brief for the AI that is building the game: MCP setup, build rules, Game Center, listing fields, image requirements (the MCP compresses covers automatically) and the exact publishing tool calls. Show it to the user verbatim (in a copyable block) so they can paste it into their own AI assistant — do not summarise it.',
      annotations: { readOnlyHint: true },
    },
    async () =>
      ok({
        prompt: startPrompt(),
        howToUse:
          'Show this to the user as one copyable block. They paste it into the AI assistant that builds their game (Claude Code, Cursor, …), which then calls creator_register, game_inspect_build and game_publish. The same text is available without an MCP client with `npx -y @aigamestation/mcp prompt`.',
      }),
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
    'game_inspect_build',
    {
      title: 'Inspect a game build before publishing',
      description:
        'Read-only preflight for a game folder or a ready-made .zip — nothing is uploaded. Reports: files, entry HTML, detected title/description/language, images with pixel sizes and which ones work as a cover, external hosts and assets the play sandbox blocks (CSP), whether the game calls the Game Center SDK (window.AIGameStation.submitScore), whether aigame.json is present/valid, and `missing` + `next` lists telling you exactly what to ask the user for (name, English description, AI disclosure, cover) or to change. Call this first when you have a build you did not create yourself.',
      inputSchema: {
        path: z.string().min(1).describe('Absolute path to the game folder or a ready-made .zip'),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        return ok(await inspectBuild(args.path));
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
        'Upload a game build from a local project folder (projectDir) or a ready-made zip (zipPath). aigame.json inside the build is optional when metadata is passed: metadata fills in or overrides name, description, tags, ageRating, aiDisclosure, cover, screenshots, externalDomains, unlock — it is written into the uploaded archive and applied to the listing of a non-live game. The cover is uploaded with the build from coverPath, coverUrl or the manifest\'s "cover" file. For a live game, players keep the current version until the update is reviewed with game_submit_review. The build is validated, re-zipped and uploaded (.git, node_modules, .env* and .DS_Store skipped; max 50 MB). Run game_inspect_build first if you do not know what the build contains.',
      inputSchema: {
        gameId: z.string().min(1).describe('The gameId returned by game_create or game_list'),
        projectDir: z
          .string()
          .min(1)
          .optional()
          .describe('Absolute path to the game project folder (aigame.json optional when metadata is passed)'),
        zipPath: z.string().min(1).optional().describe('Absolute path to a ready-made .zip build (pass zipPath or projectDir)'),
        metadata: z
          .object(manifestOverrideSchema.shape)
          .optional()
          .describe('Listing fields for the build: overrides aigame.json, or replaces it when the build has none'),
        coverPath: z
          .string()
          .min(1)
          .optional()
          .describe('Absolute path to a cover image (PNG/JPEG/WebP, 16:9, max 2 MB) — may live outside the build'),
        coverUrl: z.string().url().optional().describe('https URL of a cover image to download (max 2 MB)'),
      },
    },
    async (args) => {
      try {
        // An update may omit metadata the game already has (e.g. a zip without aigame.json).
        const existing = await client.getGame(args.gameId);
        const prepared = await prepareBuild({
          ...(args.projectDir ? { projectDir: args.projectDir } : {}),
          ...(args.zipPath ? { zipPath: args.zipPath } : {}),
          ...(args.metadata ? { metadata: args.metadata } : {}),
          defaults: manifestDefaultsFrom(existing),
          ...(args.coverPath ? { coverPath: args.coverPath } : {}),
          ...(args.coverUrl ? { coverUrl: args.coverUrl } : {}),
        });
        const result = await uploadAndApply(args.gameId, prepared);
        const version = result.upload.version;
        return ok({
          ...result.summary,
          upload: result.upload,
          manifest: prepared.manifest,
          next: [
            ...(result.summary.cover ? [] : [COVER_ASK]),
            result.live
              ? `This game is live on v${result.game.version ?? '?'} — v${version} is uploaded but not reviewed yet. Run game_submit_review to submit the update; the live version keeps serving until it is approved.`
              : `Run game_submit_review to submit v${version} for review.`,
          ],
        });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'game_publish',
    {
      title: 'Publish a game in one call',
      description:
        'One-call publishing: creates the game (unless gameId is given), uploads a game folder or ready-made .zip with its cover, applies the listing fields and submits it for review. Pass the listing you want (name, description, tags, ageRating, aiDisclosure, unlockPrice, freeSeconds); fields override aigame.json, and aigame.json inside the build is optional. `path` is an absolute path to the game folder or a .zip. Run game_inspect_build first if you do not know what the build contains, then poll game_get_status.',
      inputSchema: {
        path: z.string().min(1).describe('Absolute path to the game folder or a ready-made .zip'),
        gameId: z.string().min(1).optional().describe('Publish as a new version of this existing game instead of creating a new one'),
        name: z.string().min(1).max(60).optional().describe('Public title (required when creating a new game; English for the global listing)'),
        description: z.string().min(10).max(280).optional().describe('Short pitch, 10-280 characters (English)'),
        tags: z.array(z.string().min(1).max(24)).max(8).optional(),
        ageRating: z.enum(['all', '13+', '16+', '18+']).optional(),
        aiDisclosure: z
          .string()
          .min(3)
          .max(280)
          .optional()
          .describe('How the game uses AI (mandatory — required when the build has no aigame.json)'),
        coverPath: z.string().min(1).optional().describe('Absolute path to a cover image (PNG/JPEG/WebP, 16:9, max 2 MB)'),
        coverUrl: z.string().url().optional().describe('https URL of a cover image to download (max 2 MB)'),
        previewVideo: z.string().url().optional(),
        repositoryUrl: z.string().url().optional(),
        externalDomains: z.array(z.string().min(1)).max(10).optional(),
        unlockPrice: z.number().int().min(0).max(500).optional().describe('AGS Points to unlock after the free trial (0 = free)'),
        freeSeconds: z.union([z.literal(30), z.literal(60), z.literal(120)]).optional(),
      },
    },
    async (args) => {
      try {
        const metadata: ManifestOverride = {};
        if (args.name !== undefined) metadata.name = args.name;
        if (args.description !== undefined) metadata.description = args.description;
        if (args.tags !== undefined) metadata.tags = args.tags;
        if (args.ageRating !== undefined) metadata.ageRating = args.ageRating;
        if (args.aiDisclosure !== undefined) metadata.aiDisclosure = args.aiDisclosure;
        if (args.previewVideo !== undefined) metadata.previewVideo = args.previewVideo;
        if (args.repositoryUrl !== undefined) metadata.repositoryUrl = args.repositoryUrl;
        if (args.externalDomains !== undefined) metadata.externalDomains = args.externalDomains;
        if (args.unlockPrice !== undefined || args.freeSeconds !== undefined) {
          metadata.unlock = {
            ...(args.unlockPrice !== undefined ? { price: args.unlockPrice } : {}),
            ...(args.freeSeconds !== undefined ? { freeSeconds: args.freeSeconds } : {}),
          };
        }
        const absolute = path.resolve(args.path);
        const stat = await fs.stat(absolute).catch(() => null);
        if (!stat) throw new ManifestError(`Path does not exist: ${args.path}`);
        // Publishing an update: the game's existing listing fills any field the
        // zip and metadata leave out, so `gameId` + `path` is enough.
        const existing = args.gameId ? await client.getGame(args.gameId) : undefined;
        const prepared = await prepareBuild({
          ...(stat.isDirectory() ? { projectDir: absolute } : { zipPath: absolute }),
          metadata,
          ...(existing ? { defaults: manifestDefaultsFrom(existing) } : {}),
          ...(args.coverPath ? { coverPath: args.coverPath } : {}),
          ...(args.coverUrl ? { coverUrl: args.coverUrl } : {}),
        });

        let gameId = args.gameId;
        let slug: string | undefined;
        let created = false;
        if (!gameId) {
          const createdGame = await client.createGame({
            name: args.name ?? prepared.manifest.name,
            description: args.description ?? prepared.manifest.description,
          });
          gameId = createdGame.id;
          slug = createdGame.slug;
          created = true;
        }
        let result: Awaited<ReturnType<typeof uploadAndApply>>;
        try {
          result = await uploadAndApply(gameId, prepared);
        } catch (error) {
          if (!created) throw error;
          // The draft exists now: say so, so the agent resumes this game with
          // gameId instead of creating a duplicate on the next attempt.
          const reason = error instanceof Error ? error.message : String(error);
          throw new ManifestError(
            `The game draft was created (gameId: ${gameId}, slug: ${slug}) but the upload did not finish: ${reason}. Fix the cause, then call game_publish again with gameId "${gameId}" to continue this game — do not create a new one.`,
          );
        }
        slug = slug ?? result.game.slug;
        const version = result.upload.version;
        let review: Awaited<ReturnType<typeof client.submitReview>>;
        try {
          review = await client.submitReview(gameId);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new ManifestError(
            `Build v${version} was uploaded to gameId ${gameId} (slug ${slug}), but submit-review failed: ${reason}. Call game_submit_review with gameId "${gameId}" to retry.`,
          );
        }
        return ok({
          gameId,
          slug,
          submittedVersion: version,
          ...(result.live ? { liveVersion: result.game.version } : {}),
          ...result.summary,
          upload: result.upload,
          manifest: prepared.manifest,
          review,
          next: [
            ...(result.summary.cover ? [] : [COVER_ASK]),
            result.live
              ? `Update v${version} is queued for review. The game stays live on v${result.game.version ?? '?'} until it is approved. Poll game_get_status.`
              : `v${version} is queued for review (automated checks first, then a human editor; usually under 24 hours). Poll game_get_status to read the scores and any issues to fix.`,
          ],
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
        'Upload or replace the game cover (store card / feed / game page artwork). PNG, JPEG or WebP, max 2 MB; 16:9 such as 1280x720 looks best. Optional — without a cover the platform draws a poster from the game name. Usually the cover is uploaded automatically by game_upload_build / game_publish from coverPath, coverUrl or the "cover" field in aigame.json; use this to set or replace it on its own. Pass imagePath (a local file) or imageUrl (an https image to download).',
      inputSchema: {
        gameId: z.string().min(1).describe('The gameId returned by game_create or game_list'),
        imagePath: z.string().min(1).optional().describe('Absolute path to a PNG, JPEG or WebP image (max 2 MB)'),
        imageUrl: z.string().url().optional().describe('https URL of a PNG, JPEG or WebP image to download (max 2 MB)'),
      },
    },
    async (args) => {
      try {
        if (!args.imagePath && !args.imageUrl) {
          throw new ManifestError('Pass imagePath (a local image file) or imageUrl (an https image to download).');
        }
        const cover = args.imagePath ? await readCoverFile(args.imagePath) : await fetchCoverFromUrl(args.imageUrl!);
        return ok(await client.uploadCover(args.gameId, cover.buffer, cover.filename, cover.mimeType));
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
        const game = await client.getGame(args.gameId);
        const hints: string[] = [];
        // Servers that report coverUrl let us say for sure; older ones omit the field.
        if (!(game as { coverUrl?: string }).coverUrl) hints.push(COVER_ASK);
        return ok(hints.length ? { ...game, hints } : game);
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

  server.registerPrompt(
    'publish_game',
    {
      title: 'Publish a game to AI Game Station',
      description: 'Guided prompt: inspect a game folder or zip, fill the listing, cover and AI disclosure, publish and follow the review.',
      argsSchema: {
        path: z.string().optional().describe('Absolute path to the game folder or .zip'),
        notes: z.string().optional().describe('Anything the user already said about the game (title, description, AI disclosure, cover)'),
      },
    },
    ({ path, notes }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Publish ${path ? `"${path}"` : 'my game'} to AI Game Station with the aigamestation tools.`,
              notes ? `What the user already said: ${notes}` : '',
              'Workflow:',
              '1. Call game_inspect_build on the path and follow its `next` list.',
              '2. If name, description or aiDisclosure is missing, write English listing text from what you know; aiDisclosure ("how the game uses AI") is mandatory — ask the user if it is unclear, never invent it.',
              '3. If there is no cover, ask the user for a 16:9 image or offer to make one from a screenshot; skip it if they do not care (the platform draws a poster).',
              '4. Call game_publish (or game_create → game_upload_build → game_submit_review), then game_get_status to follow the review. Report the game slug, status and any issues to fix.',
            ]
              .filter(Boolean)
              .join('\n'),
          },
        },
      ],
    }),
  );

  return server;
}
