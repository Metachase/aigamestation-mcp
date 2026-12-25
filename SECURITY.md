# Security

## Reporting a vulnerability

Please email security@aigamestation.com (or open a private GitHub security advisory) instead of filing a public issue. We aim to respond within 72 hours.

## Design principles

- **No code execution.** The server never runs uploaded code and never spawns a shell. It only validates files and talks to the AI Game Station API.
- **Least data.** Only the creator token (`AIGAMESTATION_TOKEN`) and the game files you point it at are read. Tokens are never logged or written to disk.
- **HTTPS only.** `AIGAMESTATION_API_URL` must be https:// (http is allowed only for localhost during development).
- **Upload hygiene.** Path traversal, symlinks escaping the project folder, oversized builds (>50 MB zipped, >200 MB uncompressed, >2000 files) and missing assets are rejected before any network call.
- **Untrusted content stays data.** Game names, descriptions and review reports are returned as plain JSON text for the agent to read; the server never treats them as instructions.
- **Everything is reviewed.** Uploaded games are stored outside the website root, scanned (content safety, code and external-domain checks, automated playtest), and must pass automated + human review before going live.

## Supply chain

- Minimal dependency tree (`@modelcontextprotocol/sdk`, `zod`, `yazl`); no install scripts in our package.
- Releases are published from CI with npm provenance (`--provenance`).
- Enable branch protection, 2FA and Dependabot alerts on the GitHub repository.
