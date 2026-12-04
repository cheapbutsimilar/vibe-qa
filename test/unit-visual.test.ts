import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { decodePng, encodePng, type RgbaImage } from '../src/png.js';
import { compareWithBaseline, diffImages } from '../src/visual.js';

function solid(width: number, height: number, [r, g, b]: [number, number, number]): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set([r, g, b, 255], i * 4);
  return { width, height, data };
}

function paint(image: RgbaImage, x0: number, y0: number, w: number, h: number, [r, g, b]: [number, number, number]): RgbaImage {
  const copy = { ...image, data: new Uint8Array(image.data) };
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) copy.data.set([r, g, b, 255], (y * image.width + x) * 4);
  }
  return copy;
}

test('PNG round trip preserves every pixel', () => {
  const image = paint(solid(37, 23, [10, 20, 30]), 5, 7, 11, 3, [200, 100, 50]);
  image.data[3] = 128; // one translucent pixel
  const decoded = decodePng(encodePng(image));
  assert.equal(decoded.width, 37);
  assert.equal(decoded.height, 23);
  assert.deepEqual(Buffer.from(decoded.data), Buffer.from(image.data));
});

test('decodePng undoes all five PNG row filters (RGB)', () => {
  // Hand-built 4x5 RGB image where every row uses a different filter type.
  const width = 4;
  const height = 5;
  const pixels = new Uint8Array(width * height * 3);
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 37 + 11) % 256;
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = y; // filter type 0..4
    for (let x = 0; x < stride; x++) {
      const value = pixels[y * stride + x];
      const a = x >= 3 ? pixels[y * stride + x - 3] : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const c = x >= 3 && y > 0 ? pixels[(y - 1) * stride + x - 3] : 0;
      const predicted = [0, a, b, (a + b) >> 1, paeth(a, b, c)][y];
      raw[y * (stride + 1) + 1 + x] = (value - predicted) & 0xff;
    }
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, data, Buffer.alloc(4)]); // the decoder does not verify CRCs
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2; // RGB
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  const decoded = decodePng(png);
  for (let i = 0; i < width * height; i++) {
    assert.deepEqual(
      [decoded.data[i * 4], decoded.data[i * 4 + 1], decoded.data[i * 4 + 2], decoded.data[i * 4 + 3]],
      [pixels[i * 3], pixels[i * 3 + 1], pixels[i * 3 + 2], 255],
      `pixel ${i}`,
    );
  }
});

test('decodePng rejects files that are not PNGs', () => {
  assert.throws(() => decodePng(Buffer.from('definitely not a png')), /Not a PNG/);
});

test('identical images have no diff', () => {
  const image = solid(100, 80, [255, 255, 255]);
  const diff = diffImages(image, image);
  assert.equal(diff.changedPixels, 0);
  assert.equal(diff.changedPercent, 0);
  assert.deepEqual(diff.regions, []);
  assert.equal(diff.sizeChanged, false);
});

test('a changed rectangle is reported with its exact bounding box and percentage', () => {
  const baseline = solid(200, 100, [255, 255, 255]);
  const current = paint(baseline, 40, 20, 50, 30, [255, 0, 0]);
  const diff = diffImages(baseline, current);
  assert.equal(diff.changedPixels, 50 * 30);
  assert.equal(diff.totalPixels, 200 * 100);
  assert.equal(diff.changedPercent, 7.5);
  assert.deepEqual(diff.regions, [{ x: 40, y: 20, width: 50, height: 30, changedPixels: 1500 }]);
});

test('separate changes become separate regions, largest first', () => {
  const baseline = solid(400, 300, [255, 255, 255]);
  let current = paint(baseline, 10, 10, 20, 20, [0, 0, 0]);
  current = paint(current, 300, 200, 60, 40, [0, 0, 0]);
  const diff = diffImages(baseline, current);
  assert.equal(diff.regions.length, 2);
  assert.deepEqual(diff.regions[0], { x: 300, y: 200, width: 60, height: 40, changedPixels: 2400 });
  assert.deepEqual(diff.regions[1], { x: 10, y: 10, width: 20, height: 20, changedPixels: 400 });
});

test('nearby changes are merged into one region', () => {
  const baseline = solid(200, 100, [255, 255, 255]);
  let current = paint(baseline, 10, 10, 8, 8, [0, 0, 0]);
  current = paint(current, 30, 10, 8, 8, [0, 0, 0]); // 12px gap
  const diff = diffImages(baseline, current);
  assert.equal(diff.regions.length, 1);
  assert.deepEqual(diff.regions[0], { x: 10, y: 10, width: 28, height: 8, changedPixels: 128 });
});

test('differences below the per-channel threshold are ignored', () => {
  const baseline = solid(50, 50, [100, 100, 100]);
  assert.equal(diffImages(baseline, solid(50, 50, [110, 100, 95])).changedPixels, 0);
  assert.equal(diffImages(baseline, solid(50, 50, [110, 100, 95]), { threshold: 5 }).changedPixels, 2500);
});

test('a page that grew taller counts the new area as changed', () => {
  const baseline = solid(100, 100, [255, 255, 255]);
  const current = solid(100, 150, [255, 255, 255]);
  const diff = diffImages(baseline, current, { withImage: true });
  assert.equal(diff.sizeChanged, true);
  assert.equal(diff.height, 150);
  assert.equal(diff.changedPixels, 100 * 50);
  assert.deepEqual(diff.regions, [{ x: 0, y: 100, width: 100, height: 50, changedPixels: 5000 }]);
  assert.equal(diff.image?.width, 100);
  assert.equal(diff.image?.height, 150);
});

test('the number of regions is capped', () => {
  const baseline = solid(1000, 100, [255, 255, 255]);
  let current = baseline;
  for (let i = 0; i < 9; i++) current = paint(current, i * 100 + 10, 10, 4, 4, [0, 0, 0]);
  const diff = diffImages(baseline, current, { maxRegions: 5 });
  assert.equal(diff.regions.length, 5);
  assert.equal(diff.regionsTruncated, true);
});

test('compareWithBaseline: creates, compares, and updates the baseline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-qa-visual-'));
  try {
    const currentPath = join(dir, 'run', 'page.png');
    const baselinePath = join(dir, 'baseline', 'page.png');
    const diffPath = join(dir, 'run', 'diffs', 'page.diff.png');
    const input = {
      currentPath,
      baselinePath,
      baselineRelativePath: '../baseline/page.png',
      diffPath,
      diffRelativePath: 'diffs/page.diff.png',
      updateBaseline: false,
    };
    const white = solid(120, 90, [255, 255, 255]);
    // first run: no baseline yet
    mkdirSync(join(dir, 'run'), { recursive: true });
    writeFileSync(currentPath, encodePng(white));
    const first = compareWithBaseline(input);
    assert.equal(first.status, 'new-baseline');
    assert.equal(first.baselinePath, '../baseline/page.png');
    assert.ok(existsSync(baselinePath));

    // second run: identical
    assert.equal(compareWithBaseline(input).status, 'unchanged');
    assert.equal(existsSync(diffPath), false);

    // third run: something changed
    writeFileSync(currentPath, encodePng(paint(white, 20, 30, 40, 10, [0, 0, 255])));
    const changed = compareWithBaseline(input);
    assert.equal(changed.status, 'changed');
    assert.equal(changed.diffPath, 'diffs/page.diff.png');
    assert.deepEqual(changed.regions, [{ x: 20, y: 30, width: 40, height: 10, changedPixels: 400 }]);
    assert.equal(changed.changedPercent, Number(((400 / (120 * 90)) * 100).toFixed(3)));
    const diffImage = decodePng(readFileSync(diffPath));
    assert.equal(diffImage.width, 120);
    const at = (x: number, y: number) => Array.from(diffImage.data.subarray((y * 120 + x) * 4, (y * 120 + x) * 4 + 3));
    assert.deepEqual(at(25, 35), [255, 0, 80], 'changed pixels are highlighted');
    assert.deepEqual(at(0, 0), [255, 255, 255]);

    // accept the change
    assert.equal(compareWithBaseline({ ...input, updateBaseline: true }).status, 'baseline-updated');
    assert.equal(compareWithBaseline(input).status, 'unchanged');

    // a corrupt baseline is reported, not thrown
    writeFileSync(baselinePath, 'garbage');
    const broken = compareWithBaseline(input);
    assert.equal(broken.status, 'error');
    assert.match(broken.error ?? '', /PNG/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
