import { createServer, type Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ApiClient } from '../src/client.js';
import { createServer as createMcpServer } from '../src/server.js';

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

const TOKEN = 'test_token';

function startMockApi() {
  const requests: RecordedRequest[] = [];
  const games: Record<string, Record<string, unknown>> = {};
  let failBuildUploads = 0;

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? '/', 'http://localhost');
      const method = req.method ?? 'GET';
      requests.push({ method, url: url.pathname + url.search, headers: req.headers, body });

      const send = (status: number, data: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };

      // Self-serve registration is the one route that needs no token.
      if (method === 'POST' && url.pathname === '/v1/creators') {
        const payload = JSON.parse(body.toString('utf8'));
        return send(201, { creator: { id: 'u_new', handle: 'new', displayName: payload.displayName, ...(payload.email ? { email: payload.email } : {}) }, token: 'ags_registered_token' });
      }

      if (req.headers.authorization !== `Bearer ${TOKEN}` && req.headers.authorization !== 'Bearer ags_registered_token') {
        return send(401, { error: { code: 'unauthorized', message: 'Invalid token' } });
      }

      if (method === 'GET' && url.pathname === '/v1/me') {
        return send(200, { id: 'u_1', handle: 'ada', displayName: 'Ada', email: 'ada@example.com' });
      }

      if (method === 'GET' && url.pathname === '/v1/games') {
        return send(200, { games: Object.values(games) });
      }

      if (method === 'POST' && url.pathname === '/v1/games') {
        const payload = JSON.parse(body.toString('utf8'));
        const game = {
          id: 'g_1',
          slug: 'my-game',
          name: payload.name,
          description: payload.description,
          status: 'draft',
        };
        games.g_1 = game;
        return send(201, game);
      }

      const gameMatch = url.pathname.match(/^\/v1\/games\/([^/]+)$/);
      if (gameMatch) {
        const id = gameMatch[1];
        const game = games[id];
        if (!game) return send(404, { error: { code: 'not_found', message: 'Game not found' } });
        if (method === 'PATCH') {
          const payload = JSON.parse(body.toString('utf8'));
          Object.assign(game, payload);
          return send(200, game);
        }
        if (method === 'GET') {
          return send(200, {
            ...game,
            ...(game.status === 'in_review'
              ? { review: { status: 'queued', summary: 'Waiting for review' } }
              : {}),
          });
        }
      }

      const buildMatch = url.pathname.match(/^\/v1\/games\/([^/]+)\/builds$/);
      if (method === 'POST' && buildMatch) {
        const contentType = String(req.headers['content-type'] ?? '');
        if (!contentType.includes('multipart/form-data')) {
          return send(400, { error: { code: 'bad_request', message: 'multipart required' } });
        }
        if (failBuildUploads > 0) {
          failBuildUploads -= 1;
          return send(500, { error: { code: 'internal_error', message: 'Internal server error' } });
        }
        if (!body.includes('build.zip') || !body.includes('PK')) {
          return send(400, { error: { code: 'bad_request', message: 'zip attachment missing' } });
        }
        return send(200, { version: '0.1.0', status: 'uploaded', bytes: body.length });
      }

      const coverMatch = url.pathname.match(/^\/v1\/games\/([^/]+)\/cover$/);
      if (method === 'POST' && coverMatch) {
        const contentType = String(req.headers['content-type'] ?? '');
        if (!contentType.includes('multipart/form-data')) {
          return send(400, { error: { code: 'bad_request', message: 'multipart required' } });
        }
        if (!body.includes('name="cover"') || !body.includes('cover.png')) {
          return send(400, { error: { code: 'bad_request', message: 'cover attachment missing' } });
        }
        return send(200, { ok: true, cover: 'png', bytes: body.length, coverUrl: `https://api.aigamestation.com/v1/public/games/${coverMatch[1]}/cover?v=png` });
      }

      const submitMatch = url.pathname.match(/^\/v1\/games\/([^/]+)\/submit-review$/);
      if (method === 'POST' && submitMatch) {
        const id = submitMatch[1];
        if (games[id]) games[id].status = 'in_review';
        return send(202, { status: 'queued', summary: 'Review queued' });
      }

      const analyticsMatch = url.pathname.match(/^\/v1\/games\/([^/]+)\/analytics$/);
      const scoresMatch = url.pathname.match(/^\/v1\/games\/([^/]+)\/scores$/);
      if (method === 'GET' && scoresMatch) {
        return send(200, {
          gameId: scoresMatch[1],
          total: 2,
          entries: [
            { rank: 1, name: 'Ada', score: 1200, updatedAt: '2026-01-02T00:00:00.000Z', you: false },
            { rank: 2, name: 'Player ab12', score: 900, updatedAt: '2026-01-01T00:00:00.000Z', you: true },
          ],
          you: { rank: 2, score: 900 },
        });
      }
      if (method === 'GET' && analyticsMatch) {
        return send(200, { plays: 12, uniquePlayers: 9, avgRating: 4.5, ratingCount: 2 });
      }

      return send(404, { error: { code: 'not_found', message: `No route ${method} ${url.pathname}` } });
    });
  });

  return {
    server,
    requests,
    games,
    failNextBuildUploads(count = 1) {
      failBuildUploads = count;
    },
    async start(): Promise<string> {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      return `http://127.0.0.1:${port}`;
    },
    stop(): Promise<void> {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function makeClient(apiUrl: string, token = TOKEN) {
  const apiClient = new ApiClient({ baseUrl: apiUrl, token });
  const mcpServer = createMcpServer({ client: apiClient });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  const mcpClient = new Client({ name: 'test-client', version: '0.0.0' });
  await mcpClient.connect(clientTransport);
  return { mcpClient, mcpServer };
}

function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.map((c) => c.text ?? '').join('\n');
}

describe('aigamestation MCP server', () => {
  const api = startMockApi();
  let apiUrl: string;
  let projectDir: string;

  beforeAll(async () => {
    apiUrl = await api.start();
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aigame-project-'));
    await fs.writeFile(
      path.join(projectDir, 'aigame.json'),
      JSON.stringify({
        name: 'Lantern Bearer',
        description: 'A tiny AI dungeon where a lantern writes the story.',
        entry: 'index.html',
        tags: ['adventure', 'roguelike'],
        ageRating: '13+',
        aiDisclosure: 'Uses an LLM to narrate rooms and NPC dialogue.',
      }),
    );
    await fs.writeFile(path.join(projectDir, 'index.html'), '<!doctype html><title>Lantern</title>');
    await fs.mkdir(path.join(projectDir, 'node_modules', 'junk'), { recursive: true });
    await fs.writeFile(path.join(projectDir, 'node_modules', 'junk', 'big.js'), 'ignored');
    await fs.writeFile(path.join(projectDir, '.env'), 'SECRET=1');
  });

  afterAll(async () => {
    await api.stop();
    await fs.rm(projectDir, { recursive: true, force: true });
  });

  it('lists the publishing tools', async () => {
    const { mcpClient } = await makeClient(apiUrl);
    const { tools } = await mcpClient.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        'creator_link',
        'creator_register',
        'game_create',
        'game_get_analytics',
        'game_inspect_build',
        'game_publish',
        'game_get_leaderboard',
        'game_get_status',
        'game_list',
        'game_set_metadata',
        'game_start',
        'game_submit_review',
        'game_upload_build',
        'game_upload_cover',
        'whoami',
      ].sort(),
    );
  });

  it('game_start returns a copy-paste brief for a developer\'s AI', async () => {
    const { mcpClient } = await makeClient(apiUrl);
    const result = await mcpClient.callTool({ name: 'game_start', arguments: {} });
    expect(result.isError).toBeFalsy();
    const body = JSON.parse(textOf(result)) as { prompt: string; howToUse: string };
    expect(body.prompt).toContain('game_publish');
    expect(body.prompt).toContain('game_inspect_build');
    expect(body.prompt).toContain('window.AIGameStation.submitScore');
    expect(body.prompt).toContain('1280x720');
    expect(body.prompt).not.toContain('ags_');
    expect(body.howToUse).toContain('npx -y @aigamestation/mcp prompt');
  });

  it('whoami returns the creator account', async () => {
    const { mcpClient } = await makeClient(apiUrl);
    const result = await mcpClient.callTool({ name: 'whoami', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(textOf(result))).toMatchObject({ handle: 'ada', displayName: 'Ada' });
  });

  it('reports a clear error for an invalid token', async () => {
    const { mcpClient } = await makeClient(apiUrl, 'wrong_token');
    const result = await mcpClient.callTool({ name: 'whoami', arguments: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/Unauthorized/i);
    expect(textOf(result)).toMatch(/AIGAMESTATION_TOKEN/);
  });

  it('runs the full publish flow: create -> metadata -> upload -> submit -> status -> analytics', async () => {
    const { mcpClient } = await makeClient(apiUrl);

    const created = await mcpClient.callTool({
      name: 'game_create',
      arguments: { name: 'Lantern Bearer', description: 'A tiny AI dungeon with a storytelling lantern.' },
    });
    expect(created.isError).toBeFalsy();
    const game = JSON.parse(textOf(created));
    expect(game).toMatchObject({ id: 'g_1', slug: 'my-game', status: 'draft' });

    const updated = await mcpClient.callTool({
      name: 'game_set_metadata',
      arguments: {
        gameId: game.id,
        tags: ['adventure', 'roguelike'],
        aiDisclosure: 'Uses an LLM to narrate rooms and NPC dialogue.',
      },
    });
    expect(updated.isError).toBeFalsy();
    expect(JSON.parse(textOf(updated))).toMatchObject({ tags: ['adventure', 'roguelike'] });

    const uploaded = await mcpClient.callTool({
      name: 'game_upload_build',
      arguments: { gameId: game.id, projectDir },
    });
    expect(uploaded.isError).toBeFalsy();
    const upload = JSON.parse(textOf(uploaded));
    expect(upload.upload).toMatchObject({ version: '0.1.0', status: 'uploaded' });
    expect(upload.manifest.name).toBe('Lantern Bearer');
    expect(upload.files).toBe(2); // aigame.json + index.html; node_modules and .env skipped

    const submitted = await mcpClient.callTool({
      name: 'game_submit_review',
      arguments: { gameId: game.id },
    });
    expect(submitted.isError).toBeFalsy();
    expect(JSON.parse(textOf(submitted))).toMatchObject({ status: 'queued' });

    const status = await mcpClient.callTool({ name: 'game_get_status', arguments: { gameId: game.id } });
    expect(status.isError).toBeFalsy();
    expect(JSON.parse(textOf(status))).toMatchObject({ status: 'in_review' });

    const analytics = await mcpClient.callTool({
      name: 'game_get_analytics',
      arguments: { gameId: game.id },
    });
    expect(JSON.parse(textOf(analytics))).toMatchObject({ plays: 12, uniquePlayers: 9 });

    const board = await mcpClient.callTool({
      name: 'game_get_leaderboard',
      arguments: { gameId: game.id, limit: 10 },
    });
    expect(board.isError).toBeFalsy();
    const parsedBoard = JSON.parse(textOf(board));
    expect(parsedBoard).toMatchObject({ gameId: game.id, total: 2, you: { rank: 2, score: 900 } });
    expect(parsedBoard.entries[0]).toMatchObject({ rank: 1, name: 'Ada', score: 1200 });
    expect(parsedBoard.entries).toHaveLength(2);

    const listed = await mcpClient.callTool({ name: 'game_list', arguments: {} });
    expect(JSON.parse(textOf(listed)).games).toHaveLength(1);
  });

  it('uploads the cover from aigame.json with the build, and can replace it on its own', async () => {
    const { mcpClient } = await makeClient(apiUrl);
    const coverDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aigame-cover-'));
    try {
      await fs.writeFile(
        path.join(coverDir, 'aigame.json'),
        JSON.stringify({
          name: 'Covered',
          description: 'A tiny game that ships with its own cover art.',
          aiDisclosure: 'Uses an LLM for dialogue.',
          cover: 'cover.png',
        }),
      );
      await fs.writeFile(path.join(coverDir, 'index.html'), '<!doctype html><title>Covered</title>');
      await fs.writeFile(path.join(coverDir, 'cover.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));

      const created = await mcpClient.callTool({
        name: 'game_create',
        arguments: { name: 'Covered', description: 'A tiny game that ships with its own cover art.' },
      });
      const game = JSON.parse(textOf(created));

      const uploaded = await mcpClient.callTool({ name: 'game_upload_build', arguments: { gameId: game.id, projectDir: coverDir } });
      expect(uploaded.isError).toBeFalsy();
      expect(JSON.parse(textOf(uploaded)).cover).toMatchObject({ ok: true, cover: 'png', coverUrl: expect.stringContaining(`/v1/public/games/${game.id}/cover`) });

      const coverOnly = await mcpClient.callTool({ name: 'game_upload_cover', arguments: { gameId: game.id, imagePath: path.join(coverDir, 'cover.png') } });
      expect(coverOnly.isError).toBeFalsy();
      expect(JSON.parse(textOf(coverOnly))).toMatchObject({ ok: true, cover: 'png' });

      await fs.writeFile(path.join(coverDir, 'notes.txt'), 'not an image');
      const bad = await mcpClient.callTool({ name: 'game_upload_cover', arguments: { gameId: game.id, imagePath: path.join(coverDir, 'notes.txt') } });
      expect(bad.isError).toBe(true);
      expect(textOf(bad)).toMatch(/PNG, JPEG or WebP/);

      const missing = await mcpClient.callTool({ name: 'game_upload_cover', arguments: { gameId: game.id, imagePath: path.join(coverDir, 'nope.png') } });
      expect(missing.isError).toBe(true);
      expect(textOf(missing)).toMatch(/Image not found/);
    } finally {
      await fs.rm(coverDir, { recursive: true, force: true });
    }
  });

  it('returns a helpful error when the project folder has no manifest', async () => {
    const { mcpClient } = await makeClient(apiUrl);
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'aigame-empty-'));
    try {
      const result = await mcpClient.callTool({
        name: 'game_upload_build',
        arguments: { gameId: 'g_1', projectDir: empty },
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/aigame\.json/);
    } finally {
      await fs.rm(empty, { recursive: true, force: true });
    }
  });

  it('refuses non-HTTPS API URLs', () => {
    expect(() => new ApiClient({ baseUrl: 'http://api.example.com', token: TOKEN })).toThrow(/https/);
    expect(() => new ApiClient({ baseUrl: 'http://127.0.0.1:9999', token: TOKEN })).not.toThrow();
  });

  it('rejects metadata updates with no fields', async () => {
    const { mcpClient } = await makeClient(apiUrl);
    const result = await mcpClient.callTool({
      name: 'game_set_metadata',
      arguments: { gameId: 'g_1' },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/at least one metadata field/i);
  });

  it('registers a creator without a token and saves the returned token', async () => {
    const saved: string[] = [];
    const apiClient = new ApiClient({ baseUrl: apiUrl, token: '' });
    const mcpServer = createMcpServer({ client: apiClient, saveToken: (t) => { saved.push(t); } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const mcpClient = new Client({ name: 'test-client', version: '0.0.0' });
    await mcpClient.connect(clientTransport);

    const res = await mcpClient.callTool({ name: 'creator_register', arguments: { displayName: 'My Game Studio' } });
    const body = JSON.parse(textOf(res));
    expect(body.creator).toMatchObject({ id: 'u_new', displayName: 'My Game Studio' });
    expect(body.tokenSaved).toBe(true);
    expect(body.token).toBeUndefined();
    expect(saved).toEqual(['ags_registered_token']);
    // The token is never echoed back when it was saved locally.
    expect(textOf(res)).not.toContain('ags_registered_token');
    // The new token works right away in the same session, without restarting the server.
    const listed = await mcpClient.callTool({ name: 'game_list', arguments: {} });
    expect(listed.isError).toBeFalsy();
    // The host MCP client from the handshake is passed along as a source clue.
    const registerReq = api.requests.find((r) => r.method === 'POST' && r.url === '/v1/creators');
    expect(JSON.parse(registerReq!.body.toString('utf8'))).toMatchObject({ agent: 'aigamestation-mcp', client: 'test-client/0.0.0' });
  });

  it('links an existing token after verifying it, and rejects a bad one', async () => {
    const saved: string[] = [];
    const apiClient = new ApiClient({ baseUrl: apiUrl, token: '' });
    const mcpServer = createMcpServer({ client: apiClient, saveToken: (t) => { saved.push(t); } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const mcpClient = new Client({ name: 'test-client', version: '0.0.0' });
    await mcpClient.connect(clientTransport);

    const bad = await mcpClient.callTool({ name: 'creator_link', arguments: { token: 'ags_not_a_real_token' } });
    expect(bad.isError).toBe(true);
    expect(saved).toEqual([]);

    const good = await mcpClient.callTool({ name: 'creator_link', arguments: { token: TOKEN } });
    const body = JSON.parse(textOf(good));
    expect(body).toMatchObject({ linked: true, tokenSaved: true, creator: { id: 'u_1', displayName: 'Ada' } });
    expect(saved).toEqual([TOKEN]);
  });

  it('sets unlock price and trial length through game_set_metadata', async () => {
    const { mcpClient } = await makeClient(apiUrl);
    await mcpClient.callTool({ name: 'game_create', arguments: { name: 'Priced Game', description: 'A game with a points unlock price and a free trial.' } });
    const res = await mcpClient.callTool({ name: 'game_set_metadata', arguments: { gameId: 'g_1', unlockPrice: 120, freeSeconds: 30 } });
    const game = JSON.parse(textOf(res));
    expect(game).toMatchObject({ unlockPrice: 120, freeSeconds: 30 });
    const bad = await mcpClient.callTool({ name: 'game_set_metadata', arguments: { gameId: 'g_1', unlockPrice: 900 } });
    expect(bad.isError).toBe(true);
  });

  it('publishes a ready-made zip in one call: game_inspect_build then game_publish', async () => {
    const { mcpClient } = await makeClient(apiUrl);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aigame-zip-'));
    try {
      const zipPath = path.join(dir, 'ready.zip');
      await fs.writeFile(zipPath, zipSync({ 'index.html': strToU8('<!doctype html><title>Ready</title>'), 'assets/app.js': strToU8('console.log(1)') }));
      const png = Buffer.alloc(33);
      png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      png.writeUInt32BE(1280, 16);
      png.writeUInt32BE(720, 20);
      const coverPath = path.join(dir, 'cover.png');
      await fs.writeFile(coverPath, png);

      const inspected = await mcpClient.callTool({ name: 'game_inspect_build', arguments: { path: zipPath } });
      expect(inspected.isError).toBeFalsy();
      expect(JSON.parse(textOf(inspected))).toMatchObject({ kind: 'zip', entry: { path: 'index.html', found: true }, manifest: { found: false } });

      const published = await mcpClient.callTool({
        name: 'game_publish',
        arguments: {
          path: zipPath,
          name: 'Ready Game',
          description: 'A ready-made zip published in one call by an agent.',
          aiDisclosure: 'Code and art were created with AI tools.',
          tags: ['arcade'],
          ageRating: 'all',
          coverPath,
        },
      });
      expect(published.isError).toBeFalsy();
      const body = JSON.parse(textOf(published));
      expect(body).toMatchObject({ gameId: 'g_1', slug: 'my-game', submittedVersion: '0.1.0', review: { status: 'queued' } });
      expect(body.cover).toMatchObject({ ok: true, cover: 'png' });
      expect(body.coverSource).toBe('path');
      expect(body.metadataApplied).toEqual(expect.arrayContaining(['name', 'description', 'aiDisclosure', 'tags', 'ageRating']));
      expect(body.next.join('\n')).toMatch(/game_get_status/);

      // The zip was re-packed with aigame.json and the listing was applied before submitting.
      const buildUpload = api.requests.find((r) => r.method === 'POST' && r.url === '/v1/games/g_1/builds' && r.body.includes('aigame.json'));
      expect(buildUpload).toBeTruthy();
      const submit = api.requests.find((r) => r.method === 'POST' && r.url === '/v1/games/g_1/submit-review');
      expect(submit).toBeTruthy();
      const patch = api.requests.find((r) => r.method === 'PATCH' && r.url === '/v1/games/g_1' && r.body.toString().includes('Ready Game'));
      expect(patch).toBeTruthy();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('names the created draft gameId when game_publish stops mid-way, so a retry resumes it instead of creating a duplicate', async () => {
    const { mcpClient } = await makeClient(apiUrl);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aigame-resume-'));
    try {
      const zipPath = path.join(dir, 'game.zip');
      await fs.writeFile(zipPath, zipSync({ 'index.html': strToU8('<!doctype html><title>Resume</title>') }));
      const args = {
        path: zipPath,
        name: 'Resume Game',
        description: 'A zip whose first upload fails and is retried with the same draft.',
        aiDisclosure: 'Code was created with AI tools.',
      };
      api.failNextBuildUploads(1);
      const failed = await mcpClient.callTool({ name: 'game_publish', arguments: args });
      expect(failed.isError).toBe(true);
      const message = textOf(failed);
      expect(message).toContain('gameId: g_1');
      expect(message).toContain('game_publish again with gameId "g_1"');
      expect(message).toMatch(/500/);

      const retried = await mcpClient.callTool({ name: 'game_publish', arguments: { ...args, gameId: 'g_1' } });
      expect(retried.isError).toBeFalsy();
      const body = JSON.parse(textOf(retried));
      expect(body).toMatchObject({ gameId: 'g_1', submittedVersion: '0.1.0', review: { status: 'queued' } });
      const creates = api.requests.filter((r) => r.method === 'POST' && r.url === '/v1/games' && r.body.toString().includes('Resume Game'));
      expect(creates).toHaveLength(1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('explains how to upload a zip that has no aigame.json', async () => {
    const { mcpClient } = await makeClient(apiUrl);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aigame-zip-bare-'));
    try {
      const zipPath = path.join(dir, 'bare.zip');
      await fs.writeFile(zipPath, zipSync({ 'index.html': strToU8('<!doctype html><title>Bare</title>') }));
      const result = await mcpClient.callTool({ name: 'game_upload_build', arguments: { gameId: 'g_1', zipPath } });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/game_inspect_build/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('updates a live game with a bare zip: the existing listing fills the missing aigame.json fields', async () => {
    const { mcpClient } = await makeClient(apiUrl);
    api.games.g_live = {
      id: 'g_live',
      slug: 'live-game',
      name: 'Live Game',
      description: 'A game that is already live and gets a new build.',
      status: 'live',
      tags: ['arcade'],
      ageRating: 'all',
      aiDisclosure: 'No runtime AI.',
      version: '0.1.0',
      unlockPrice: 0,
      freeSeconds: 60,
    };
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aigame-update-'));
    try {
      const zipPath = path.join(dir, 'update.zip');
      await fs.writeFile(zipPath, zipSync({ 'index.html': strToU8('<!doctype html><title>Update</title>') }));

      // No metadata, no aigame.json: allowed because the game already has a listing.
      const uploaded = await mcpClient.callTool({ name: 'game_upload_build', arguments: { gameId: 'g_live', zipPath } });
      expect(uploaded.isError).toBeFalsy();
      const uploadBody = JSON.parse(textOf(uploaded));
      expect(uploadBody.manifest).toMatchObject({ name: 'Live Game', aiDisclosure: 'No runtime AI.' });
      expect(uploadBody.next.join('\n')).toMatch(/live on v0\.1\.0/);
      // The live listing is not patched by an update.
      expect(api.requests.some((r) => r.method === 'PATCH' && r.url === '/v1/games/g_live')).toBe(false);

      // game_publish with just path + gameId does the same and submits the update.
      api.games.g_live.status = 'live'; // the mock marks submitted games in_review; a live update stays live
      const published = await mcpClient.callTool({ name: 'game_publish', arguments: { path: zipPath, gameId: 'g_live' } });
      expect(published.isError).toBeFalsy();
      expect(JSON.parse(textOf(published))).toMatchObject({ gameId: 'g_live', liveVersion: '0.1.0' });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('applies the unlock block from aigame.json when uploading a build', async () => {
    const { mcpClient } = await makeClient(apiUrl);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aigame-unlock-'));
    await fs.writeFile(
      path.join(dir, 'aigame.json'),
      JSON.stringify({
        name: 'Locked Game',
        description: 'A game that costs points to unlock after a short trial.',
        aiDisclosure: 'No runtime AI.',
        unlock: { price: 80, freeSeconds: 30 },
      }),
    );
    await fs.writeFile(path.join(dir, 'index.html'), '<!doctype html><title>Locked</title>');
    await mcpClient.callTool({ name: 'game_create', arguments: { name: 'Locked Game', description: 'A game that costs points to unlock after a short trial.' } });
    const res = await mcpClient.callTool({ name: 'game_upload_build', arguments: { gameId: 'g_1', projectDir: dir } });
    const body = JSON.parse(textOf(res));
    expect(body.unlock).toEqual({ unlockPrice: 80, freeSeconds: 30 });
    await fs.rm(dir, { recursive: true, force: true });
  });
});
