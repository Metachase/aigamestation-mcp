import { promises as fs } from 'node:fs';
import path from 'node:path';
import yazl from 'yazl';
import { z } from 'zod';
import { optimiseCover } from './image.js';

export const MANIFEST_FILENAME = 'aigame.json';

/** Directories and files that never belong in a published build. */
export const IGNORED_NAMES = new Set([
  '.git',
  'node_modules',
  '.DS_Store',
  '.env',
  '.env.local',
  '.gitignore',
]);

export const MAX_BUILD_BYTES = 50 * 1024 * 1024;
export const MAX_COVER_BYTES = 2 * 1024 * 1024;
/** Raw images may be much larger than the stored cover: the MCP downscales and re-encodes them first. */
export const MAX_COVER_INPUT_BYTES = 12 * 1024 * 1024;
export const MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
export const MAX_FILES = 2000;

/** Field shapes shared by the manifest and by metadata overrides passed to the tools. */
const fieldShapes = {
  name: z.string().min(1).max(60),
  description: z.string().min(10).max(280),
  entry: z.string().min(1),
  tags: z.array(z.string().min(1).max(24)).max(8),
  ageRating: z.enum(['all', '13+', '16+', '18+']),
  /** How the game uses AI — shown on the game page. */
  aiDisclosure: z.string().min(3).max(280),
  /**
   * Store cover / logo: path inside the project to a PNG, JPEG or WebP image
   * (max 2 MB; 16:9, e.g. 1280x720, looks best). Optional — without one the
   * platform draws a poster from the game name. When set, game_upload_build
   * uploads it along with the build.
   */
  cover: z.string().min(1),
  screenshots: z.array(z.string().min(1)).max(6),
  previewVideo: z.string().min(1),
  /** Origins the game may call at runtime (e.g. its own API). */
  externalDomains: z.array(z.string().min(1)).max(10),
  repositoryUrl: z.string().url(),
  /**
   * AGS Points unlock: price (0-500 P, 0 = free) and free trial length in
   * seconds (30, 60 or 120). Players get the trial before the unlock dialog.
   */
  unlock: z.object({
    price: z.number().int().min(0).max(500),
    freeSeconds: z.union([z.literal(30), z.literal(60), z.literal(120)]),
  }),
};

export const manifestSchema = z.object({
  ...fieldShapes,
  entry: fieldShapes.entry.default('index.html'),
  tags: fieldShapes.tags.default([]),
  ageRating: fieldShapes.ageRating.default('13+'),
  screenshots: fieldShapes.screenshots.default([]),
  externalDomains: fieldShapes.externalDomains.default([]),
  cover: fieldShapes.cover.optional(),
  previewVideo: fieldShapes.previewVideo.optional(),
  repositoryUrl: fieldShapes.repositoryUrl.optional(),
  unlock: z
    .object({
      price: z.number().int().min(0).max(500).default(0),
      freeSeconds: z.union([z.literal(30), z.literal(60), z.literal(120)]).default(60),
    })
    .optional(),
});

/**
 * Metadata an agent passes to game_upload_build / game_publish when the zip
 * has no aigame.json, or to override individual fields. Only the fields that
 * are present are used.
 */
export const manifestOverrideSchema = z.object({
  ...fieldShapes,
  unlock: fieldShapes.unlock.partial().optional(),
}).partial();

export type ManifestOverride = z.infer<typeof manifestOverrideSchema>;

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

  for (const file of [...manifest.screenshots, ...(manifest.previewVideo ? [manifest.previewVideo] : []), ...(manifest.cover ? [manifest.cover] : [])]) {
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

export type CoverFormat = 'png' | 'jpg' | 'webp';

export interface CoverFile {
  buffer: Buffer;
  filename: string;
  mimeType: string;
  format: CoverFormat;
}

/** Sniffs PNG, JPEG or WebP from the first bytes (the extension is not trusted). */
export function coverFormat(buffer: Uint8Array): CoverFormat | undefined {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  const head = Buffer.from(buffer.subarray(0, 12)).toString('latin1');
  if (buffer.length >= 12 && head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp';
  return undefined;
}

/**
 * Reads and validates a cover image from an absolute path: a real PNG, JPEG or
 * WebP file, at most 2 MB.
 */
export async function readCoverFile(filePath: string): Promise<CoverFile> {
  const absolute = path.resolve(filePath);
  const stat = await fs.stat(absolute).catch(() => null);
  if (!stat || !stat.isFile()) {
    throw new ManifestError(`Image not found: ${filePath}`);
  }
  if (stat.size > MAX_COVER_INPUT_BYTES) {
    throw new ManifestError(
      `Cover image is ${(stat.size / 1024 / 1024).toFixed(1)} MB; the upload limit is ${MAX_COVER_INPUT_BYTES / 1024 / 1024} MB. Use a smaller image.`,
    );
  }
  const buffer = await fs.readFile(absolute);
  return coverFromBuffer(buffer, filePath);
}

/**
 * Sniffs, optimises (16:9 centre crop, at most 1280x720, JPEG) and validates a
 * cover. Any normal screenshot can be handed over; what is uploaded is small.
 */
export async function coverFromBuffer(buffer: Buffer, label: string): Promise<CoverFile> {
  if (buffer.length > MAX_COVER_INPUT_BYTES) {
    throw new ManifestError(
      `Cover image is ${(buffer.length / 1024 / 1024).toFixed(1)} MB; the upload limit is ${MAX_COVER_INPUT_BYTES / 1024 / 1024} MB. Use a smaller image.`,
    );
  }
  const format = coverFormat(buffer);
  if (!format) {
    throw new ManifestError(`Cover image must be a PNG, JPEG or WebP file: ${label}`);
  }
  const optimised = optimiseCover(buffer, format);
  if (optimised.buffer.length > MAX_COVER_BYTES) {
    throw new ManifestError(
      `Cover image is ${(optimised.buffer.length / 1024 / 1024).toFixed(1)} MB even after compression; the limit is ${MAX_COVER_BYTES / 1024 / 1024} MB. Use a smaller image.`,
    );
  }
  const mimeType = optimised.format === 'png' ? 'image/png' : optimised.format === 'jpg' ? 'image/jpeg' : 'image/webp';
  return {
    buffer: optimised.buffer,
    filename: `cover.${optimised.format}`,
    mimeType,
    format: optimised.format,
    ...(optimised.note ? { note: optimised.note } : {}),
  };
}

/** Downloads a cover image from an https URL (max 2 MB; the type is sniffed from the bytes). */
export async function fetchCoverFromUrl(url: string): Promise<CoverFile> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ManifestError(`Invalid cover image URL: ${url}`);
  }
  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(isLocal && parsed.protocol === 'http:')) {
    throw new ManifestError('Cover image URL must start with https://');
  }
  let response: Response;
  try {
    response = await fetch(parsed, { signal: AbortSignal.timeout(20_000), redirect: 'follow' });
  } catch (error) {
    throw new ManifestError(`Could not download the cover image: ${(error as Error).message}`);
  }
  if (!response.ok) {
    throw new ManifestError(`Could not download the cover image (HTTP ${response.status}).`);
  }
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > MAX_COVER_INPUT_BYTES) {
    throw new ManifestError(
      `Cover image is ${(declared / 1024 / 1024).toFixed(1)} MB; the upload limit is ${MAX_COVER_INPUT_BYTES / 1024 / 1024} MB. Use a smaller image.`,
    );
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  return coverFromBuffer(buffer, url);
}

/**
 * Reads the cover image named by the manifest's `cover` field, checking that
 * it stays inside the project, is a real PNG/JPEG/WebP and fits the 2 MB limit.
 */
export async function readCover(projectDir: string, manifest: Manifest): Promise<CoverFile | undefined> {
  if (!manifest.cover) return undefined;
  const root = await fs.realpath(path.resolve(projectDir)).catch(() => null);
  if (!root) throw new ManifestError(`Project directory does not exist: ${projectDir}`);
  const absolute = path.resolve(root, manifest.cover);
  if (!absolute.startsWith(root + path.sep)) {
    throw new ManifestError(`Asset path must stay inside the project: ${manifest.cover}`);
  }
  const real = await fs.realpath(absolute).catch(() => null);
  if (!real || !real.startsWith(root + path.sep)) {
    throw new ManifestError(`Cover image not found (or points outside the project): ${manifest.cover}`);
  }
  const stat = await fs.stat(real).catch(() => null);
  if (!stat || !stat.isFile()) {
    throw new ManifestError(`Cover image not found: ${manifest.cover}`);
  }
  return readCoverFile(real);
}

/** Exposed for tests: build a zip from an explicit file list (unused in production). */
