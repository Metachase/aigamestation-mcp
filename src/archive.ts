import { promises as fs } from 'node:fs';
import path from 'node:path';
import { unzipSync, zipSync } from 'fflate';
import {
  IGNORED_NAMES,
  MAX_BUILD_BYTES,
  MAX_FILES,
  MAX_UNCOMPRESSED_BYTES,
  ManifestError,
} from './manifest.js';

/** One file of a build, with its path relative to the build root (forward slashes). */
export interface BuildEntry {
  name: string;
  data: Uint8Array;
  /** Uncompressed size in bytes. */
  size: number;
}

export interface LoadedSource {
  kind: 'folder' | 'zip';
  entries: BuildEntry[];
  /** Folder inside the archive that was stripped (e.g. "shovelcrew/"), or "". */
  rootPrefix: string;
  /** Files left out (junk, ignored directories). */
  skipped: string[];
  totalBytes: number;
}

function isJunkPath(name: string): boolean {
  const segments = name.split('/');
  if (segments[0] === '__MACOSX') return true;
  return segments.some((segment) => IGNORED_NAMES.has(segment));
}

function normalizeEntryName(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\/+/, '');
}

function assertSafeName(name: string): void {
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name) || name.split('/').includes('..')) {
    throw new ManifestError(`Build contains a path that escapes the archive root: ${name}`);
  }
}

function totals(entries: BuildEntry[]): number {
  return entries.reduce((sum, entry) => sum + entry.size, 0);
}

function assertWithinLimits(fileCount: number, totalBytes: number): void {
  if (fileCount > MAX_FILES) {
    throw new ManifestError(`Project has ${fileCount} files; the limit is ${MAX_FILES}.`);
  }
  if (totalBytes > MAX_UNCOMPRESSED_BYTES) {
    throw new ManifestError(
      `Project is ${(totalBytes / 1024 / 1024).toFixed(1)} MB uncompressed; the limit is ${MAX_UNCOMPRESSED_BYTES / 1024 / 1024} MB.`,
    );
  }
}

/** Reads a game project folder into memory (same ignore rules as the packer). */
export async function loadFolder(projectDir: string): Promise<LoadedSource> {
  const root = await fs.realpath(path.resolve(projectDir)).catch(() => null);
  if (!root) throw new ManifestError(`Project directory does not exist: ${projectDir}`);
  const stat = await fs.stat(root).catch(() => null);
  if (!stat || !stat.isDirectory()) throw new ManifestError(`Project directory does not exist: ${projectDir}`);

  const entries: BuildEntry[] = [];
  const skipped: string[] = [];
  async function walk(current: string, prefix: string): Promise<void> {
    const items = await fs.readdir(current, { withFileTypes: true });
    for (const item of items) {
      const relative = prefix ? `${prefix}/${item.name}` : item.name;
      if (IGNORED_NAMES.has(item.name)) {
        skipped.push(relative);
        continue;
      }
      const absolute = path.join(current, item.name);
      if (item.isDirectory()) {
        await walk(absolute, relative);
      } else if (item.isFile()) {
        const real = await fs.realpath(absolute).catch(() => null);
        if (!real || !real.startsWith(root + path.sep)) {
          skipped.push(relative);
          continue;
        }
        const data = await fs.readFile(real);
        entries.push({ name: relative, data, size: data.length });
      }
    }
  }
  await walk(root, '');
  const totalBytes = totals(entries);
  assertWithinLimits(entries.length, totalBytes);
  return { kind: 'folder', entries, rootPrefix: '', skipped, totalBytes };
}

/**
 * Reads a ready-made zip archive into memory. Junk (__MACOSX, node_modules, .git,
 * .env) is dropped, unsafe paths are rejected, and a single wrapping folder
 * (e.g. "my-game/index.html") is detected so the archive root is the game root.
 */
export async function loadZip(zipPath: string): Promise<LoadedSource> {
  const absolute = path.resolve(zipPath);
  const stat = await fs.stat(absolute).catch(() => null);
  if (!stat || !stat.isFile()) throw new ManifestError(`Zip file does not exist: ${zipPath}`);
  if (stat.size > MAX_BUILD_BYTES) {
    throw new ManifestError(
      `Build is ${(stat.size / 1024 / 1024).toFixed(1)} MB; the limit is ${MAX_BUILD_BYTES / 1024 / 1024} MB.`,
    );
  }
  const raw = new Uint8Array(await fs.readFile(absolute));
  if (raw.length < 4 || raw[0] !== 0x50 || raw[1] !== 0x4b) {
    throw new ManifestError(`Not a zip archive: ${zipPath}`);
  }

  let count = 0;
  let total = 0;
  let unpacked: Record<string, Uint8Array>;
  try {
    unpacked = unzipSync(raw, {
      filter: (file) => {
        if (file.name.endsWith('/')) return false;
        const name = normalizeEntryName(file.name);
        if (isJunkPath(name) || name === '') return false;
        count += 1;
        if (count > MAX_FILES) {
          throw new ManifestError(`Archive has more than ${MAX_FILES} files; the limit is ${MAX_FILES}.`);
        }
        total += file.originalSize ?? 0;
        if (total > MAX_UNCOMPRESSED_BYTES) {
          throw new ManifestError(
            `Archive is ${(total / 1024 / 1024).toFixed(1)} MB uncompressed; the limit is ${MAX_UNCOMPRESSED_BYTES / 1024 / 1024} MB.`,
          );
        }
        return true;
      },
    });
  } catch (error) {
    if (error instanceof ManifestError) throw error;
    throw new ManifestError(`Build is not a readable zip archive: ${(error as Error).message}`);
  }

  let entries: BuildEntry[] = Object.entries(unpacked).map(([rawName, data]) => {
    const name = normalizeEntryName(rawName);
    assertSafeName(name);
    return { name, data, size: data.length };
  });
  if (entries.length === 0) throw new ManifestError('The zip archive is empty.');

  // A single wrapping folder is common when people zip a project directory.
  let rootPrefix = '';
  const hasRootHtml = entries.some((entry) => !entry.name.includes('/') && /\.html?$/i.test(entry.name));
  if (!hasRootHtml) {
    const firstSegments = new Set(entries.map((entry) => entry.name.split('/')[0]));
    if (firstSegments.size === 1) {
      const only = [...firstSegments][0];
      const inside = entries.filter((entry) => entry.name.startsWith(`${only}/`));
      if (inside.length === entries.length && inside.some((entry) => /\.html?$/i.test(entry.name))) {
        rootPrefix = `${only}/`;
        entries = entries.map((entry) => ({ ...entry, name: entry.name.slice(rootPrefix.length) }));
      }
    }
  }

  // Duplicate names cannot happen in a zip, but after stripping a prefix check anyway.
  const seen = new Set<string>();
  entries = entries.filter((entry) => {
    if (seen.has(entry.name)) return false;
    seen.add(entry.name);
    return true;
  });

  const totalBytes = totals(entries);
  assertWithinLimits(entries.length, totalBytes);
  return { kind: 'zip', entries, rootPrefix, skipped: [], totalBytes };
}

/** Zips build entries (plus optional extra files, which replace entries of the same name). */
export async function repackZip(
  entries: BuildEntry[],
  extra: Record<string, Uint8Array> = {},
): Promise<Buffer> {
  const files: Record<string, Uint8Array> = {};
  for (const entry of entries) files[entry.name] = entry.data;
  for (const [name, data] of Object.entries(extra)) files[name] = data;
  const zipped = zipSync(files, { level: 6 });
  if (zipped.length > MAX_BUILD_BYTES) {
    throw new ManifestError(
      `Build is ${(zipped.length / 1024 / 1024).toFixed(1)} MB; the limit is ${MAX_BUILD_BYTES / 1024 / 1024} MB.`,
    );
  }
  return Buffer.from(zipped);
}
