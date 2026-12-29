import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, unzipSync, strToU8 } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inspectBuild } from '../src/inspect.js';
import { prepareBuild } from '../src/build.js';
import { imageSize } from '../src/images.js';
import { PNG } from 'pngjs';

/** Minimal PNG: signature + IHDR chunk with the given width/height (enough for size sniffing). */
function png(width: number, height: number): Uint8Array {
  const buffer = new Uint8Array(33);
  buffer.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(buffer.buffer);
  view.setUint32(8, 13);
  buffer.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  view.setUint32(16, width);
  view.setUint32(20, height);
  return buffer;
}

function gif(width: number, height: number): Uint8Array {
  const buffer = new Uint8Array(10);
  buffer.set(Buffer.from('GIF89a'), 0);
  const view = new DataView(buffer.buffer);
  view.setUint16(6, width, true);
  view.setUint16(8, height, true);
  return buffer;
}

const HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>地心铲铲队</title>
<meta name="description" content="弹射采矿小游戏">
<script src="//s1.hdslb.com/bfs/seed/toy/app/sdk/toy-sdk.js"></script>
</head><body><canvas id="game"></canvas>
<script src="./assets/game.js"></script></body></html>`;

const GAME_JS = `function over(s){ if (window.AIGameStation && window.AIGameStation.available) window.AIGameStation.submitScore(s); }`;

describe('imageSize', () => {
  it('reads PNG and GIF dimensions', () => {
    expect(imageSize(png(1280, 720))).toEqual({ format: 'png', width: 1280, height: 720 });
    expect(imageSize(gif(176, 176))).toEqual({ format: 'gif', width: 176, height: 176 });
    expect(imageSize(Buffer.from('not an image at all'))).toBeUndefined();
  });
});

describe('inspectBuild + prepareBuild on a ready-made zip', () => {
  let dir: string;
  let zipPath: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aigame-inspect-'));
    zipPath = path.join(dir, 'shovelcrew.zip');
    // Wrapped in a single folder, like a zip made by zipping the project directory.
    const zip = zipSync({
      'shovelcrew/index.html': strToU8(HTML),
      'shovelcrew/assets/game.js': strToU8(GAME_JS),
      'shovelcrew/assets/cover.png': png(1280, 720),
      'shovelcrew/assets/pilot.png': png(176, 176),
      'shovelcrew/assets/scene.png': png(971, 1619),
      '__MACOSX/._index.html': strToU8('junk'),
      'shovelcrew/node_modules/x/index.js': strToU8('ignored'),
    });
    await fs.writeFile(zipPath, zip);
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('reads the zip without a manifest and reports what is missing', async () => {
    const result = await inspectBuild(zipPath);
    expect(result.kind).toBe('zip');
    expect(result.rootPrefix).toBe('shovelcrew/');
    expect(result.entry).toEqual({ path: 'index.html', found: true });
    expect(result.detected.title).toBe('地心铲铲队');
    expect(result.detected.description).toBe('弹射采矿小游戏');
    expect(result.detected.language).toBe('zh-CN');
    expect(result.detected.gameCenter).toEqual({ referenced: true, submitScore: true });
    expect(result.manifest.found).toBe(false);
    expect(result.files.count).toBe(5); // junk and node_modules dropped
    expect(result.coverCandidates).toEqual(['assets/cover.png']);
    expect(result.images.find((image) => image.path === 'assets/scene.png')).toMatchObject({ width: 971, height: 1619, likely: 'art' });
    expect(result.images.find((image) => image.path === 'assets/pilot.png')).toMatchObject({ width: 176, height: 176, likely: 'icon' });
    expect(result.blockedAssets).toEqual([
      expect.objectContaining({ file: 'index.html', tag: 'script', host: 's1.hdslb.com' }),
    ]);
    expect(result.externalHosts.map((entry) => entry.host)).toContain('s1.hdslb.com');
    expect(result.missing.map((item) => item.item)).toEqual(expect.arrayContaining(['aigame.json', 'cover', 'blocked-asset']));
    expect(result.ready).toBe(false);
    const next = result.next.join('\n');
    expect(next).toMatch(/English/);
    expect(next).toMatch(/aiDisclosure/);
    expect(next).toMatch(/cover image/i);
    expect(next).toMatch(/Content-Security-Policy|blocked/i);
  });

  it('prepares a zip without aigame.json from metadata and writes aigame.json into the upload', async () => {
    const prepared = await prepareBuild({
      zipPath,
      metadata: {
        name: 'Shovel Crew',
        description: 'Elastic mining: bounce your shovel off the mine walls toward the core.',
        aiDisclosure: 'Code, art and text were created with AI tools.',
        tags: ['arcade', 'mining'],
        ageRating: 'all',
        cover: 'assets/cover.png',
      },
    });
    expect(prepared.manifest).toMatchObject({ name: 'Shovel Crew', entry: 'index.html', cover: 'assets/cover.png' });
    expect(prepared.rootPrefix).toBe('shovelcrew/');
    expect(prepared.cover).toMatchObject({ format: 'png', filename: 'cover.png' });
    expect(prepared.coverFrom).toBe('manifest');
    expect(prepared.explicitFields).toEqual(expect.arrayContaining(['name', 'description', 'aiDisclosure', 'cover']));
    expect(prepared.notes[0]).toMatch(/shovelcrew\//);

    const inside = unzipSync(new Uint8Array(prepared.zip));
    expect(Object.keys(inside)).toEqual(expect.arrayContaining(['index.html', 'aigame.json', 'assets/game.js', 'assets/cover.png']));
    expect(Object.keys(inside).some((name) => name.startsWith('shovelcrew/'))).toBe(false);
    const manifest = JSON.parse(Buffer.from(inside['aigame.json']).toString('utf8'));
    expect(manifest).toMatchObject({ name: 'Shovel Crew', description: expect.stringContaining('Elastic mining'), aiDisclosure: expect.any(String) });
  });

  it('explains what to do when a zip has no aigame.json and no metadata', async () => {
    await expect(prepareBuild({ zipPath })).rejects.toThrow(/no aigame\.json.*game_inspect_build/s);
  });

  it('requires the mandatory fields when there is no aigame.json', async () => {
    await expect(prepareBuild({ zipPath, metadata: { name: 'Shovel Crew' } })).rejects.toThrow(/description.*aiDisclosure/s);
  });

  it('uploads a cover passed separately with coverPath (outside the build)', async () => {
    const coverPath = path.join(dir, 'my-cover.png');
    await fs.writeFile(coverPath, png(1280, 720));
    const prepared = await prepareBuild({
      zipPath,
      metadata: { name: 'Shovel Crew', description: 'Elastic mining game with a cover passed separately.', aiDisclosure: 'Made with AI.' },
      coverPath,
    });
    expect(prepared.coverFrom).toBe('path');
    expect(prepared.cover?.format).toBe('png');
  });

  it('resizes oversized screenshots inside the build and updates the manifest', async () => {
    const shot = new PNG({ width: 1600, height: 1000 });
    for (let y = 0; y < shot.height; y++) {
      for (let x = 0; x < shot.width; x++) {
        const i = (y * shot.width + x) * 4;
        shot.data[i] = (x * 11 + y * 3) % 256;
        shot.data[i + 1] = (x * 5) % 256;
        shot.data[i + 2] = (y * 9) % 256;
        shot.data[i + 3] = 255;
      }
    }
    const shotBytes = PNG.sync.write(shot);
    const screenshotZip = path.join(dir, 'with-shot.zip');
    await fs.writeFile(
      screenshotZip,
      zipSync({
        'index.html': strToU8(HTML),
        'assets/shot.png': new Uint8Array(shotBytes),
        'aigame.json': strToU8(
          JSON.stringify({
            name: 'Shovel Crew',
            description: 'Elastic mining game with one oversized screenshot.',
            entry: 'index.html',
            aiDisclosure: 'Made with AI.',
            screenshots: ['assets/shot.png'],
          }),
        ),
      }),
    );
    const prepared = await prepareBuild({ zipPath: screenshotZip });
    expect(prepared.manifest.screenshots).toEqual(['assets/shot.jpg']);
    expect(prepared.notes.join('\n')).toMatch(/Screenshots were resized/);
    const inside = unzipSync(new Uint8Array(prepared.zip));
    expect(inside['assets/shot.jpg']).toBeDefined();
    expect(inside['assets/shot.png']).toBeUndefined();
    expect(prepared.zip.length).toBeLessThan(shotBytes.length);
  });

  it('rejects an entry that is missing from the archive', async () => {
    await expect(
      prepareBuild({
        zipPath,
        metadata: { name: 'Shovel Crew', description: 'Elastic mining game with a wrong entry.', aiDisclosure: 'Made with AI.', entry: 'game.html' },
      }),
    ).rejects.toThrow(/entry file not found: game\.html.*index\.html/);
  });
});

describe('inspectBuild on a folder with aigame.json', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aigame-inspect-dir-'));
    await fs.writeFile(path.join(dir, 'index.html'), '<!doctype html><title>Plain</title><p>hi</p>');
    await fs.writeFile(path.join(dir, 'cover.png'), png(1280, 720));
    await fs.writeFile(
      path.join(dir, 'aigame.json'),
      JSON.stringify({
        name: 'Plain Game',
        description: 'A plain little game with a manifest and a cover.',
        aiDisclosure: 'No runtime AI.',
        cover: 'cover.png',
      }),
    );
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('reports the build as ready and flags the missing Game Center call', async () => {
    const result = await inspectBuild(dir);
    expect(result.kind).toBe('folder');
    expect(result.ready).toBe(true);
    expect(result.manifest).toMatchObject({ found: true, valid: true });
    expect(result.missing.map((item) => item.item)).not.toContain('cover');
    expect(result.next.join('\n')).toMatch(/submitScore/);
  });
});
