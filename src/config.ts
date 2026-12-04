import type { QaConfig, Viewport } from './types.js';
import { toTargetUrl } from './url.js';

export const DEFAULT_VIEWPORTS = '1440x900,390x844';

export const DEFAULTS = {
  outDir: 'vibe-qa-out',
  maxPages: 15,
  depth: 2,
  timeoutMs: 15000,
  maxActions: 30,
  slowRequestMs: 1000,
} as const;

/** Parses `"1440x900,390x844"` into viewport objects. Throws on malformed input. */
export function parseViewports(spec: string | string[]): Viewport[] {
  const parts = (Array.isArray(spec) ? spec : spec.split(','))
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (parts.length === 0) throw new Error('At least one viewport is required, e.g. 1440x900');
  const seen = new Set<string>();
  const viewports: Viewport[] = [];
  for (const part of parts) {
    const match = /^(\d{2,5})\s*[xX×]\s*(\d{2,5})$/.exec(part);
    if (!match) throw new Error(`Invalid viewport "${part}". Expected WIDTHxHEIGHT, e.g. 1440x900`);
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (width < 200 || height < 200 || width > 7680 || height > 7680) {
      throw new Error(`Viewport "${part}" is out of range (200-7680 px per side)`);
    }
    const label = `${width}x${height}`;
    if (seen.has(label)) continue;
    seen.add(label);
    viewports.push({ width, height, label, kind: width < 600 ? 'mobile' : width < 1024 ? 'tablet' : 'desktop' });
  }
  return viewports;
}

function positiveInt(value: unknown, name: string, min: number): number {
  const number = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < min) {
    throw new Error(`${name} must be an integer >= ${min}, got "${String(value)}"`);
  }
  return number;
}

export type QaInput = { url: string } & Partial<Omit<QaConfig, 'url' | 'viewports'>> & {
    viewports?: Viewport[] | string | string[];
  };

/** Fills in defaults and validates everything a run needs. */
export function resolveConfig(input: QaInput): QaConfig {
  const viewports =
    input.viewports === undefined
      ? parseViewports(DEFAULT_VIEWPORTS)
      : typeof input.viewports === 'string'
        ? parseViewports(input.viewports)
        : input.viewports.every((v) => typeof v === 'string')
          ? parseViewports(input.viewports as string[])
          : (input.viewports as Viewport[]);
  if (viewports.length === 0) throw new Error('At least one viewport is required');

  return {
    url: toTargetUrl(input.url),
    outDir: input.outDir ?? DEFAULTS.outDir,
    maxPages: positiveInt(input.maxPages ?? DEFAULTS.maxPages, 'max-pages', 1),
    depth: positiveInt(input.depth ?? DEFAULTS.depth, 'depth', 0),
    viewports,
    baselineDir: input.baselineDir ?? null,
    updateBaseline: input.updateBaseline ?? false,
    headed: input.headed ?? false,
    timeoutMs: positiveInt(input.timeoutMs ?? DEFAULTS.timeoutMs, 'timeout', 100),
    json: input.json ?? false,
    interact: input.interact ?? true,
    maxActions: positiveInt(input.maxActions ?? DEFAULTS.maxActions, 'max-actions', 0),
    slowRequestMs: positiveInt(input.slowRequestMs ?? DEFAULTS.slowRequestMs, 'slow-ms', 1),
  };
}
