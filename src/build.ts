import path from 'node:path';
import { loadFolder, loadZip, repackZip, type BuildEntry, type LoadedSource } from './archive.js';
import { optimiseScreenshot } from './image.js';
import {
  MANIFEST_FILENAME,
  MAX_COVER_INPUT_BYTES,
  ManifestError,
  coverFromBuffer,
  fetchCoverFromUrl,
  manifestOverrideSchema,
  manifestSchema,
  readCoverFile,
  type CoverFile,
  type Manifest,
  type ManifestOverride,
} from './manifest.js';

export interface PrepareInput {
  /** Folder containing the game (aigame.json optional when metadata is given). */
  projectDir?: string;
  /** Ready-made zip of the game (aigame.json optional when metadata is given). */
  zipPath?: string;
  /** Listing/metadata fields; override aigame.json when present, or replace it when absent. */
  metadata?: ManifestOverride;
  /**
   * Fallback listing fields used only where neither aigame.json nor metadata
   * provides a value — the existing game's listing when publishing an update,
   * so a zip without aigame.json needs no metadata repeated.
   */
  defaults?: ManifestOverride;
  /** Cover image on disk (PNG/JPEG/WebP, max 2 MB) — may live outside the build. */
  coverPath?: string;
  /** Cover image URL (https, max 2 MB) to download and upload with the build. */
  coverUrl?: string;
}

export interface PreparedBuild {
  manifest: Manifest;
  /** Manifest keys that came from the user/agent (aigame.json or metadata), not from defaults. */
  explicitFields: string[];
  zip: Buffer;
  fileCount: number;
  totalBytes: number;
  sourceKind: 'folder' | 'zip';
  rootPrefix?: string;
  skipped: string[];
  cover?: CoverFile;
  coverFrom: 'path' | 'url' | 'manifest' | null;
  /** Human-readable notes, e.g. that a wrapping folder inside a zip was stripped. */
  notes: string[];
}

function isInsideRoot(relative: string): boolean {
  if (!relative || relative.startsWith('/') || /^[a-zA-Z]:/.test(relative)) return false;
  const normalized = path.posix.normalize(relative.replace(/\\/g, '/'));
  return normalized !== '..' && !normalized.startsWith('../') && normalized !== '.';
}

async function coverFromEntry(entry: BuildEntry, label: string): Promise<CoverFile> {
  if (entry.size > MAX_COVER_INPUT_BYTES) {
    throw new ManifestError(
      `Cover image is ${(entry.size / 1024 / 1024).toFixed(1)} MB; the upload limit is ${MAX_COVER_INPUT_BYTES / 1024 / 1024} MB. Use a smaller image.`,
    );
  }
  return coverFromBuffer(Buffer.from(entry.data), label);
}

/**
 * Prepares a build for upload from either a project folder or a ready-made zip.
 * `metadata` fills in (or overrides) the listing fields of aigame.json, so a
 * zip without aigame.json can be published in one step. The uploaded archive
 * always carries the final aigame.json, and the cover is resolved from
 * coverPath, coverUrl, or the manifest's `cover` file inside the build.
 */
export async function prepareBuild(input: PrepareInput): Promise<PreparedBuild> {
  if (Boolean(input.projectDir) === Boolean(input.zipPath)) {
    throw new ManifestError('Pass exactly one of projectDir (a game folder) or zipPath (a ready-made .zip).');
  }
  const target = (input.zipPath ?? input.projectDir)!;
  const source: LoadedSource = input.zipPath ? await loadZip(target) : await loadFolder(target);
  const byName = new Map(source.entries.map((entry) => [entry.name, entry]));
  const notes: string[] = [];
  if (source.rootPrefix) {
    notes.push(`The zip has a single top-level folder "${source.rootPrefix}"; it was stripped so the game files sit at the archive root.`);
  }

  let override: ManifestOverride = {};
  if (input.metadata) {
    const parsed = manifestOverrideSchema.safeParse(input.metadata);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
      throw new ManifestError(`Invalid metadata: ${issues}`);
    }
    override = parsed.data;
  }

  let rawManifest: Record<string, unknown> | undefined;
  const manifestEntry = byName.get(MANIFEST_FILENAME);
  if (manifestEntry) {
    try {
      const parsedJson: unknown = JSON.parse(Buffer.from(manifestEntry.data).toString('utf8'));
      if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
        throw new Error('expected a JSON object');
      }
      rawManifest = parsedJson as Record<string, unknown>;
    } catch (error) {
      throw new ManifestError(`Invalid JSON in ${MANIFEST_FILENAME}: ${(error as Error).message}`);
    }
  }

  let defaults: ManifestOverride = {};
  if (input.defaults) {
    const parsedDefaults = manifestOverrideSchema.safeParse(input.defaults);
    if (parsedDefaults.success) defaults = parsedDefaults.data;
  }

  if (!rawManifest && Object.keys(override).length === 0 && Object.keys(defaults).length === 0) {
    throw new ManifestError(
      `The build has no ${MANIFEST_FILENAME} and no metadata was passed. Call game_inspect_build on "${target}" to see what was detected, then pass metadata (name, description, aiDisclosure, ...) to game_upload_build, or create the zip with aigame.json inside.`,
    );
  }

  // Precedence: defaults (existing game) < aigame.json in the build < metadata.
  const merged: Record<string, unknown> = {};
  const apply = (source: ManifestOverride | Record<string, unknown>, onlyMissing: boolean) => {
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined) continue;
      if (key === 'unlock') {
        const base = (merged.unlock && typeof merged.unlock === 'object' ? merged.unlock : {}) as Record<string, unknown>;
        merged.unlock = { ...base, ...(value as Record<string, unknown>) };
      } else if (onlyMissing && merged[key] !== undefined) {
        continue;
      } else {
        merged[key] = value;
      }
    }
  };
  apply(defaults, true);
  apply(rawManifest ?? {}, false);
  apply(override, false);
  const parsed = manifestSchema.safeParse(merged);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
    throw new ManifestError(`Invalid ${MANIFEST_FILENAME}: ${issues}`);
  }
  const manifest = parsed.data;

  const explicitFields = new Set<string>([...Object.keys(rawManifest ?? {}), ...Object.keys(override)]);
  for (const key of Object.keys(override)) {
    if (override[key as keyof ManifestOverride] !== undefined) explicitFields.add(key);
  }

  const entryEntry = byName.get(path.posix.normalize(manifest.entry.replace(/\\/g, '/')));
  if (!isInsideRoot(manifest.entry)) {
    throw new ManifestError(`entry must be a relative path inside the build: ${manifest.entry}`);
  }
  if (!entryEntry) {
    const htmlFiles = source.entries.filter((entry) => /\.html?$/i.test(entry.name)).map((entry) => entry.name);
    throw new ManifestError(
      `entry file not found: ${manifest.entry}${htmlFiles.length ? ` (HTML files in the build: ${htmlFiles.slice(0, 5).join(', ')})` : ' (the build has no HTML files)'}`,
    );
  }

  for (const file of [...manifest.screenshots, manifest.previewVideo ?? '', manifest.cover ?? ''].filter(Boolean)) {
    if (!isInsideRoot(file)) throw new ManifestError(`Asset path must stay inside the build: ${file}`);
    if (!byName.has(path.posix.normalize(file.replace(/\\/g, '/')))) {
      throw new ManifestError(`Asset listed in ${MANIFEST_FILENAME} not found: ${file}`);
    }
  }

  let cover: CoverFile | undefined;
  let coverFrom: PreparedBuild['coverFrom'] = null;
  if (input.coverPath) {
    cover = await readCoverFile(input.coverPath);
    coverFrom = 'path';
  } else if (input.coverUrl) {
    cover = await fetchCoverFromUrl(input.coverUrl);
    coverFrom = 'url';
  } else if (manifest.cover) {
    cover = await coverFromEntry(byName.get(path.posix.normalize(manifest.cover.replace(/\\/g, '/')))!, manifest.cover);
    coverFrom = 'manifest';
  }

  // Declared screenshots ride inside the build. Shrink oversized ones so the
  // zip (and the play page) stay light; a re-encoded image is renamed to .jpg
  // and the manifest follows.
  const screenshots = [...manifest.screenshots];
  let screenshotsSaved = 0;
  for (let i = 0; i < screenshots.length; i++) {
    const name = screenshots[i];
    const entry = byName.get(path.posix.normalize(name.replace(/\\/g, '/')));
    if (!entry) continue;
    const optimised = optimiseScreenshot(Buffer.from(entry.data));
    if (!optimised) continue;
    const oldSize = entry.size;
    const ext = path.posix.extname(name);
    const target = `${name.slice(0, name.length - ext.length)}.${optimised.format}`;
    if (target !== name) {
      if (byName.has(target)) continue;
      byName.delete(name);
      entry.name = target;
      byName.set(target, entry);
    }
    entry.data = optimised.buffer;
    entry.size = optimised.buffer.length;
    screenshots[i] = target;
    screenshotsSaved += Math.max(0, oldSize - optimised.buffer.length);
  }
  if (screenshotsSaved > 0) {
    manifest.screenshots = screenshots;
    notes.push(
      `Screenshots were resized to at most 1280px wide as JPEG, making the zip ${(screenshotsSaved / 1024 / 1024).toFixed(1)} MB smaller.`,
    );
  }

  const zip = await repackZip(source.entries, {
    [MANIFEST_FILENAME]: Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'),
  });

  return {
    manifest,
    explicitFields: [...explicitFields],
    zip,
    fileCount: source.entries.length + (manifestEntry ? 0 : 1),
    totalBytes: source.totalBytes,
    sourceKind: source.kind,
    ...(source.rootPrefix ? { rootPrefix: source.rootPrefix } : {}),
    skipped: source.skipped,
    ...(cover ? { cover } : {}),
    coverFrom,
    notes,
  };
}
