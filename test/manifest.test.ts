import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import { ManifestError, MAX_COVER_INPUT_BYTES, coverFormat, packProject, readCover, readManifest } from '../src/manifest.js';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

const VALID = {
  name: 'Lantern Bearer',
  description: 'A tiny AI dungeon where a lantern writes the story.',
  entry: 'index.html',
  aiDisclosure: 'Uses an LLM to narrate rooms.',
};

describe('manifest', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aigame-manifest-'));
    await fs.writeFile(path.join(dir, 'index.html'), '<!doctype html><title>x</title>');
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function writeManifest(value: unknown) {
    await fs.writeFile(path.join(dir, 'aigame.json'), JSON.stringify(value));
  }

  it('fills defaults for optional fields', async () => {
    await writeManifest(VALID);
    const manifest = await readManifest(dir);
    expect(manifest).toMatchObject({ entry: 'index.html', tags: [], ageRating: '13+', screenshots: [] });
  });

  it('explains when aigame.json is missing', async () => {
    await expect(readManifest(dir)).rejects.toThrow(/No aigame\.json found/);
  });

  it('reports invalid JSON', async () => {
    await fs.writeFile(path.join(dir, 'aigame.json'), '{nope');
    await expect(readManifest(dir)).rejects.toThrow(/Invalid JSON/);
  });

  it('lists every invalid field with its path', async () => {
    await writeManifest({ ...VALID, name: '', description: 'short', ageRating: '99+' });
    await expect(readManifest(dir)).rejects.toThrow(/name:.*description:.*ageRating:/s);
  });

  it('rejects an entry file that does not exist', async () => {
    await writeManifest({ ...VALID, entry: 'game.html' });
    await expect(packProject(dir)).rejects.toThrow(/entry file not found/);
  });

  it('rejects an entry that escapes the project directory', async () => {
    await writeManifest({ ...VALID, entry: '../outside.html' });
    await expect(packProject(dir)).rejects.toThrow(/relative path inside the project/);
  });

  it('rejects missing screenshots', async () => {
    await writeManifest({ ...VALID, screenshots: ['shot.png'] });
    await expect(packProject(dir)).rejects.toThrow(/Asset listed in aigame\.json not found/);
  });

  it('zips the project and skips node_modules, .git, .env and .DS_Store', async () => {
    await writeManifest(VALID);
    await fs.mkdir(path.join(dir, 'assets'), { recursive: true });
    await fs.writeFile(path.join(dir, 'assets', 'app.js'), 'console.log(1)');
    await fs.mkdir(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
    await fs.writeFile(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'big');
    await fs.mkdir(path.join(dir, '.git'), { recursive: true });
    await fs.writeFile(path.join(dir, '.git', 'HEAD'), 'ref');
    await fs.writeFile(path.join(dir, '.env'), 'SECRET=1');
    await fs.writeFile(path.join(dir, '.DS_Store'), 'x');

    const packed = await packProject(dir);
    expect(packed.fileCount).toBe(3); // aigame.json, index.html, assets/app.js
    expect(packed.zip.subarray(0, 2).toString()).toBe('PK');
    const zipText = packed.zip.toString('latin1');
    expect(zipText).toContain('index.html');
    expect(zipText).toContain('assets/app.js');
    expect(zipText).not.toContain('node_modules');
    expect(zipText).not.toContain('.env');
  });

  it('rejects an entry that is a symlink pointing outside the project', async () => {
    await writeManifest(VALID);
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'aigame-outside-'));
    try {
      await fs.writeFile(path.join(outside, 'secret.html'), '<h1>outside</h1>');
      await fs.rm(path.join(dir, 'index.html'));
      await fs.symlink(path.join(outside, 'secret.html'), path.join(dir, 'index.html'));
      await expect(packProject(dir)).rejects.toThrow(/entry file not found \(or points outside the project\)/);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects a screenshot that is a symlink pointing outside the project', async () => {
    await writeManifest({ ...VALID, screenshots: ['shot.png'] });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'aigame-outside-'));
    try {
      await fs.writeFile(path.join(outside, 'secret.png'), 'png');
      await fs.symlink(path.join(outside, 'secret.png'), path.join(dir, 'shot.png'));
      await expect(packProject(dir)).rejects.toThrow(/points outside the project/);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects a directory that does not exist', async () => {
    await expect(packProject(path.join(dir, 'nope'))).rejects.toBeInstanceOf(ManifestError);
  });

  describe('cover image', () => {
    it('is optional', async () => {
      await writeManifest(VALID);
      const manifest = await readManifest(dir);
      expect(manifest.cover).toBeUndefined();
      expect(await readCover(dir, manifest)).toBeUndefined();
    });

    it('reads a PNG cover listed in aigame.json', async () => {
      await fs.mkdir(path.join(dir, 'art'));
      await fs.writeFile(path.join(dir, 'art', 'cover.png'), PNG_BYTES);
      await writeManifest({ ...VALID, cover: 'art/cover.png' });
      const manifest = await readManifest(dir);
      const cover = await readCover(dir, manifest);
      expect(cover).toMatchObject({ format: 'png', mimeType: 'image/png', filename: 'cover.png' });
      expect(cover?.buffer.equals(PNG_BYTES)).toBe(true);
    });

    it('resizes a large non-16:9 cover to a 1280x720 JPEG before upload', async () => {
      // A 1920x1080 PNG with a 4:3-ish crop: stored as a 16:9 JPEG well under 2 MB.
      const png = new PNG({ width: 1920, height: 1440 });
      for (let y = 0; y < png.height; y++) {
        for (let x = 0; x < png.width; x++) {
          const i = (y * png.width + x) * 4;
          png.data[i] = (x * 7 + y * 3) % 256;
          png.data[i + 1] = (x * 3) % 256;
          png.data[i + 2] = (y * 5) % 256;
          png.data[i + 3] = 255;
        }
      }
      const pngBytes = PNG.sync.write(png);
      await fs.writeFile(path.join(dir, 'big.png'), pngBytes);
      await writeManifest({ ...VALID, cover: 'big.png' });
      const cover = await readCover(dir, await readManifest(dir));
      expect(cover).toBeDefined();
      expect(cover!.format).toBe('jpg');
      expect(cover!.mimeType).toBe('image/jpeg');
      expect(cover!.filename).toBe('cover.jpg');
      expect(cover!.buffer.length).toBeLessThan(2 * 1024 * 1024);
      expect(cover!.buffer.length).toBeLessThan(pngBytes.length);
      const decoded = jpeg.decode(cover!.buffer);
      expect([decoded.width, decoded.height]).toEqual([1280, 720]);
    });

    it('sniffs PNG, JPEG and WebP and rejects anything else', () => {
      expect(coverFormat(PNG_BYTES)).toBe('png');
      expect(coverFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpg');
      expect(coverFormat(Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1'))).toBe('webp');
      expect(coverFormat(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeUndefined();
      expect(coverFormat(Buffer.from('GIF89a'))).toBeUndefined();
    });

    it('rejects a cover that is missing, not an image, too large or outside the project', async () => {
      await writeManifest({ ...VALID, cover: 'art/missing.png' });
      await expect(packProject(dir)).rejects.toThrow(/Asset listed in aigame\.json not found/);

      await fs.writeFile(path.join(dir, 'art.svg'), '<svg/>');
      await writeManifest({ ...VALID, cover: 'art.svg' });
      await expect(readCover(dir, await readManifest(dir))).rejects.toThrow(/must be a PNG, JPEG or WebP/);

      const big = Buffer.alloc(MAX_COVER_INPUT_BYTES + 1);
      PNG_BYTES.copy(big);
      await fs.writeFile(path.join(dir, 'big.png'), big);
      await writeManifest({ ...VALID, cover: 'big.png' });
      await expect(readCover(dir, await readManifest(dir))).rejects.toThrow(/upload limit is 12 MB/);

      const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'aigame-outside-'));
      try {
        await fs.writeFile(path.join(outside, 'secret.png'), PNG_BYTES);
        await writeManifest({ ...VALID, cover: '../secret.png' });
        await expect(packProject(dir)).rejects.toThrow(/Asset path must stay inside the project/);
      } finally {
        await fs.rm(outside, { recursive: true, force: true });
      }
    });
  });
});
