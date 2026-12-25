#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ApiClient } from './client.js';
import { createServer, SERVER_VERSION } from './server.js';

const DEFAULT_API_URL = 'https://api.aigamestation.com';

function printHelp(): void {
  process.stdout.write(`aigamestation-mcp ${SERVER_VERSION}

MCP server for AI Game Station. Lets any MCP-compatible AI agent publish,
review and track AI-made games.

Usage:
  AIGAMESTATION_TOKEN=ags_xxx aigamestation-mcp

Environment:
  AIGAMESTATION_TOKEN     Creator API token (required). Create one at
                          https://aigamestation.com/developers/tokens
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

  const token = process.env.AIGAMESTATION_TOKEN?.trim();
  if (!token) {
    process.stderr.write(
      'AIGAMESTATION_TOKEN is not set. Create a creator API token at https://aigamestation.com/developers/tokens and pass it in the environment.\n',
    );
    process.exit(1);
  }

  const baseUrl = process.env.AIGAMESTATION_API_URL?.trim() || DEFAULT_API_URL;
  const client = new ApiClient({ baseUrl, token });
  const server = createServer({ client });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`[aigamestation-mcp] v${SERVER_VERSION} connected (${baseUrl})\n`);
}

main().catch((error) => {
  process.stderr.write(`[aigamestation-mcp] fatal: ${(error as Error).message}\n`);
  process.exit(1);
});
