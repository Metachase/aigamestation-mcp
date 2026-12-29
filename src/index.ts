#!/usr/bin/env node
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ApiClient } from './client.js';
import { createServer, SERVER_VERSION } from './server.js';
import { startPrompt } from './prompt.js';

const DEFAULT_API_URL = 'https://api.aigamestation.com';

/** Where creator_register / creator_link save the token (0600, outside any repo). */
function credentialsPath(): string {
  const dir = process.env.AIGAMESTATION_CONFIG_DIR?.trim() || path.join(os.homedir(), '.config', 'aigamestation');
  return path.join(dir, 'credentials.json');
}

async function readSavedToken(): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(credentialsPath(), 'utf8');
    const data = JSON.parse(raw) as { token?: unknown };
    return typeof data.token === 'string' && data.token.trim() ? data.token.trim() : undefined;
  } catch {
    return undefined;
  }
}

async function writeSavedToken(token: string): Promise<void> {
  const file = credentialsPath();
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, JSON.stringify({ token }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  await fs.chmod(file, 0o600).catch(() => undefined);
}

function printHelp(): void {
  process.stdout.write(`aigamestation-mcp ${SERVER_VERSION}

MCP server for AI Game Station. Lets any MCP-compatible AI agent publish,
review and track AI-made games.

Usage:
  AIGAMESTATION_TOKEN=ags_xxx aigamestation-mcp
  aigamestation-mcp prompt   Print the copy-paste brief for a developer's AI assistant

Environment:
  AIGAMESTATION_TOKEN     Creator API token (optional). Without it, the agent can
                          call creator_register (display name only) or creator_link;
                          the token is saved to ~/.config/aigamestation/credentials.json
  AIGAMESTATION_API_URL   API base URL (default: ${DEFAULT_API_URL})

Options:
  -v, --version           Print version
  -h, --help              Show this help
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('-v') || args.includes('--version')) {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }
  if (args.includes('-h') || args.includes('--help')) {
    printHelp();
    return;
  }
  if (args[0] === 'prompt') {
    // No token or network needed: this is the brief a developer pastes into
    // their AI assistant so it knows how to build and publish the game.
    process.stdout.write(`${startPrompt()}\n`);
    return;
  }

  // Token order: environment variable, then the token saved by creator_register / creator_link.
  // Without either, the server still starts so the agent can call creator_register.
  const token = process.env.AIGAMESTATION_TOKEN?.trim() || (await readSavedToken()) || '';
  if (!token) {
    process.stderr.write(
      '[aigamestation-mcp] No creator token yet. Call creator_register (needs only a display name) or creator_link, or set AIGAMESTATION_TOKEN.\n',
    );
  }

  const baseUrl = process.env.AIGAMESTATION_API_URL?.trim() || DEFAULT_API_URL;
  const client = new ApiClient({ baseUrl, token });
  const server = createServer({ client, saveToken: writeSavedToken });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`[aigamestation-mcp] v${SERVER_VERSION} connected (${baseUrl})\n`);
}

main().catch((error) => {
  process.stderr.write(`[aigamestation-mcp] fatal: ${(error as Error).message}\n`);
  process.exit(1);
});
