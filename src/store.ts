import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { renderMarkdown } from './report.js';
import type { Report } from './types.js';

const RUN_DIR = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z(-\d+)?$/;

/** `2026-01-31T09-15-02Z`: sortable and safe on every filesystem. */
export function timestampName(date: Date): string {
  return date.toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-');
}

/** Creates `<outRoot>/<timestamp>/` (with a numeric suffix if two runs start in the same second). */
export function createRunDir(outRoot: string, startedAt: Date): string {
  const base = timestampName(startedAt);
  mkdirSync(outRoot, { recursive: true });
  for (let attempt = 1; ; attempt++) {
    const dir = join(outRoot, attempt === 1 ? base : `${base}-${attempt}`);
    if (!existsSync(dir)) {
      mkdirSync(join(dir, 'screens'), { recursive: true });
      return dir;
    }
  }
}

export interface ReportPaths {
  runDir: string;
  markdownPath: string;
  jsonPath: string;
}

export function writeReport(runDir: string, report: Report): ReportPaths {
  const markdownPath = join(runDir, 'report.md');
  const jsonPath = join(runDir, 'report.json');
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(markdownPath, renderMarkdown(report));
  return { runDir, markdownPath, jsonPath };
}

/** Finds the most recent run under `outRoot` that has a report, or `null`. */
export function findLatestRun(outRoot: string): ReportPaths | null {
  const root = resolve(outRoot);
  if (!existsSync(root)) return null;
  const runs = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && RUN_DIR.test(entry.name))
    .map((entry) => entry.name)
    .filter((name) => existsSync(join(root, name, 'report.json')))
    .sort((a, b) => {
      const [stampA, suffixA = '1'] = a.split('Z-');
      const [stampB, suffixB = '1'] = b.split('Z-');
      const left = stampA.replace(/Z$/, '');
      const right = stampB.replace(/Z$/, '');
      return left < right ? -1 : left > right ? 1 : Number(suffixA) - Number(suffixB);
    });
  const latest = runs.at(-1);
  if (!latest) return null;
  const runDir = join(root, latest);
  return { runDir, markdownPath: join(runDir, 'report.md'), jsonPath: join(runDir, 'report.json') };
}

export function readLatestReport(
  outRoot: string,
  format: 'markdown' | 'json',
): (ReportPaths & { content: string }) | null {
  const latest = findLatestRun(outRoot);
  if (!latest) return null;
  const file = format === 'json' ? latest.jsonPath : latest.markdownPath;
  if (!existsSync(file)) return null;
  return { ...latest, content: readFileSync(file, 'utf8') };
}
