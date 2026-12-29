import { loadFolder, loadZip, type BuildEntry, type LoadedSource } from './archive.js';
import { imageSize } from './images.js';
import { MANIFEST_FILENAME, MAX_COVER_INPUT_BYTES, manifestSchema, type Manifest } from './manifest.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const TEXT_FILE = /\.(html?|js|mjs|cjs|css|json)$/i;
const IMAGE_FILE = /\.(png|jpe?g|webp|gif)$/i;
const TEXT_LIMIT = 2 * 1024 * 1024;

/** Hosts that appear in the text but are namespaces, not network calls. */
const IGNORED_HOSTS = new Set([
  'www.w3.org',
  'w3.org',
  'json-schema.org',
  'schema.org',
  'schema.org',
  'creativecommons.org',
  'www.creativecommons.org',
  'purl.org',
  'ns.adobe.com',
  'developer.mozilla.org',
  'github.com',
  'opensource.org',
  'unpkg.com',
  'fonts.googleapis.com',
]);

function decode(data: Uint8Array): string {
  return Buffer.from(data.subarray(0, TEXT_LIMIT)).toString('utf8');
}

function cleanText(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const cleaned = value
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || undefined;
}

function metaContent(html: string, key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`<meta[^>]+(?:name|property)\\s*=\\s*["']${escaped}["'][^>]*content\\s*=\\s*["']([^"']+)["']`, 'i'),
    new RegExp(`<meta[^>]+content\\s*=\\s*["']([^"']+)["'][^>]*(?:name|property)\\s*=\\s*["']${escaped}["']`, 'i'),
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) return cleanText(match[1]);
  }
  return undefined;
}

function hostFromUrl(url: string): string | undefined {
  const match = url.match(/^(?:https?:)?\/\/([a-z0-9.-]+)/i);
  return match ? match[1].toLowerCase() : undefined;
}

export interface InspectedImage {
  path: string;
  format: string;
  bytes: number;
  width?: number;
  height?: number;
  aspectRatio?: number;
  /** Best guess: a 16:9-ish image that fits the 2 MB limit is a cover candidate. */
  likely: 'cover' | 'icon' | 'art';
  usableAsCover: boolean;
}

export interface BlockedAsset {
  file: string;
  tag: 'script' | 'link' | 'iframe';
  url: string;
  host: string;
  reason: string;
}

export interface InspectResult {
  kind: 'folder' | 'zip';
  path: string;
  rootPrefix?: string;
  files: { count: number; totalBytes: number; largest: { path: string; bytes: number }[] };
  entry: { path?: string; found: boolean };
  detected: {
    title?: string;
    description?: string;
    language?: string;
    gameCenter: { referenced: boolean; submitScore: boolean };
  };
  manifest: {
    found: boolean;
    valid: boolean;
    issues?: string[];
    manifest?: Manifest;
    explicitFields?: string[];
  };
  images: InspectedImage[];
  coverCandidates: string[];
  externalHosts: { host: string; files: string[] }[];
  blockedAssets: BlockedAsset[];
  /** Required items that are still missing before the game can be uploaded. */
  missing: { item: string; required: boolean; hint: string }[];
  ready: boolean;
  next: string[];
}

function parseManifestEntry(entry: BuildEntry): { manifest?: Manifest; issues?: string[] } {
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(entry.data).toString('utf8'));
  } catch (error) {
    return { issues: [`Invalid JSON in ${MANIFEST_FILENAME}: ${(error as Error).message}`] };
  }
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) {
    return {
      issues: parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    };
  }
  return { manifest: parsed.data };
}

function inspectLoaded(source: LoadedSource, targetPath: string): InspectResult {
  const byName = new Map(source.entries.map((entry) => [entry.name, entry]));
  const manifestEntry = byName.get(MANIFEST_FILENAME);

  let manifestInfo: InspectResult['manifest'] = { found: false, valid: false };
  if (manifestEntry) {
    let raw: Record<string, unknown> = {};
    try {
      const parsedJson: unknown = JSON.parse(Buffer.from(manifestEntry.data).toString('utf8'));
      if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) raw = parsedJson as Record<string, unknown>;
    } catch {
      raw = {};
    }
    const explicitFields = Object.keys(raw);
    const parsed = parseManifestEntry(manifestEntry);
    manifestInfo = {
      found: true,
      valid: Boolean(parsed.manifest),
      explicitFields,
      ...(parsed.manifest ? { manifest: parsed.manifest } : {}),
      ...(parsed.issues ? { issues: parsed.issues } : {}),
    };
  }

  // Entry HTML: the manifest's entry, else index.html at the root, else the first root HTML file.
  const rootHtml = source.entries
    .filter((entry) => !entry.name.includes('/') && /\.html?$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => (a === 'index.html' ? -1 : b === 'index.html' ? 1 : a.localeCompare(b)));
  const entryPath = manifestInfo.manifest?.entry ?? rootHtml[0];
  const entryEntry = entryPath ? byName.get(entryPath) : undefined;
  const entryHtml = entryEntry ? decode(entryEntry.data) : '';

  const title = cleanText(entryHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]) ?? metaContent(entryHtml, 'og:title');
  const description = metaContent(entryHtml, 'description') ?? metaContent(entryHtml, 'og:description');
  const language = entryHtml.match(/<html[^>]*\blang\s*=\s*["']([^"']+)["']/i)?.[1];

  let sdkReferenced = false;
  let submitScore = false;
  const externalHosts = new Map<string, Set<string>>();
  const blockedAssets: BlockedAsset[] = [];
  const textFiles = source.entries.filter((entry) => TEXT_FILE.test(entry.name) && entry.name !== MANIFEST_FILENAME);
  for (const entry of textFiles) {
    const text = decode(entry.data);
    if (/\bAIGameStation\b/.test(text)) sdkReferenced = true;
    if (/\.submitScore\s*\(|\bsubmitScore\s*\(/.test(text) && /\bAIGameStation\b/.test(text)) submitScore = true;
    for (const match of text.matchAll(/(?:https?:)?\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?/gi)) {
      const host = match[1].toLowerCase();
      if (IGNORED_HOSTS.has(host) || host === 'localhost' || host.endsWith('.localhost')) continue;
      const set = externalHosts.get(host) ?? new Set<string>();
      set.add(entry.name);
      externalHosts.set(host, set);
    }
    if (/\.html?$/i.test(entry.name)) {
      const tags: { tag: BlockedAsset['tag']; pattern: RegExp }[] = [
        { tag: 'script', pattern: /<script\b[^>]*\bsrc\s*=\s*["']\s*((?:https?:)?\/\/[^"'\s>]+)/gi },
        { tag: 'iframe', pattern: /<iframe\b[^>]*\bsrc\s*=\s*["']\s*((?:https?:)?\/\/[^"'\s>]+)/gi },
        { tag: 'link', pattern: /<link\b[^>]*\bhref\s*=\s*["']\s*((?:https?:)?\/\/[^"'\s>]+)/gi },
      ];
      for (const { tag, pattern } of tags) {
        for (const match of text.matchAll(pattern)) {
          const url = match[1];
          const host = hostFromUrl(url);
          if (!host) continue;
          blockedAssets.push({
            file: entry.name,
            tag,
            url,
            host,
            reason: `External ${tag === 'link' ? 'asset' : tag} from ${host} is blocked by the play sandbox (Content-Security-Policy), so it will not load on AI Game Station.`,
          });
        }
      }
    }
  }

  const images: InspectedImage[] = [];
  for (const entry of source.entries) {
    if (!IMAGE_FILE.test(entry.name)) continue;
    const info = imageSize(entry.data);
    const aspect = info ? info.width / info.height : undefined;
    const usableAsCover = Boolean(info && info.width >= 640 && aspect !== undefined && aspect >= 1.5 && aspect <= 1.95 && entry.size <= MAX_COVER_INPUT_BYTES);
    const likely: InspectedImage['likely'] =
      usableAsCover ? 'cover'
        : info && aspect !== undefined && aspect >= 0.85 && aspect <= 1.15 && info.width <= 1024 ? 'icon'
          : 'art';
    images.push({
      path: entry.name,
      format: info?.format ?? 'unknown',
      bytes: entry.size,
      ...(info ? { width: info.width, height: info.height, aspectRatio: Number(aspect!.toFixed(2)) } : {}),
      likely,
      usableAsCover,
    });
  }
  const coverCandidates = images
    .filter((image) => image.usableAsCover)
    .sort((a, b) => Math.abs((a.aspectRatio ?? 0) - 16 / 9) - Math.abs((b.aspectRatio ?? 0) - 16 / 9))
    .map((image) => image.path);

  const largest = [...source.entries]
    .sort((a, b) => b.size - a.size)
    .slice(0, 5)
    .map((entry) => ({ path: entry.name, bytes: entry.size }));

  const missing: InspectResult['missing'] = [];
  const next: string[] = [];

  if (!entryEntry) {
    missing.push({
      item: 'entry',
      required: true,
      hint: `No HTML entry file found at the root (looked for ${entryPath ?? 'index.html'}). Put the game's index.html at the top level of the folder or zip.`,
    });
  }
  if (!manifestInfo.found) {
    missing.push({
      item: 'aigame.json',
      required: false,
      hint: 'No aigame.json in the build. That is fine for a ready-made zip: pass the listing fields as `metadata` to game_upload_build (or use game_publish), which writes aigame.json into the upload for you.',
    });
  } else if (!manifestInfo.valid) {
    missing.push({
      item: 'aigame.json',
      required: true,
      hint: `aigame.json has errors: ${(manifestInfo.issues ?? []).join('; ')}`,
    });
  }

  const manifest = manifestInfo.manifest;
  if (!manifest) {
    if (title) {
      next.push(`Detected title "${title}"${language ? ` (page language: ${language})` : ''}. AI Game Station is English-first: write the listing name and description in English — a translated title is fine — and keep the game itself as it is.`);
    }
    next.push(
      'Before uploading, provide name, description and aiDisclosure as `metadata` (game_upload_build) or as the fields of game_publish. aiDisclosure is mandatory: "how does the game use AI" (e.g. code, art, text, runtime AI). Ask the user if you cannot tell — never invent a disclosure.',
    );
  } else if (manifest.cover && !byName.has(manifest.cover)) {
    next.push(`aigame.json names cover "${manifest.cover}", but no such file is in the build. Add the image, or upload one separately with game_upload_cover.`);
  }

  if (!manifest?.cover) {
    const candidate = coverCandidates[0];
    const suggestion = candidate
      ? `A good candidate already in the build: "${candidate}".`
      : images.length
        ? `Images in the build: ${images.map((image) => `${image.path} (${image.width ?? '?'}x${image.height ?? '?'})`).join(', ')} — none is 16:9 at 1280x720 or larger.`
        : 'The build contains no images.';
    missing.push({
      item: 'cover',
      required: false,
      hint: `No cover image (store card / game page artwork). Recommended: 16:9 PNG/JPEG/WebP at 1280x720 or larger — it is resized to 1280x720 and compressed automatically before upload. ${suggestion}`,
    });
    next.push(
      'Cover: ask the user whether they have a cover image; if not, offer to create one (a screenshot of the running game at 1280x720 works well) and upload it with game_upload_cover (imagePath or imageUrl) or pass coverPath. A cover is optional — without one the platform draws a poster from the title — so never block publishing on it.',
    );
  } else if (manifest.cover) {
    const coverEntry = byName.get(manifest.cover);
    if (coverEntry && coverEntry.size > MAX_COVER_INPUT_BYTES) {
      next.push(`The cover "${manifest.cover}" is ${(coverEntry.size / 1024 / 1024).toFixed(1)} MB; the upload limit is 12 MB. Use a smaller image.`);
    } else if (coverEntry && coverEntry.size > 2 * 1024 * 1024) {
      next.push(`The cover "${manifest.cover}" is ${(coverEntry.size / 1024 / 1024).toFixed(1)} MB — it will be resized to 1280x720 JPEG automatically on upload.`);
    }
  }

  if (!sdkReferenced) {
    next.push(
      'Game Center: the game never mentions window.AIGameStation, so it has no leaderboard yet. If you have the source, call window.AIGameStation.submitScore(score) at game over (feature-detect it); the platform injects the SDK, nothing to bundle. Optional.',
    );
  } else if (!submitScore) {
    next.push('Game Center: the game references window.AIGameStation but never calls submitScore(score). Add it at game over if you can. Optional.');
  }

  for (const blocked of blockedAssets) {
    missing.push({ item: 'blocked-asset', required: false, hint: `${blocked.file}: ${blocked.reason}` });
  }
  if (blockedAssets.length) {
    next.push('The play sandbox (Content-Security-Policy) blocks external scripts, styles and iframes. Bundle those files into the build (or delete the <script> tag) before submitting; the game still runs without them only if it handles the missing library.');
  }
  for (const [host, files] of externalHosts) {
    if (blockedAssets.some((blocked) => blocked.host === host)) continue;
    next.push(`The build references https://${host} (${[...files].join(', ')}). If that is a runtime API call, declare it in metadata.externalDomains; if it is only an optional link, ignore this.`);
  }

  const ready = Boolean(entryEntry && manifestInfo.valid);
  if (ready) next.push('Ready: upload with game_upload_build (projectDir or zipPath) or one-call game_publish, then submit with game_submit_review.');

  return {
    kind: source.kind,
    path: targetPath,
    ...(source.rootPrefix ? { rootPrefix: source.rootPrefix } : {}),
    files: { count: source.entries.length, totalBytes: source.totalBytes, largest },
    entry: { ...(entryPath ? { path: entryPath } : {}), found: Boolean(entryEntry) },
    detected: {
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(language ? { language } : {}),
      gameCenter: { referenced: sdkReferenced, submitScore },
    },
    manifest: manifestInfo,
    images,
    coverCandidates,
    externalHosts: [...externalHosts].map(([host, files]) => ({ host, files: [...files] })),
    blockedAssets,
    missing,
    ready,
    next,
  };
}

/**
 * Inspects a game build — a project folder or a ready-made .zip — without
 * uploading anything: files, entry HTML, detected title/description, images
 * (with dimensions and cover candidates), external hosts, Game Center usage,
 * aigame.json state, and what is still missing.
 */
export async function inspectBuild(targetPath: string): Promise<InspectResult> {
  const absolute = path.resolve(targetPath);
  const stat = await fs.stat(absolute).catch(() => null);
  if (!stat) throw new Error(`Path does not exist: ${targetPath}`);
  const source = stat.isDirectory() ? await loadFolder(absolute) : await loadZip(absolute);
  return inspectLoaded(source, absolute);
}
