import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManifestError, packProject, readManifest } from '../src/manifest.js';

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
});
