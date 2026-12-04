import { findTimingOutliers } from './collector.js';
import { buildChecklist, buildFindings } from './findings.js';
import {
  VERSION,
  type Category,
  type Evidence,
  type Finding,
  type Report,
  type RunData,
  type SkippedInteraction,
} from './types.js';
import { isSameOrigin } from './url.js';

/** Assembles the machine-readable report (the content of `report.json`). */
export function buildReport(data: RunData, findings: Finding[] = buildFindings(data)): Report {
  const counts = { blocker: 0, major: 0, minor: 0, total: findings.length };
  const byCategory: Partial<Record<Category, number>> = {};
  for (const finding of findings) {
    counts[finding.severity]++;
    byCategory[finding.category] = (byCategory[finding.category] ?? 0) + 1;
  }

  const views = data.pages.flatMap((page) => page.views);
  const visuals = views.map((view) => view.visual).filter((visual) => visual !== null);

  return {
    schemaVersion: 1,
    tool: { name: 'vibe-qa', version: VERSION },
    startedAt: data.startedAt.toISOString(),
    finishedAt: data.finishedAt.toISOString(),
    durationMs: data.finishedAt.getTime() - data.startedAt.getTime(),
    target: { url: data.config.url, origin: new URL(data.config.url).origin },
    config: {
      maxPages: data.config.maxPages,
      depth: data.config.depth,
      viewports: data.config.viewports.map((viewport) => viewport.label),
      timeoutMs: data.config.timeoutMs,
      interact: data.config.interact,
      maxActions: data.config.maxActions,
      slowRequestMs: data.config.slowRequestMs,
      baselineDir: data.baselineDir,
      updateBaseline: data.config.updateBaseline,
    },
    summary: {
      status: counts.blocker > 0 ? 'fail' : 'pass',
      counts,
      byCategory,
      pagesCrawled: data.pages.length,
      viewports: data.config.viewports.map((viewport) => viewport.label),
      interactions: {
        performed: data.interactions.length,
        failed: data.interactions.filter((result) => result.status === 'failed').length,
        skipped: data.skippedInteractions.length,
      },
      screenshots: views.filter((view) => view.screenshot !== null).length,
      visual: {
        compared: visuals.filter((visual) => visual.status === 'unchanged' || visual.status === 'changed').length,
        changed: visuals.filter((visual) => visual.status === 'changed').length,
        newBaselines: visuals.filter((visual) => visual.status === 'new-baseline').length,
        baselineUpdated: visuals.some((visual) => visual.status === 'baseline-updated'),
      },
    },
    findings,
    fixChecklist: buildChecklist(findings),
    pages: data.pages,
    interactions: data.interactions,
    skippedInteractions: data.skippedInteractions,
    skippedLinks: data.skippedLinks,
    slowRequests: findTimingOutliers(data.timings, data.config.slowRequestMs),
    notes: data.notes,
  };
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

const cell = (value: unknown): string =>
  String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\s*\n\s*/g, ' ')
    .trim();

const code = (value: string): string => {
  const text = value.replace(/\s*\n\s*/g, ' ');
  // Use a fence long enough for content that itself contains backticks.
  return text.includes('`') ? `\`\` ${text} \`\`` : `\`${text}\``;
};

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

function shortUrl(url: string, origin: string): string {
  if (!isSameOrigin(url, origin)) return url;
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return url;
  }
}

function renderEvidence(item: Evidence, origin: string): string {
  switch (item.type) {
    case 'screenshot':
      return `Screenshot (${item.viewport}): ${code(item.path)}`;
    case 'console':
      return `Console log line: ${code(`[${item.level}] ${item.text}`)}${item.location ? ` at ${code(item.location)}` : ''}`;
    case 'error': {
      const stack = item.stack
        ? `\n\n  \`\`\`text\n${item.stack
            .split('\n')
            .map((line) => `  ${line.trimEnd()}`)
            .join('\n')}\n  \`\`\``
        : '';
      return `Uncaught error: ${code(item.message)}${stack}`;
    }
    case 'network': {
      const outcome = item.failure ? `failed (${item.failure})` : (item.status ?? '?');
      const duration = item.durationMs !== undefined ? `, ${item.durationMs}ms` : '';
      return `Network entry: ${code(`${item.method} ${shortUrl(item.url, origin)} → ${outcome}`)} (${item.resourceType}${duration})`;
    }
    case 'selector': {
      const rect = item.rect ? ` — box ${item.rect.width}x${item.rect.height} at (${item.rect.x}, ${item.rect.y})` : '';
      const note = item.note ? ` — ${item.note}` : '';
      const html = item.html ? ` — ${code(item.html)}` : '';
      return `DOM selector: ${code(item.selector)}${note}${rect}${html}`;
    }
    case 'action':
      return `Triggered by: ${item.action} on ${code(item.selector)}${item.label ? ` ("${item.label}")` : ''}`;
    case 'diff': {
      const regions = item.regions
        .slice(0, 6)
        .map((r) => `${r.width}x${r.height}@(${r.x},${r.y})`)
        .join(', ');
      return (
        `Visual diff: ${item.changedPercent.toFixed(2)}% changed` +
        `${item.path ? `, diff image ${code(item.path)}` : ''}, baseline ${code(item.baseline)}` +
        `${regions ? `, changed regions (WxH@(x,y)): ${regions}` : ''}`
      );
    }
  }
}

function renderFinding(finding: Finding, origin: string): string {
  const lines: string[] = [];
  lines.push(`### ${finding.id}: ${finding.title}`);
  lines.push('');
  lines.push(`- **ID:** \`${finding.id}\``);
  lines.push(`- **Severity:** ${finding.severity}`);
  lines.push(`- **Category:** ${finding.category} (rule \`${finding.rule}\`)`);
  lines.push(`- **Page:** ${finding.page}`);
  if (finding.alsoSeenOn.length > 0) {
    const shown = finding.alsoSeenOn.slice(0, 5).map((url) => shortUrl(url, origin));
    const more = finding.alsoSeenOn.length > shown.length ? ` and ${finding.alsoSeenOn.length - shown.length} more` : '';
    lines.push(`- **Also seen on:** ${shown.join(', ')}${more}`);
  }
  lines.push(`- **Viewport:** ${finding.viewports.join(', ')}`);
  if (finding.occurrences > 1) lines.push(`- **Occurrences:** ${finding.occurrences}`);
  lines.push('');
  lines.push(`**Observed:** ${finding.observed}`);
  lines.push('');
  lines.push('**Evidence:**');
  lines.push('');
  if (finding.evidence.length === 0) lines.push('- (none captured)');
  for (const item of finding.evidence) lines.push(`- ${renderEvidence(item, origin)}`);
  lines.push('');
  lines.push(`**Suggested fix:** ${finding.suggestedFix}`);
  lines.push('');
  return lines.join('\n');
}

function groupSkipped(skipped: SkippedInteraction[]): Array<SkippedInteraction & { pages: number }> {
  const groups = new Map<string, SkippedInteraction & { pageSet: Set<string> }>();
  for (const item of skipped) {
    const key = `${item.code}|${item.kind}|${item.label}|${item.reason}`;
    const group = groups.get(key);
    if (group) group.pageSet.add(item.pageUrl);
    else groups.set(key, { ...item, pageSet: new Set([item.pageUrl]) });
  }
  return [...groups.values()].map(({ pageSet, ...item }) => ({ ...item, pages: pageSet.size }));
}

/** Renders the report as Markdown written for an AI coding agent (the content of `report.md`). */
export function renderMarkdown(report: Report): string {
  const { summary } = report;
  const origin = report.target.origin;
  const out: string[] = [];
  const result = summary.status === 'fail' ? 'FAIL' : 'PASS';

  out.push(`# vibe-qa report: ${result}`);
  out.push('');
  out.push(
    `Target: ${report.target.url} · ${report.startedAt} · ${plural(summary.pagesCrawled, 'page')} · ` +
      `viewports ${summary.viewports.join(', ')} · vibe-qa ${report.tool.version}`,
  );
  out.push('');

  out.push('## Summary');
  out.push('');
  const verdict =
    summary.status === 'fail'
      ? `**FAIL**: ${plural(summary.counts.blocker, 'blocker')} must be fixed`
      : summary.counts.total === 0
        ? '**PASS**: no findings'
        : `**PASS**: no blockers, ${plural(summary.counts.major, 'major')} and ${plural(summary.counts.minor, 'minor')} to review`;
  out.push(`- Result: ${verdict}`);
  out.push(
    `- Findings: ${summary.counts.total} (blocker ${summary.counts.blocker}, major ${summary.counts.major}, minor ${summary.counts.minor})`,
  );
  const categories = Object.entries(summary.byCategory)
    .map(([name, count]) => `${name} ${count}`)
    .join(', ');
  if (categories) out.push(`- By category: ${categories}`);
  out.push(`- Pages crawled: ${summary.pagesCrawled} (max ${report.config.maxPages}, depth ${report.config.depth})`);
  out.push(
    `- Interactions: ${summary.interactions.performed} performed (${summary.interactions.failed} failed), ${summary.interactions.skipped} skipped`,
  );
  out.push(`- Screenshots: ${summary.screenshots} in \`screens/\``);
  const visual = summary.visual;
  const visualLine = visual.baselineUpdated
    ? 'baseline updated from this run (`--update-baseline`)'
    : visual.compared === 0 && visual.newBaselines > 0
      ? `no previous baseline; ${plural(visual.newBaselines, 'screenshot')} saved as the new baseline`
      : `${visual.compared} compared with the baseline, ${visual.changed} changed` +
        (visual.newBaselines > 0 ? `, ${visual.newBaselines} new` : '');
  out.push(`- Visual regression: ${visualLine}`);
  out.push(`- Duration: ${(report.durationMs / 1000).toFixed(1)}s`);
  out.push('');

  out.push('| Severity | Count | Meaning |');
  out.push('|---|---|---|');
  out.push(`| blocker | ${summary.counts.blocker} | The app is broken for users: crashes, failed pages, 5xx. Exit code 1. |`);
  out.push(`| major | ${summary.counts.major} | Clearly wrong behaviour or layout that users will notice. |`);
  out.push(`| minor | ${summary.counts.minor} | Polish, accessibility, performance and things to double-check. |`);
  out.push('');

  out.push('## How to use this report (for AI coding agents)');
  out.push('');
  out.push('1. Work through the **Fix checklist** top to bottom; it is ordered by severity, then by how fundamental the problem is.');
  out.push('2. For each item, open the finding with the same id below: **Observed** says what happened, **Evidence** tells you where to look, **Suggested fix** tells you what to change.');
  out.push('3. Paths under **Evidence** are relative to the directory of this file. Selectors are CSS selectors valid on the listed page.');
  out.push(`4. After fixing, re-run \`npx vibe-qa ${report.target.url}\`. Finding ids are stable across runs, so a fixed finding disappears and an unfixed one keeps its id.`);
  out.push('5. The same data is available as JSON in `report.json` (`findings[]`, `fixChecklist[]`).');
  out.push('');

  out.push('## Fix checklist');
  out.push('');
  if (report.fixChecklist.length === 0) out.push('Nothing to fix.');
  for (const item of report.fixChecklist) {
    out.push(`${item.order}. [ ] \`${item.id}\` (${item.severity}) ${item.title}. Fix: ${item.fix}`);
  }
  out.push('');

  out.push('## Findings');
  out.push('');
  if (report.findings.length === 0) out.push('No findings.\n');
  for (const finding of report.findings) out.push(renderFinding(finding, origin));

  out.push('## Pages crawled');
  out.push('');
  out.push('| # | Page | HTTP | Depth | Title | Findings | Screenshots |');
  out.push('|---|---|---|---|---|---|---|');
  report.pages.forEach((page, index) => {
    const count = report.findings.filter((f) => f.page === page.url || f.alsoSeenOn.includes(page.url)).length;
    const shots = page.views
      .filter((view) => view.screenshot)
      .map((view) => `\`${view.screenshot}\``)
      .join(' ');
    const status = page.outcome === 'ok' || page.outcome === 'http-error' ? (page.status ?? '') : page.outcome;
    out.push(
      `| ${index + 1} | ${cell(shortUrl(page.url, origin))} | ${cell(status)} | ${page.depth} | ${cell(page.title)} | ${count} | ${shots} |`,
    );
  });
  out.push('');
  if (report.skippedLinks.length > 0) {
    out.push('Links that were not followed:');
    out.push('');
    for (const link of report.skippedLinks.slice(0, 30)) {
      out.push(`- ${link.url} (found on ${shortUrl(link.foundOn, origin)}): ${link.reason}`);
    }
    if (report.skippedLinks.length > 30) out.push(`- … and ${report.skippedLinks.length - 30} more (see report.json)`);
    out.push('');
  }

  out.push('## Interactions');
  out.push('');
  if (!report.config.interact) {
    out.push('Interactive exploration was disabled (`--no-interact`).');
    out.push('');
  } else {
    out.push(`### Performed (${report.interactions.length})`);
    out.push('');
    if (report.interactions.length === 0) {
      out.push('No controls were activated.');
    } else {
      out.push('| Page | Viewport | Action | Control | State change | New errors |');
      out.push('|---|---|---|---|---|---|');
      for (const result of report.interactions) {
        const errors = result.newErrors.pageErrors + result.newErrors.consoleErrors + result.newErrors.badResponses;
        const control = `${result.label ? `"${result.label}" ` : ''}\`${result.selector}\``;
        out.push(
          `| ${cell(shortUrl(result.pageUrl, origin))} | ${result.viewport} | ${result.action} | ${cell(control)} | ${cell(result.summary)} | ${errors || ''} |`,
        );
      }
    }
    out.push('');
    const groups = groupSkipped(report.skippedInteractions);
    out.push(`### Skipped (${report.skippedInteractions.length})`);
    out.push('');
    if (groups.length === 0) {
      out.push('Nothing was skipped.');
    } else {
      out.push('These controls were deliberately not activated. Test them manually if they matter.');
      out.push('');
      out.push('| Control | Kind | Risk | Reason | Page |');
      out.push('|---|---|---|---|---|');
      for (const item of groups) {
        const control = `${item.label ? `"${item.label}" ` : ''}\`${item.selector}\``;
        const where = item.pages > 1 ? `${shortUrl(item.pageUrl, origin)} (+${item.pages - 1} more)` : shortUrl(item.pageUrl, origin);
        out.push(`| ${cell(control)} | ${item.kind} | ${item.risk} | ${cell(item.reason)} | ${cell(where)} |`);
      }
    }
    out.push('');
  }

  out.push('## Visual regression');
  out.push('');
  out.push(`Baseline directory: \`${report.config.baselineDir}\``);
  out.push('');
  out.push('| Page | Viewport | Status | Changed | Regions | Diff image |');
  out.push('|---|---|---|---|---|---|');
  for (const page of report.pages) {
    for (const view of page.views) {
      if (!view.visual) continue;
      const v = view.visual;
      const changed = v.changedPercent !== undefined ? `${v.changedPercent.toFixed(2)}%` : '';
      const regions = v.regions ? `${v.regions.length}${v.regionsTruncated ? '+' : ''}` : '';
      const status = v.status === 'error' ? `error: ${v.error}` : v.status;
      out.push(
        `| ${cell(shortUrl(page.url, origin))} | ${view.viewport} | ${cell(status)} | ${changed} | ${regions} | ${v.diffPath ? `\`${v.diffPath}\`` : ''} |`,
      );
    }
  }
  out.push('');

  if (report.slowRequests.length > 0) {
    out.push('## Request timing outliers');
    out.push('');
    out.push('| Request | Type | Status | Duration | Page |');
    out.push('|---|---|---|---|---|');
    for (const slow of report.slowRequests.slice(0, 20)) {
      out.push(
        `| ${cell(`${slow.method} ${shortUrl(slow.url, origin)}`)} | ${slow.resourceType} | ${slow.status ?? ''} | ${slow.durationMs}ms | ${cell(shortUrl(slow.pageUrl, origin))} |`,
      );
    }
    out.push('');
  }

  if (report.notes.length > 0) {
    out.push('## Notes');
    out.push('');
    for (const note of report.notes) out.push(`- ${note}`);
    out.push('');
  }

  out.push('## Run configuration');
  out.push('');
  out.push('```json');
  out.push(JSON.stringify({ target: report.target, ...report.config }, null, 2));
  out.push('```');
  out.push('');

  return out.join('\n');
}
