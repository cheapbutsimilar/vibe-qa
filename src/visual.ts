import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { decodePng, encodePng, type RgbaImage } from './png.js';
import type { Rect, VisualResult } from './types.js';

export interface DiffOptions {
  /** Maximum per-channel difference (0-255) that still counts as "same pixel". */
  threshold: number;
  /** Changed pixels are clustered on a grid of this cell size (px). */
  cellSize: number;
  /** Cells this many cells apart still belong to the same region. */
  mergeDistance: number;
  maxRegions: number;
  /** Also render a diff image (baseline dimmed, changed pixels highlighted). */
  withImage: boolean;
}

export const DEFAULT_DIFF_OPTIONS: DiffOptions = {
  threshold: 24,
  cellSize: 16,
  mergeDistance: 2,
  maxRegions: 12,
  withImage: false,
};

export type DiffRegion = Rect & { changedPixels: number };

export interface DiffResult {
  width: number;
  height: number;
  changedPixels: number;
  totalPixels: number;
  changedPercent: number;
  sizeChanged: boolean;
  regions: DiffRegion[];
  regionsTruncated: boolean;
  image?: RgbaImage;
}

/**
 * Pixel diff of two RGBA images with bounding boxes of the changed regions.
 *
 * Images of different sizes are compared on the union canvas; pixels that exist in only
 * one of them count as changed (a page that grew taller is a visual change).
 */
export function diffImages(baseline: RgbaImage, current: RgbaImage, options: Partial<DiffOptions> = {}): DiffResult {
  const opts = { ...DEFAULT_DIFF_OPTIONS, ...options };
  const width = Math.max(baseline.width, current.width);
  const height = Math.max(baseline.height, current.height);
  const cell = Math.max(1, opts.cellSize);
  const gridW = Math.ceil(width / cell);
  const gridH = Math.ceil(height / cell);

  const cellCount = new Uint32Array(gridW * gridH);
  const cellMinX = new Int32Array(gridW * gridH).fill(width);
  const cellMinY = new Int32Array(gridW * gridH).fill(height);
  const cellMaxX = new Int32Array(gridW * gridH).fill(-1);
  const cellMaxY = new Int32Array(gridW * gridH).fill(-1);

  const image = opts.withImage ? new Uint8Array(width * height * 4) : null;
  const a = baseline.data;
  const b = current.data;
  let changedPixels = 0;

  for (let y = 0; y < height; y++) {
    const inA = y < baseline.height;
    const inB = y < current.height;
    const gridRow = Math.floor(y / cell) * gridW;
    for (let x = 0; x < width; x++) {
      const hasA = inA && x < baseline.width;
      const hasB = inB && x < current.width;
      let changed: boolean;
      if (hasA && hasB) {
        const i = (y * baseline.width + x) * 4;
        const j = (y * current.width + x) * 4;
        changed =
          Math.abs(a[i] - b[j]) > opts.threshold ||
          Math.abs(a[i + 1] - b[j + 1]) > opts.threshold ||
          Math.abs(a[i + 2] - b[j + 2]) > opts.threshold ||
          Math.abs(a[i + 3] - b[j + 3]) > opts.threshold;
      } else {
        changed = true;
      }

      if (changed) {
        changedPixels++;
        const c = gridRow + Math.floor(x / cell);
        cellCount[c]++;
        if (x < cellMinX[c]) cellMinX[c] = x;
        if (y < cellMinY[c]) cellMinY[c] = y;
        if (x > cellMaxX[c]) cellMaxX[c] = x;
        if (y > cellMaxY[c]) cellMaxY[c] = y;
      }

      if (image) {
        const o = (y * width + x) * 4;
        if (changed) {
          image[o] = 255;
          image[o + 1] = 0;
          image[o + 2] = 80;
        } else if (hasB) {
          const j = (y * current.width + x) * 4;
          // Fade the unchanged page towards white so the highlights stand out.
          image[o] = 255 - ((255 - b[j]) >> 2);
          image[o + 1] = 255 - ((255 - b[j + 1]) >> 2);
          image[o + 2] = 255 - ((255 - b[j + 2]) >> 2);
        } else {
          image[o] = image[o + 1] = image[o + 2] = 255;
        }
        image[o + 3] = 255;
      }
    }
  }

  // Connected components over the grid of changed cells.
  const visited = new Uint8Array(gridW * gridH);
  const regions: DiffRegion[] = [];
  const reach = Math.max(1, opts.mergeDistance);
  const stack: number[] = [];
  for (let start = 0; start < cellCount.length; start++) {
    if (cellCount[start] === 0 || visited[start]) continue;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    let pixels = 0;
    visited[start] = 1;
    stack.push(start);
    while (stack.length > 0) {
      const c = stack.pop()!;
      pixels += cellCount[c];
      if (cellMinX[c] < minX) minX = cellMinX[c];
      if (cellMinY[c] < minY) minY = cellMinY[c];
      if (cellMaxX[c] > maxX) maxX = cellMaxX[c];
      if (cellMaxY[c] > maxY) maxY = cellMaxY[c];
      const cx = c % gridW;
      const cy = (c - cx) / gridW;
      for (let ny = Math.max(0, cy - reach); ny <= Math.min(gridH - 1, cy + reach); ny++) {
        for (let nx = Math.max(0, cx - reach); nx <= Math.min(gridW - 1, cx + reach); nx++) {
          const n = ny * gridW + nx;
          if (cellCount[n] === 0 || visited[n]) continue;
          visited[n] = 1;
          stack.push(n);
        }
      }
    }
    regions.push({ x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1, changedPixels: pixels });
  }
  regions.sort((r1, r2) => r2.changedPixels - r1.changedPixels || r1.y - r2.y || r1.x - r2.x);

  const totalPixels = width * height;
  return {
    width,
    height,
    changedPixels,
    totalPixels,
    changedPercent: totalPixels === 0 ? 0 : (changedPixels / totalPixels) * 100,
    sizeChanged: baseline.width !== current.width || baseline.height !== current.height,
    regions: regions.slice(0, opts.maxRegions),
    regionsTruncated: regions.length > opts.maxRegions,
    image: image ? { width, height, data: image } : undefined,
  };
}

export interface CompareInput {
  /** Absolute path of the screenshot taken in this run. */
  currentPath: string;
  /** Absolute path of the baseline image for the same page and viewport. */
  baselinePath: string;
  /** Absolute path where a diff image is written when the images differ. */
  diffPath: string;
  /** Path of the diff image as it should appear in the report. */
  diffRelativePath: string;
  /** Path of the baseline image as it should appear in the report. */
  baselineRelativePath: string;
  updateBaseline: boolean;
  /** Differences at or below this percentage are treated as unchanged. */
  minChangedPercent?: number;
}

/**
 * Compares a fresh screenshot with its baseline.
 *
 * A missing baseline is created from the current screenshot (like snapshot tests),
 * so the second run of vibe-qa already reports visual changes.
 */
export function compareWithBaseline(input: CompareInput): VisualResult {
  const { currentPath, baselinePath } = input;
  const shown = input.baselineRelativePath;
  const accept = (): void => {
    mkdirSync(dirname(baselinePath), { recursive: true });
    copyFileSync(currentPath, baselinePath);
  };

  try {
    if (!existsSync(baselinePath)) {
      accept();
      return { status: 'new-baseline', baselinePath: shown };
    }
    if (input.updateBaseline) {
      accept();
      return { status: 'baseline-updated', baselinePath: shown };
    }

    const baseline = decodePng(readFileSync(baselinePath));
    const current = decodePng(readFileSync(currentPath));
    const diff = diffImages(baseline, current, { withImage: true });
    const base = {
      baselinePath: shown,
      changedPercent: Number(diff.changedPercent.toFixed(3)),
      changedPixels: diff.changedPixels,
      totalPixels: diff.totalPixels,
      sizeChanged: diff.sizeChanged,
      baselineSize: { width: baseline.width, height: baseline.height },
      currentSize: { width: current.width, height: current.height },
    };
    if (diff.changedPixels === 0 || diff.changedPercent <= (input.minChangedPercent ?? 0.01)) {
      return { status: 'unchanged', ...base };
    }
    if (diff.image) {
      mkdirSync(dirname(input.diffPath), { recursive: true });
      writeFileSync(input.diffPath, encodePng(diff.image));
    }
    return {
      status: 'changed',
      ...base,
      regions: diff.regions,
      regionsTruncated: diff.regionsTruncated,
      diffPath: diff.image ? input.diffRelativePath : undefined,
    };
  } catch (error) {
    return { status: 'error', baselinePath: shown, error: error instanceof Error ? error.message : String(error) };
  }
}

export function baselineFile(baselineDir: string, slug: string, viewport: string): string {
  return join(baselineDir, `${slug}__${viewport}.png`);
}
