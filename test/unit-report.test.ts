import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { findTimingOutliers } from '../src/collector.js';
import { resolveConfig } from '../src/config.js';
import { buildFindings, findingId } from '../src/findings.js';
import { buildReport, renderMarkdown } from '../src/report.js';
import { createRunDir, findLatestRun, readLatestReport, timestampName, writeReport } from '../src/store.js';
import type { InteractionResult, PageResult, RunData, RuntimeEvent, TimingEntry } from '../src/types.js';

const ORIGIN = 'http://localhost:3000';

const page = (path: string, overrides: Partial<PageResult> = {}): PageResult => ({
  url: `${ORIGIN}${path}`,
  finalUrl: `${ORIGIN}${path}`,
  depth: path === '/' ? 0 : 1,
  linkedFrom: path === '/' ? null : `${ORIGIN}/`,
  status: 200,
  title: `Title of ${path}`,
  outcome: 'ok',
  linksFound: 3,
  views: ['1440x900', '390x844'].map((viewport) => ({
    viewport,
    screenshot: `screens/${path === '/' ? 'index' : path.slice(1)}__${viewport}.png`,
    loadMs: 120,
    scrollWidth: 1440,
    clientWidth: 1440,
    visual: { status: 'unchanged' as const, baselinePath: '../baseline/x.png', changedPercent: 0 },
  })),
  ...overrides,
});

const load = (pageUrl: string, viewport = '1440x900') => ({ pageUrl, viewport, phase: 'load' as const });

const interaction = (overrides: Partial<InteractionResult> = {}): InteractionResult => ({
  pageUrl: `${ORIGIN}/`,
  viewport: '1440x900',
  action: 'click',
  kind: 'button',
  selector: '#save',
  label: 'Save',
  html: '<button id="save">',
  risk: 'safe',
  status: 'ok',
  change: {
    urlBefore: `${ORIGIN}/`,
    urlAfter: `${ORIGIN}/`,
    urlChanged: false,
    documentReplaced: false,
    domMutations: 3,
    nodeDelta: 1,
    textChanged: true,
    formStateChanged: false,
    scrolled: false,
    dialogsOpened: 0,
    dialogs: [],
    popups: [],
    requests: 1,
    consoleMessages: 0,
  },
  summary: '3 DOM mutations, visible text changed, 1 request',
  newErrors: { pageErrors: 0, consoleErrors: 0, badResponses: 0 },
  durationMs: 200,
  ...overrides,
});

function runData(overrides: Partial<RunData> = {}): RunData {
  const config = resolveConfig({ url: `${ORIGIN}/` });
  return {
    startedAt: new Date('2026-01-02T03:04:05.000Z'),
    finishedAt: new Date('2026-01-02T03:04:17.500Z'),
    config,
    baselineDir: '/work/vibe-qa-out/baseline',
    pages: [page('/'), page('/about')],
    events: [],
    timings: [],
    layoutIssues: [],
    interactions: [],
    skippedInteractions: [],
    skippedLinks: [],
    notes: [],
    ...overrides,
  };
}

/** A run that exercises every finding type. */
function busyRun(origin = ORIGIN): RunData {
  const home = `${origin}/`;
  const about = `${origin}/about`;
  const events: RuntimeEvent[] = [
    {
      ...load(home),
      kind: 'console',
      level: 'error',
      text: `Failed to fetch user from ${origin}/api/user | pipe`,
      location: { url: `${origin}/assets/app.js`, line: 41, column: 6 },
    },
    {
      ...load(home, '390x844'),
      kind: 'console',
      level: 'error',
      text: `Failed to fetch user from ${origin}/api/user | pipe`,
      location: { url: `${origin}/assets/app.js`, line: 41, column: 6 },
    },
    { ...load(about), kind: 'console', level: 'warning', text: 'Each child in a list should have a unique "key" prop.' },
    {
      pageUrl: home,
      viewport: '1440x900',
      phase: 'interaction',
      action: { action: 'click', selector: '#buy-more', label: 'Load more', kind: 'button' },
      kind: 'pageerror',
      message: "Cannot read properties of undefined (reading 'map')",
      stack: `TypeError: Cannot read properties of undefined (reading 'map')\n    at render (${origin}/assets/app.js:88:17)\n    at HTMLButtonElement.onClick (${origin}/assets/app.js:120:3)`,
    },
    { ...load(home), kind: 'response', method: 'GET', url: `${origin}/api/user`, status: 404, resourceType: 'fetch', isMainDocument: false },
    { ...load(about), kind: 'response', method: 'GET', url: `${origin}/api/user`, status: 404, resourceType: 'fetch', isMainDocument: false },
    { ...load(about), kind: 'response', method: 'POST', url: `${origin}/api/track`, status: 500, resourceType: 'xhr', isMainDocument: false },
    { ...load(home), kind: 'response', method: 'GET', url: `${origin}/favicon.ico`, status: 404, resourceType: 'other', isMainDocument: false },
    { ...load(home), kind: 'requestfailed', method: 'GET', url: 'https://cdn.example.com/lib.js', failure: 'net::ERR_NAME_NOT_RESOLVED', resourceType: 'script' },
  ];
  const timings: TimingEntry[] = [
    { pageUrl: home, viewport: '1440x900', method: 'GET', url: `${origin}/api/report`, resourceType: 'fetch', status: 200, durationMs: 2400 },
    { pageUrl: home, viewport: '1440x900', method: 'GET', url: `${origin}/assets/app.js`, resourceType: 'script', status: 200, durationMs: 30 },
  ];
  const pages = [page('/'), page('/about')].map((p) => ({ ...p, url: p.url.replace(ORIGIN, origin), finalUrl: p.finalUrl.replace(ORIGIN, origin) }));
  pages[0].views[1].visual = {
    status: 'changed',
    baselinePath: '../baseline/index__390x844.png',
    changedPercent: 7.25,
    changedPixels: 1000,
    totalPixels: 13793,
    sizeChanged: false,
    regions: [{ x: 0, y: 64, width: 390, height: 120, changedPixels: 1000 }],
    diffPath: 'diffs/index__390x844.diff.png',
  };
  return runData({
    config: resolveConfig({ url: home }),
    pages,
    events,
    timings,
    layoutIssues: [
      {
        rule: 'horizontal-overflow',
        severity: 'major',
        key: 'document',
        title: 'Page scrolls horizontally (410px wider than the viewport)',
        observed: 'scrollWidth is 800px but clientWidth is 390px.',
        suggestedFix: 'Constrain `.table` to its container.',
        selector: '.table',
        html: '<table class="table">',
        related: [{ selector: '.table', note: '800px wide' }],
        pageUrl: home,
        viewport: '390x844',
        screenshot: 'screens/index__390x844.png',
      },
      {
        rule: 'missing-alt',
        severity: 'minor',
        key: 'img.logo',
        title: 'Image is missing alt text: img.logo',
        observed: '`img.logo` has no alt attribute.',
        suggestedFix: 'Add an alt attribute.',
        selector: 'img.logo',
        pageUrl: home,
        viewport: '1440x900',
        screenshot: 'screens/index__1440x900.png',
      },
      {
        rule: 'missing-alt',
        severity: 'minor',
        key: 'img.logo',
        title: 'Image is missing alt text: img.logo',
        observed: '`img.logo` has no alt attribute.',
        suggestedFix: 'Add an alt attribute.',
        selector: 'img.logo',
        pageUrl: home,
        viewport: '390x844',
        screenshot: 'screens/index__390x844.png',
      },
    ],
    interactions: [
      interaction(),
      interaction({
        selector: '#noop',
        label: 'Export',
        summary: 'no observable change',
        change: { ...interaction().change!, domMutations: 0, nodeDelta: 0, textChanged: false, requests: 0 },
      }),
      interaction({
        selector: '#menu',
        label: 'Menu',
        status: 'failed',
        error: 'another element intercepts the click: <div class="overlay">',
        interceptedBy: '<div class="overlay">',
        change: null,
        summary: 'failed: another element intercepts the click',
      }),
    ],
    skippedInteractions: [
      { pageUrl: home, viewport: '1440x900', kind: 'button', selector: '#delete', label: 'Delete account', risk: 'destructive', code: 'destructive-label', reason: 'label looks destructive ("delete")' },
      { pageUrl: home, viewport: '1440x900', kind: 'link', selector: 'nav > a:nth-of-type(4)', label: 'Log out', risk: 'destructive', code: 'destructive-label', reason: 'label looks destructive ("logout")' },
      { pageUrl: about, viewport: '1440x900', kind: 'link', selector: 'nav > a:nth-of-type(4)', label: 'Log out', risk: 'destructive', code: 'destructive-label', reason: 'label looks destructive ("logout")' },
    ],
    skippedLinks: [{ url: `${origin}/logout`, foundOn: home, reason: 'URL looks destructive' }],
    notes: ['Ignored 2 external link(s).'],
  });
}

test('a clean run passes with no findings', () => {
  const report = buildReport(runData());
  assert.equal(report.summary.status, 'pass');
  assert.deepEqual(report.summary.counts, { blocker: 0, major: 0, minor: 0, total: 0 });
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.fixChecklist, []);
  assert.equal(report.durationMs, 12500);
  const markdown = renderMarkdown(report);
  assert.match(markdown, /^# vibe-qa report: PASS/);
  assert.match(markdown, /\*\*PASS\*\*: no findings/);
  assert.match(markdown, /Nothing to fix\./);
});

test('findings: every observation type becomes a finding with the right rule and severity', () => {
  const findings = buildFindings(busyRun());
  const byRule = new Map(findings.map((f) => [f.rule, f]));
  const severity = (rule: string) => findings.filter((f) => f.rule === rule).map((f) => f.severity);

  assert.deepEqual(severity('page-error'), ['blocker']);
  assert.deepEqual(severity('console-error'), ['major']);
  assert.deepEqual(severity('console-warning'), ['minor']);
  assert.deepEqual(severity('http-error').sort(), ['blocker', 'major', 'minor'], '500 blocker, 404 major, favicon minor');
  assert.deepEqual(severity('request-failed'), ['major']);
  assert.deepEqual(severity('slow-request'), ['minor']);
  assert.deepEqual(severity('horizontal-overflow'), ['major']);
  assert.deepEqual(severity('missing-alt'), ['minor']);
  assert.deepEqual(severity('interaction-failed'), ['major']);
  assert.deepEqual(severity('no-op-control'), ['minor']);
  assert.deepEqual(severity('visual-diff'), ['major'], '>= 5% changed');

  assert.equal(byRule.get('page-error')!.category, 'runtime');
  assert.equal(byRule.get('http-error')!.category, 'network');
  assert.equal(byRule.get('missing-alt')!.category, 'accessibility');
  assert.equal(byRule.get('visual-diff')!.category, 'visual');
});

test('findings: duplicates are merged across viewports and pages', () => {
  const findings = buildFindings(busyRun());

  const consoleError = findings.find((f) => f.rule === 'console-error')!;
  assert.equal(consoleError.occurrences, 2);
  assert.deepEqual(consoleError.viewports, ['1440x900', '390x844']);

  const notFound = findings.find((f) => f.rule === 'http-error' && f.title.includes('/api/user'))!;
  assert.equal(notFound.page, `${ORIGIN}/`);
  assert.deepEqual(notFound.alsoSeenOn, [`${ORIGIN}/about`], 'the same broken request on two pages is one finding');

  const alt = findings.filter((f) => f.rule === 'missing-alt');
  assert.equal(alt.length, 1);
  assert.deepEqual(alt[0].viewports, ['1440x900', '390x844']);
});

test('findings: ordered blocker → major → minor, and the checklist follows the same order', () => {
  const report = buildReport(busyRun());
  const rank = { blocker: 0, major: 1, minor: 2 };
  const ranks = report.findings.map((f) => rank[f.severity]);
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b));
  assert.deepEqual(
    report.fixChecklist.map((item) => item.id),
    report.findings.map((f) => f.id),
  );
  assert.deepEqual(
    report.fixChecklist.map((item) => item.order),
    report.findings.map((_, index) => index + 1),
  );
  assert.equal(report.findings[0].severity, 'blocker');
});

test('findings: evidence points at the code, the request, the element and the screenshot', () => {
  const findings = buildFindings(busyRun());

  const consoleError = findings.find((f) => f.rule === 'console-error')!;
  assert.deepEqual(consoleError.evidence[0], {
    type: 'console',
    level: 'error',
    text: 'Failed to fetch user from /api/user | pipe',
    location: '/assets/app.js:42:7',
  });
  assert.ok(consoleError.evidence.some((e) => e.type === 'screenshot' && e.path === 'screens/index__1440x900.png'));

  const crash = findings.find((f) => f.rule === 'page-error')!;
  assert.match(crash.observed, /after clicking "Load more" \(`#buy-more`\) on `\/`/);
  assert.ok(crash.evidence.some((e) => e.type === 'action' && e.selector === '#buy-more'));
  assert.match(crash.suggestedFix, /\/assets\/app\.js:88:17/);

  const notFound = findings.find((f) => f.rule === 'http-error' && f.title.includes('/api/user'))!;
  assert.deepEqual(notFound.evidence[0], {
    type: 'network',
    method: 'GET',
    url: `${ORIGIN}/api/user`,
    status: 404,
    resourceType: 'fetch',
  });
  assert.match(notFound.suggestedFix, /`GET \/api\/user`/);

  const overflow = findings.find((f) => f.rule === 'horizontal-overflow')!;
  assert.ok(overflow.evidence.some((e) => e.type === 'selector' && e.selector === '.table'));

  const visual = findings.find((f) => f.rule === 'visual-diff')!;
  const diff = visual.evidence.find((e) => e.type === 'diff')!;
  assert.equal(diff.type === 'diff' && diff.path, 'diffs/index__390x844.diff.png');
  assert.match(visual.observed, /7\.25% of the pixels differ/);
  assert.match(visual.suggestedFix, /--update-baseline/);
});

test('finding ids are stable across runs, ports and ordering', () => {
  const first = buildFindings(busyRun('http://localhost:3000'));
  const second = buildFindings(busyRun('http://127.0.0.1:5173'));
  assert.deepEqual(first.map((f) => f.id).sort(), second.map((f) => f.id).sort());
  assert.equal(new Set(first.map((f) => f.id)).size, first.length, 'ids are unique');
  for (const finding of first) assert.match(finding.id, new RegExp(`^${finding.rule}-[0-9a-f]{8}$`));

  const shuffled = busyRun();
  shuffled.events.reverse();
  shuffled.layoutIssues.reverse();
  assert.deepEqual(buildFindings(shuffled).map((f) => f.id).sort(), first.map((f) => f.id).sort());
});

test('findingId: page-scoped ids depend on the path, global ids do not', () => {
  const a = findingId('horizontal-overflow', 'page', 'http://localhost:3000/a', 'document');
  assert.equal(a, findingId('horizontal-overflow', 'page', 'http://localhost:8080/a/', 'document'));
  assert.notEqual(a, findingId('horizontal-overflow', 'page', 'http://localhost:3000/b', 'document'));
  assert.equal(
    findingId('console-error', 'global', 'http://localhost:3000/a', 'boom'),
    findingId('console-error', 'global', 'http://localhost:3000/b', 'boom'),
  );
});

test('findings: errors seen while navigating to an audited page are not double counted', () => {
  const data = runData({
    events: [
      { ...load(`${ORIGIN}/about`), kind: 'console', level: 'error', text: 'about is broken' },
      { ...load(`${ORIGIN}/about`), viaNavigation: true, kind: 'console', level: 'error', text: 'about is broken' },
      { ...load(`${ORIGIN}/elsewhere`), viaNavigation: true, kind: 'console', level: 'error', text: 'only reachable by clicking' },
    ],
  });
  const findings = buildFindings(data);
  assert.equal(findings.length, 2);
  assert.equal(findings.find((f) => f.title.includes('about is broken'))!.occurrences, 1);
  assert.equal(findings.find((f) => f.title.includes('only reachable'))!.page, `${ORIGIN}/elsewhere`);
});

test('findings: a page that fails to load, and an entry page that errors, are blockers', () => {
  const failed = buildFindings(
    runData({ pages: [page('/', { outcome: 'load-failed', status: null, views: [], error: 'net::ERR_CONNECTION_REFUSED at http://localhost:3000/' })] }),
  );
  assert.equal(failed.length, 1);
  assert.equal(failed[0].rule, 'page-load-failed');
  const withRequestEvent = buildFindings(
    runData({
      pages: [page('/', { outcome: 'load-failed', status: null, views: [], error: 'net::ERR_CONNECTION_REFUSED' })],
      events: [{ ...load(`${ORIGIN}/`), kind: 'requestfailed', method: 'GET', url: `${ORIGIN}/`, failure: 'net::ERR_CONNECTION_REFUSED', resourceType: 'document' }],
    }),
  );
  assert.deepEqual(withRequestEvent.map((f) => f.rule), ['page-load-failed'], 'the failed document request is not reported twice');
  assert.equal(failed[0].severity, 'blocker');
  assert.match(failed[0].suggestedFix, /app is running/);

  const entry404 = buildFindings(
    runData({
      pages: [page('/', { outcome: 'http-error', status: 404 })],
      events: [{ ...load(`${ORIGIN}/`), kind: 'response', method: 'GET', url: `${ORIGIN}/`, status: 404, resourceType: 'document', isMainDocument: true }],
    }),
  );
  assert.equal(entry404[0].severity, 'blocker');

  const linked404 = buildFindings(
    runData({
      pages: [page('/'), page('/gone', { outcome: 'http-error', status: 404 })],
      events: [{ ...load(`${ORIGIN}/gone`), kind: 'response', method: 'GET', url: `${ORIGIN}/gone`, status: 404, resourceType: 'document', isMainDocument: true }],
    }),
  );
  assert.equal(linked404[0].severity, 'major');
  assert.match(linked404[0].suggestedFix, /`\/` links to it/);
});

test('findings: a click that throws is not also reported as a no-op', () => {
  const quiet = { ...interaction().change!, domMutations: 0, nodeDelta: 0, textChanged: false, requests: 0 };
  const noop = buildFindings(runData({ interactions: [interaction({ change: quiet })] }));
  assert.deepEqual(noop.map((f) => f.rule), ['no-op-control']);
  const threw = buildFindings(
    runData({ interactions: [interaction({ change: quiet, newErrors: { pageErrors: 1, consoleErrors: 0, badResponses: 0 } })] }),
  );
  assert.deepEqual(threw, []);
  const typed = buildFindings(runData({ interactions: [interaction({ change: quiet, action: 'fill', kind: 'input' })] }));
  assert.deepEqual(typed, [], 'only buttons are expected to do something');
});

test('report.json: summary, counts and machine-readable findings array', () => {
  const report = buildReport(busyRun());
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.tool.name, 'vibe-qa');
  assert.equal(report.summary.status, 'fail');
  assert.equal(report.summary.counts.total, report.findings.length);
  assert.equal(
    report.summary.counts.blocker + report.summary.counts.major + report.summary.counts.minor,
    report.findings.length,
  );
  assert.equal(report.summary.counts.blocker, 2);
  assert.equal(report.summary.pagesCrawled, 2);
  assert.deepEqual(report.summary.viewports, ['1440x900', '390x844']);
  assert.deepEqual(report.summary.interactions, { performed: 3, failed: 1, skipped: 3 });
  assert.equal(report.summary.screenshots, 4);
  assert.deepEqual(report.summary.visual, { compared: 4, changed: 1, newBaselines: 0, baselineUpdated: false });
  assert.equal(report.slowRequests.length, 1);

  const roundTripped = JSON.parse(JSON.stringify(report));
  assert.deepEqual(roundTripped.findings.length, report.findings.length);
  for (const finding of roundTripped.findings) {
    for (const key of ['id', 'rule', 'severity', 'category', 'title', 'page', 'viewports', 'observed', 'evidence', 'suggestedFix']) {
      assert.ok(key in finding, `finding is missing "${key}"`);
    }
    assert.ok(['blocker', 'major', 'minor'].includes(finding.severity));
  }
});

test('report.md: summary first, then checklist, then one section per finding', () => {
  const report = buildReport(busyRun());
  const markdown = renderMarkdown(report);

  assert.match(markdown, /^# vibe-qa report: FAIL\n/);
  assert.match(markdown, /- Result: \*\*FAIL\*\*: 2 blockers must be fixed/);
  assert.match(markdown, new RegExp(`- Findings: ${report.findings.length} \\(blocker 2, major \\d+, minor \\d+\\)`));
  assert.match(markdown, /\| blocker \| 2 \|/);

  const order = ['## Summary', '## How to use this report', '## Fix checklist', '## Findings', '## Pages crawled', '## Interactions', '## Visual regression', '## Run configuration'].map(
    (heading) => markdown.indexOf(heading),
  );
  assert.ok(order.every((index) => index >= 0), 'all sections present');
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'sections in the documented order');

  for (const [index, finding] of report.findings.entries()) {
    assert.ok(markdown.includes(`### ${finding.id}: `), `section for ${finding.id}`);
    assert.ok(markdown.includes(`${index + 1}. [ ] \`${finding.id}\` (${finding.severity})`), `checklist item for ${finding.id}`);
  }
  assert.equal((markdown.match(/^### [a-z-]+-[0-9a-f]{8}: /gm) ?? []).length, report.findings.length);
});

test('report.md: each finding section has id, severity, page, viewport, observation, evidence and fix', () => {
  const report = buildReport(busyRun());
  const markdown = renderMarkdown(report);
  const sections = markdown.split(/^### /m).slice(1).filter((section) => /^[a-z-]+-[0-9a-f]{8}: /.test(section));
  assert.equal(sections.length, report.findings.length);
  for (const section of sections) {
    assert.match(section, /- \*\*ID:\*\* `[a-z-]+-[0-9a-f]{8}`/);
    assert.match(section, /- \*\*Severity:\*\* (blocker|major|minor)/);
    assert.match(section, /- \*\*Page:\*\* http:\/\/localhost:3000\//);
    assert.match(section, /- \*\*Viewport:\*\* \d+x\d+/);
    assert.match(section, /\*\*Observed:\*\* \S/);
    assert.match(section, /\*\*Evidence:\*\*\n\n- /);
    assert.match(section, /\*\*Suggested fix:\*\* \S/);
  }

  assert.ok(markdown.includes('- Screenshot (1440x900): `screens/index__1440x900.png`'));
  assert.ok(markdown.includes('- Console log line: `[error] Failed to fetch user from /api/user | pipe` at `/assets/app.js:42:7`'));
  assert.ok(markdown.includes('- Network entry: `GET /api/user → 404` (fetch)'));
  assert.ok(markdown.includes('- Network entry: `GET https://cdn.example.com/lib.js → failed (net::ERR_NAME_NOT_RESOLVED)` (script)'));
  assert.ok(markdown.includes('- DOM selector: `.table`'));
  assert.ok(markdown.includes('- Triggered by: click on `#buy-more` ("Load more")'));
  assert.ok(markdown.includes('diff image `diffs/index__390x844.diff.png`'));
  assert.ok(markdown.includes('390x120@(0,64)'));
});

test('report.md: tables list pages, interactions, skipped controls with reasons, and visual results', () => {
  const markdown = renderMarkdown(buildReport(busyRun()));
  assert.ok(markdown.includes('| 1 | / | 200 | 0 | Title of / |'));
  assert.ok(markdown.includes('| / | 1440x900 | click | "Save" `#save` | 3 DOM mutations, visible text changed, 1 request |  |'));
  assert.ok(markdown.includes('### Skipped (3)'));
  assert.ok(markdown.includes('| "Delete account" `#delete` | button | destructive | label looks destructive ("delete") | / |'));
  assert.ok(markdown.includes('| "Log out" `nav > a:nth-of-type(4)` | link | destructive | label looks destructive ("logout") | / (+1 more) |'));
  assert.ok(markdown.includes('| / | 390x844 | changed | 7.25% | 1 | `diffs/index__390x844.diff.png` |'));
  assert.ok(markdown.includes('| GET /api/report | fetch | 200 | 2400ms | / |'));
  assert.ok(markdown.includes('- http://localhost:3000/logout (found on /): URL looks destructive'));
  assert.ok(markdown.includes('- Ignored 2 external link(s).'));
});

test('report.md: table cells cannot be broken by pipes or newlines in page content', () => {
  const data = runData({
    pages: [page('/', { title: 'A | B\nC' })],
    interactions: [interaction({ label: 'Yes | No', summary: 'dialog: "a|b"' })],
  });
  const markdown = renderMarkdown(buildReport(data));
  assert.ok(markdown.includes('| A \\| B C |'));
  assert.ok(markdown.includes('"Yes \\| No" `#save`'));
  for (const line of markdown.split('\n').filter((l) => l.startsWith('| 1 |'))) {
    assert.equal(line.replace(/\\\|/g, '').split('|').length, 9, line);
  }
});

test('report.md: describes the baseline situation', () => {
  const fresh = runData();
  for (const p of fresh.pages) for (const view of p.views) view.visual = { status: 'new-baseline', baselinePath: 'x' };
  assert.match(renderMarkdown(buildReport(fresh)), /no previous baseline; 4 screenshots saved as the new baseline/);

  const updated = runData();
  for (const p of updated.pages) for (const view of p.views) view.visual = { status: 'baseline-updated', baselinePath: 'x' };
  assert.match(renderMarkdown(buildReport(updated)), /baseline updated from this run/);

  assert.match(renderMarkdown(buildReport(runData())), /4 compared with the baseline, 0 changed/);
});

test('findTimingOutliers: absolute threshold, statistical outliers, one entry per request', () => {
  const entry = (url: string, durationMs: number): TimingEntry => ({
    pageUrl: `${ORIGIN}/`,
    viewport: '1440x900',
    method: 'GET',
    url,
    resourceType: 'fetch',
    status: 200,
    durationMs,
  });
  assert.deepEqual(findTimingOutliers([], 1000), []);
  assert.deepEqual(findTimingOutliers([entry('/a', 20), entry('/b', 999)], 1000), []);
  assert.deepEqual(
    findTimingOutliers([entry('/a', 20), entry('/slow', 1500), entry('/slow', 1800)], 1000).map((e) => e.durationMs),
    [1800],
    'the slowest sample of a repeated request wins',
  );
  const many = Array.from({ length: 12 }, (_, i) => entry(`/asset-${i}`, 20 + i));
  assert.deepEqual(
    findTimingOutliers([...many, entry('/api/heavy', 700)], 1000).map((e) => e.url),
    ['/api/heavy'],
    'far above the median, even though below the absolute threshold',
  );
  assert.deepEqual(findTimingOutliers([...many, entry('/api/ok', 90)], 1000), []);
});

test('store: run directories, report files and finding the latest run', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-qa-store-'));
  try {
    assert.equal(timestampName(new Date('2026-01-02T03:04:05.678Z')), '2026-01-02T03-04-05Z');
    assert.equal(findLatestRun(root), null);
    assert.equal(findLatestRun(join(root, 'missing')), null);

    const older = createRunDir(root, new Date('2026-01-02T03:04:05Z'));
    const sameSecond = createRunDir(root, new Date('2026-01-02T03:04:05Z'));
    const newer = createRunDir(root, new Date('2026-01-03T00:00:00Z'));
    assert.match(older, /2026-01-02T03-04-05Z$/);
    assert.match(sameSecond, /2026-01-02T03-04-05Z-2$/);
    assert.equal(findLatestRun(root), null, 'directories without a report do not count');

    writeReport(older, buildReport(runData()));
    assert.equal(findLatestRun(root)?.runDir, older);
    writeReport(sameSecond, buildReport(runData()));
    assert.equal(findLatestRun(root)?.runDir, sameSecond);
    const paths = writeReport(newer, buildReport(busyRun()));
    assert.equal(findLatestRun(root)?.runDir, newer);

    const json = JSON.parse(readFileSync(paths.jsonPath, 'utf8'));
    assert.equal(json.summary.status, 'fail');
    assert.ok(Array.isArray(json.findings));
    assert.match(readFileSync(paths.markdownPath, 'utf8'), /^# vibe-qa report: FAIL/);
    assert.match(readLatestReport(root, 'markdown')!.content, /^# vibe-qa report: FAIL/);
    assert.equal(JSON.parse(readLatestReport(root, 'json')!.content).summary.status, 'fail');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
