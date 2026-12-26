import { promises as fs } from 'node:fs';
import path from 'node:path';
import yazl from 'yazl';
import { z } from 'zod';

export const MANIFEST_FILENAME = 'aigame.json';

/** Directories and files that never belong in a published build. */
const IGNORED_NAMES = new Set([
  '.git',
  'node_modules',
  '.DS_Store',
  '.env',
  '.env.local',
  '.gitignore',
]);

export const MAX_BUILD_BYTES = 50 * 1024 * 1024;
export const MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
export const MAX_FILES = 2000;

export const manifestSchema = z.object({
  name: z.string().min(1).max(60),
  description: z.string().min(10).max(280),
  entry: z.string().min(1).default('index.html'),
  tags: z.array(z.string().min(1).max(24)).max(8).default([]),
  ageRating: z.enum(['all', '13+', '16+', '18+']).default('13+'),
  /** How the game uses AI — shown on the game page. */
  aiDisclosure: z.string().min(3).max(280),
  screenshots: z.array(z.string().min(1)).max(6).default([]),
  previewVideo: z.string().min(1).optional(),
  /** Origins the game may call at runtime (e.g. its own API). */
  externalDomains: z.array(z.string().min(1)).max(10).default([]),
  repositoryUrl: z.string().url().optional(),
  /**
   * AGS Points unlock: price (0-500 P, 0 = free) and free trial length in
   * seconds (30, 60 or 120). Players get the trial before the unlock dialog.
   */
  unlock: z
    .object({
      price: z.number().int().min(0).max(500).default(0),
      freeSeconds: z.union([z.literal(30), z.literal(60), z.literal(120)]).default(60),
    })
    .optional(),
});

export type Manifest = z.infer<typeof manifestSchema>;

export interface PackResult {
  manifest: Manifest;
  zip: Buffer;
  fileCount: number;
  totalBytes: number;
}

export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestError';
  }
}

export async function readManifest(projectDir: string): Promise<Manifest> {
  const manifestPath = path.join(projectDir, MANIFEST_FILENAME);
  let raw: string;
  try {
    raw = await fs.readFile(manifestPath, 'utf8');
  } catch {
    throw new ManifestError(
      `No ${MANIFEST_FILENAME} found in ${projectDir}. Create one at the root of the game project (see docs: aigame.json reference).`,
    );
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new ManifestError(
      `Invalid JSON in ${MANIFEST_FILENAME}: ${(error as Error).message}`,
    );
  }

  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new ManifestError(`Invalid ${MANIFEST_FILENAME}: ${issues}`);
  }
  return parsed.data;
}

async function collectFiles(
  root: string,
  current: string,
  out: string[],
): Promise<void> {
  const entries = await fs.readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_NAMES.has(entry.name)) continue;
    const absolute = path.join(current, entry.name);
    if (entry.isDirectory()) {
      await collectFiles(root, absolute, out);
    } else if (entry.isFile()) {
      out.push(path.relative(root, absolute).split(path.sep).join('/'));
    }
  }
}

/**
 * Validate the manifest, make sure the entry file exists, and zip the project
 * directory into an in-memory buffer ready for upload.
 */
export async function packProject(projectDir: string): Promise<PackResult> {
  const root = await fs.realpath(path.resolve(projectDir)).catch(() => null);
  if (!root) {
    throw new ManifestError(`Project directory does not exist: ${projectDir}`);
  }
  const stat = await fs.stat(root).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    throw new ManifestError(`Project directory does not exist: ${projectDir}`);
  }

  const manifest = await readManifest(root);

  const entryPath = path.resolve(root, manifest.entry);
  if (!entryPath.startsWith(root + path.sep)) {
    throw new ManifestError(`entry must be a relative path inside the project: ${manifest.entry}`);
  }
  const entryReal = await fs.realpath(entryPath).catch(() => null);
  if (!entryReal || !entryReal.startsWith(root + path.sep)) {
    throw new ManifestError(`entry file not found (or points outside the project): ${manifest.entry}`);
  }
  const entryStat = await fs.stat(entryReal).catch(() => null);
  if (!entryStat || !entryStat.isFile()) {
    throw new ManifestError(`entry file not found: ${manifest.entry}`);
  }

  for (const file of [...manifest.screenshots, ...(manifest.previewVideo ? [manifest.previewVideo] : [])]) {
    const absolute = path.resolve(root, file);
    if (!absolute.startsWith(root + path.sep)) {
      throw new ManifestError(`Asset path must stay inside the project: ${file}`);
    }
    const assetReal = await fs.realpath(absolute).catch(() => null);
    if (!assetReal || !assetReal.startsWith(root + path.sep)) {
      throw new ManifestError(`Asset listed in ${MANIFEST_FILENAME} not found (or points outside the project): ${file}`);
    }
    const assetStat = await fs.stat(assetReal).catch(() => null);
    if (!assetStat || !assetStat.isFile()) {
      throw new ManifestError(`Asset listed in ${MANIFEST_FILENAME} not found: ${file}`);
    }
  }

  const files: string[] = [];
  await collectFiles(root, root, files);
  if (files.length === 0) {
    throw new ManifestError('Project directory is empty.');
  }
  if (files.length > MAX_FILES) {
    throw new ManifestError(`Project has ${files.length} files; the limit is ${MAX_FILES}.`);
  }
  let totalBytes = 0;
  for (const file of files) {
    totalBytes += (await fs.stat(path.join(root, file))).size;
  }
  if (totalBytes > MAX_UNCOMPRESSED_BYTES) {
    throw new ManifestError(
      `Project is ${(totalBytes / 1024 / 1024).toFixed(1)} MB uncompressed; the limit is ${MAX_UNCOMPRESSED_BYTES / 1024 / 1024} MB.`,
    );
  }

  const zip = await new Promise<Buffer>((resolve, reject) => {
    const zipFile = new yazl.ZipFile();
    const chunks: Buffer[] = [];
    zipFile.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
    zipFile.outputStream.on('error', reject);
    zipFile.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    for (const file of files) {
      const absolute = path.join(root, file);
      zipFile.addFile(absolute, file, { compress: true });
    }
    zipFile.end();
  });

  if (zip.length > MAX_BUILD_BYTES) {
    throw new ManifestError(
      `Build is ${(zip.length / 1024 / 1024).toFixed(1)} MB; the limit is ${MAX_BUILD_BYTES / 1024 / 1024} MB.`,
    );
  }

  return { manifest, zip, fileCount: files.length, totalBytes };
}

/** Exposed for tests: build a zip from an explicit file list (unused in production). */
