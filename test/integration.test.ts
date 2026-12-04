import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runQa, type RunResult } from '../src/runner.js';
import type { Finding, Report, RuleId } from '../src/types.js';
import { startFixture, type Fixture } from './fixture/server.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

let fixture: Fixture;
let outRoot: string;
let full: RunResult;
let report: Report;

const byRule = (rule: RuleId, source: Report = report): Finding[] => source.findings.filter((f) => f.rule === rule);
const path = (url: string): string => url.replace(fixture.url, '') || '/';

before(
  async () => {
    fixture = await startFixture();
    outRoot = mkdtempSync(join(tmpdir(), 'vibe-qa-it-'));
    full = await runQa({ url: fixture.url, outDir: outRoot });
    report = full.report;
  },
  { timeout: 180_000 },
);

after(async () => {
  await fixture?.close();
  if (outRoot) rmSync(outRoot, { recursive: true, force: true });
});

test('reports the deliberate console error', () => {
  const [finding, ...rest] = byRule('console-error');
  assert.ok(finding, 'expected a console-error finding');
  assert.deepEqual(rest, []);
  assert.equal(finding.severity, 'major');
  assert.equal(path(finding.page), '/');
  assert.match(finding.title, /fixture: deliberate console error/);
  const line = finding.evidence.find((e) => e.type === 'console');
  assert.ok(line && line.type === 'console');
  assert.equal(line.text, 'fixture: deliberate console error');
  assert.match(line.location ?? '', /^\/:\d+:\d+$/);
  assert.deepEqual(finding.viewports, ['1440x900', '390x844']);
});

test('reports the fetch that returns 404', () => {
  const finding = byRule('http-error').find((f) => f.title.includes('/api/missing'));
  assert.ok(finding, 'expected an http-error finding for /api/missing');
  assert.equal(finding.severity, 'major');
  assert.equal(finding.category, 'network');
  assert.match(finding.title, /GET \/api\/missing → 404 Not Found \(fetch\)/);
  const entry = finding.evidence.find((e) => e.type === 'network');
  assert.ok(entry && entry.type === 'network');
  assert.equal(entry.status, 404);
  assert.equal(entry.method, 'GET');
  assert.equal(entry.resourceType, 'fetch');
  assert.match(finding.suggestedFix, /\/api\/missing/);
});

test('reports the overflowing div at desktop and mobile viewports', () => {
  const [overflow] = byRule('horizontal-overflow');
  assert.ok(overflow, 'expected a horizontal-overflow finding');
  assert.equal(overflow.severity, 'major');
  assert.equal(path(overflow.page), '/');
  assert.deepEqual(overflow.viewports, ['1440x900', '390x844']);
  assert.match(overflow.observed, /At 1440x900: .*scrollWidth is 2016px but clientWidth is 1440px/s);
  assert.match(overflow.observed, /At 390x844: .*scrollWidth is 2016px but clientWidth is 390px/s);
  assert.ok(overflow.evidence.some((e) => e.type === 'selector' && e.selector === '#wide'));
  assert.ok(overflow.evidence.some((e) => e.type === 'screenshot' && e.viewport === '390x844'));

  const [element] = byRule('element-outside-viewport');
  assert.ok(element);
  assert.match(element.title, /#wide/);
  assert.equal(byRule('horizontal-overflow').length, 1, 'only the home page overflows');

  const home = report.pages[0];
  assert.deepEqual(
    home.views.map((v) => [v.viewport, v.scrollWidth, v.clientWidth]),
    [
      ['1440x900', 2016, 1440],
      ['390x844', 2016, 390],
    ],
  );
});

test('an exception thrown by a click is a blocker and fails the run', () => {
  const [crash, ...rest] = byRule('page-error');
  assert.ok(crash, 'expected a page-error finding');
  assert.deepEqual(rest, []);
  assert.equal(crash.severity, 'blocker');
  assert.match(crash.title, /fixture: crash button exploded/);
  assert.match(crash.observed, /after clicking "Crash" \(`#crash`\)/);
  assert.ok(crash.evidence.some((e) => e.type === 'action' && e.selector === '#crash'));
  assert.ok(crash.evidence.some((e) => e.type === 'error' && /crash button exploded/.test(e.stack ?? '')));

  assert.equal(report.summary.status, 'fail');
  assert.equal(report.summary.counts.blocker, 1);
  assert.equal(full.exitCode, 1);
  assert.equal(report.findings[0].id, crash.id, 'blockers come first');
  assert.equal(report.fixChecklist[0].id, crash.id);
});

test('crawls same-origin pages breadth-first, once each, within depth', () => {
  const crawled = report.pages.map((p) => path(p.url));
  assert.equal(crawled[0], '/');
  for (const expected of ['/about', '/layout', '/slow', '/about/team', '/does-not-exist', '/away']) {
    assert.ok(crawled.includes(expected), `expected ${expected} to be crawled, got ${crawled.join(', ')}`);
  }
  assert.equal(new Set(crawled).size, crawled.length, 'no page is crawled twice');
  assert.ok(crawled.indexOf('/about') < crawled.indexOf('/about/team'), 'breadth-first order');
  assert.ok(!crawled.includes('/deep/page'), 'depth 3 is beyond the default --depth 2');
  assert.ok(crawled.every((p) => !p.startsWith('http')), 'never leaves the origin');
  assert.deepEqual(
    report.pages.map((p) => p.depth),
    [...report.pages.map((p) => p.depth)].sort((a, b) => a - b),
  );
  assert.equal(report.pages.find((p) => path(p.url) === '/about/team')?.depth, 2);
  assert.equal(report.pages.find((p) => path(p.url) === '/about')?.linkedFrom, `${fixture.url}/`);
});

test('a link to a missing page is reported as a broken page', () => {
  const dead = byRule('http-error').find((f) => f.title.includes('/does-not-exist'));
  assert.ok(dead);
  assert.equal(dead.severity, 'major');
  assert.match(dead.suggestedFix, /`\/` links to it/);
  assert.equal(report.pages.find((p) => path(p.url) === '/does-not-exist')?.outcome, 'http-error');
});

test('never triggers destructive actions and says what it skipped and why', () => {
  assert.equal(fixture.state.deleteCalls, 0, 'the "Delete account" button must never be clicked');
  assert.equal(fixture.state.logoutCalls, 0, '/logout must never be requested');
  assert.equal(fixture.state.hits.get('/logout'), undefined);

  const skipped = new Map(report.skippedInteractions.map((s) => [s.label, s]));
  assert.equal(skipped.get('Delete account')?.code, 'destructive-label');
  assert.equal(skipped.get('Delete account')?.risk, 'destructive');
  assert.match(skipped.get('Delete account')?.reason ?? '', /delete/);
  assert.equal(skipped.get('Log out')?.code, 'destructive-label');
  assert.equal(skipped.get('External site')?.code, 'external-link');
  assert.equal(skipped.get('Mail us')?.code, 'non-http-link');

  assert.ok(report.skippedLinks.some((l) => l.url.endsWith('/logout')));
  assert.ok(!report.interactions.some((i) => /Delete|Log out|External|Mail/.test(i.label)));
});

test('stays on the origin: a redirect to another site is recorded, not audited', () => {
  const away = report.pages.find((p) => path(p.url) === '/away');
  assert.ok(away, 'the redirecting URL itself is same-origin and gets visited');
  assert.equal(away.outcome, 'external-redirect');
  assert.equal(away.finalUrl, `${fixture.elsewhereUrl}/landing`);
  assert.deepEqual(away.views, []);
  assert.ok(report.notes.some((note) => note.includes('/away redirects to another origin')));

  // Nothing that happens on the other site is reported…
  const serialized = JSON.stringify(report.findings);
  assert.ok(!serialized.includes('elsewhere'), 'no finding mentions the other origin');
  assert.ok(!report.pages.some((p) => p.url.startsWith(fixture.elsewhereUrl)));
  // …and nothing there is crawled or clicked.
  assert.equal(fixture.elsewhereHits.get('/deeper'), undefined);
  assert.equal(fixture.elsewhereHits.get('/clicked'), undefined);
  assert.ok((fixture.elsewhereHits.get('/landing') ?? 0) <= 2, 'only the redirects themselves reached the other site');
});

test('activates safe controls once and records the state change', () => {
  const home = report.interactions.filter((i) => path(i.pageUrl) === '/');
  const bySelector = new Map(home.map((i) => [i.selector, i]));
  assert.equal(home.length, new Set(home.map((i) => i.selector)).size, 'each control is activated once');

  const counter = bySelector.get('#counter');
  assert.ok(counter);
  assert.equal(counter.status, 'ok');
  assert.equal(counter.change?.textChanged, true);
  assert.ok((counter.change?.domMutations ?? 0) >= 1);
  assert.equal(counter.change?.urlChanged, false);

  const disclosure = bySelector.get('#more > summary');
  assert.ok(disclosure);
  assert.equal(disclosure.kind, 'disclosure');
  assert.ok((disclosure.change?.domMutations ?? 0) >= 1);

  const input = home.find((i) => i.action === 'fill');
  assert.ok(input);
  assert.equal(input.change?.formStateChanged, true);

  const search = bySelector.get('#search > button');
  assert.ok(search);
  assert.equal(search.risk, 'caution');
  assert.equal(search.change?.urlChanged, true);
  assert.match(search.change?.urlAfter ?? '', /\/search\?q=vibe-qa\+test$/);
  assert.match(search.summary, /URL → \/search\?q=vibe-qa\+test/);

  const crash = bySelector.get('#crash');
  assert.ok(crash);
  assert.equal(crash.newErrors.pageErrors, 1);

  assert.ok(home.some((i) => i.kind === 'link' && /URL → \/about/.test(i.summary)));
  assert.ok(report.interactions.every((i) => i.viewport === '1440x900'), 'controls already exercised at desktop are not repeated on mobile');
});

test('a button without any effect is flagged, a button that throws is not', () => {
  const noop = byRule('no-op-control');
  assert.equal(noop.length, 1);
  assert.match(noop[0].title, /Does nothing/);
  assert.equal(noop[0].severity, 'minor');
});

test('layout checks on the /layout page', () => {
  const on = (rule: RuleId): Finding[] => byRule(rule).filter((f) => path(f.page) === '/layout');

  const [header] = on('fixed-header-overlap');
  assert.ok(header, 'expected fixed-header-overlap');
  assert.match(header.title, /#topbar/);
  assert.ok(header.evidence.some((e) => e.type === 'selector' && e.selector === '#topbar'));
  assert.match(header.suggestedFix, /padding-top: 60px/);

  const [zero] = on('zero-size-clickable');
  assert.ok(zero, 'expected zero-size-clickable');
  assert.match(zero.title, /#invisible/);

  const [clipped] = on('text-clipped');
  assert.ok(clipped, 'expected text-clipped');
  assert.match(clipped.title, /#clipped/);

  const [blocked] = on('interaction-failed');
  assert.ok(blocked, 'expected interaction-failed for the covered button');
  assert.equal(blocked.severity, 'major');
  assert.match(blocked.observed, /<header id="topbar"/);

  assert.deepEqual(on('horizontal-overflow'), []);
});

test('image checks: natural size 0 and missing alt', () => {
  const [broken] = byRule('broken-image');
  assert.ok(broken);
  assert.match(broken.title, /\/missing\.png/);
  assert.ok(broken.evidence.some((e) => e.type === 'selector' && e.selector === '#broken'));
  assert.ok(byRule('http-error').some((f) => f.title.includes('/missing.png')));

  const alt = byRule('missing-alt');
  assert.equal(alt.length, 1);
  assert.match(alt[0].title, /#no-alt/);
  assert.equal(alt[0].category, 'accessibility');
});

test('request timing outliers are captured', () => {
  const [slow] = byRule('slow-request');
  assert.ok(slow, 'expected a slow-request finding');
  assert.match(slow.title, /GET \/api\/slow took \d{4}ms/);
  assert.equal(report.slowRequests[0].url, `${fixture.url}/api/slow`);
  assert.ok(report.slowRequests[0].durationMs >= 1200);
});

test('pages without defects produce no findings', () => {
  for (const clean of ['/about', '/about/team']) {
    const findings = report.findings.filter((f) => path(f.page) === clean);
    assert.deepEqual(findings.map((f) => f.id), [], `${clean} should be clean`);
  }
});

test('writes report.md, report.json and full-page screenshots per page and viewport', () => {
  assert.ok(existsSync(full.markdownPath));
  assert.ok(existsSync(full.jsonPath));
  assert.match(full.runDir, /\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/);
  assert.equal(join(full.runDir, 'report.md'), full.markdownPath);

  const onDisk = JSON.parse(readFileSync(full.jsonPath, 'utf8')) as Report;
  assert.deepEqual(onDisk.findings.map((f) => f.id), report.findings.map((f) => f.id));
  assert.equal(onDisk.summary.status, 'fail');

  const markdown = readFileSync(full.markdownPath, 'utf8');
  assert.match(markdown, /^# vibe-qa report: FAIL/);
  for (const finding of report.findings) assert.ok(markdown.includes(`### ${finding.id}: `));
  assert.match(markdown, /## Fix checklist\n\n1\. \[ \] `page-error-/);

  for (const page of report.pages) {
    if (page.outcome === 'external-redirect') continue;
    assert.ok(page.views.length >= 1, `${page.url} was captured`);
    for (const view of page.views) {
      assert.ok(view.screenshot, `${page.url} ${view.viewport} has a screenshot`);
      assert.match(view.screenshot, /^screens\/[\w.-]+__\d+x\d+\.png$/);
      const file = readFileSync(join(full.runDir, view.screenshot));
      assert.ok(file.subarray(0, 4).equals(PNG_SIGNATURE));
      const [viewportWidth, viewportHeight] = view.viewport.split('x').map(Number);
      const pngWidth = file.readUInt32BE(16);
      const pngHeight = file.readUInt32BE(20);
      // Full-page capture: at least the viewport, and as wide as the page when it overflows.
      assert.equal(pngWidth, path(page.url) === '/' ? 2016 : viewportWidth);
      assert.ok(pngHeight >= viewportHeight);
    }
  }
  const ok = report.pages.filter((p) => p.outcome === 'ok');
  assert.ok(ok.every((p) => p.views.length === 2), 'audited pages are captured at both viewports');
  assert.equal(report.summary.screenshots, readdirSync(join(full.runDir, 'screens')).length);

  for (const finding of report.findings) {
    for (const evidence of finding.evidence) {
      if (evidence.type === 'screenshot') assert.ok(existsSync(join(full.runDir, evidence.path)), evidence.path);
    }
  }
});

test('finding ids are identical on a second run', { timeout: 120_000 }, async () => {
  const again = await runQa({ url: fixture.url, outDir: mkdtempSync(join(outRoot, 'again-')) });
  assert.deepEqual(again.report.findings.map((f) => f.id).sort(), report.findings.map((f) => f.id).sort());
});

test('visual regression: baseline, diff with regions, and --update-baseline', { timeout: 120_000 }, async () => {
  const quick = { url: fixture.url, outDir: outRoot, maxPages: 1, interact: false } as const;

  // The full run above had no baseline, so it created one.
  assert.equal(report.summary.visual.compared, 0);
  assert.ok(report.summary.visual.newBaselines >= 8);
  assert.ok(existsSync(join(outRoot, 'baseline', 'index__1440x900.png')));
  assert.deepEqual(byRule('visual-diff'), []);

  // Same page again: nothing changed.
  const same = await runQa(quick);
  assert.deepEqual(same.report.summary.visual, { compared: 2, changed: 0, newBaselines: 0, baselineUpdated: false });
  assert.deepEqual(byRule('visual-diff', same.report), []);
  assert.equal(same.exitCode, 0, 'no blockers without interactions');
  assert.equal(same.report.summary.status, 'pass');

  // Change the colour of a 200x120 box on the home page.
  fixture.state.variant = 'b';
  try {
    const changed = await runQa(quick);
    assert.equal(changed.report.summary.visual.changed, 2);
    const [diff, ...rest] = byRule('visual-diff', changed.report);
    assert.ok(diff, 'expected a visual-diff finding');
    assert.deepEqual(rest, []);
    assert.deepEqual(diff.viewports, ['1440x900', '390x844']);
    const evidence = diff.evidence.filter((e) => e.type === 'diff');
    assert.equal(evidence.length, 2);
    for (const item of evidence) {
      assert.ok(item.type === 'diff');
      assert.ok(item.changedPercent > 0 && item.changedPercent < 5, `changed ${item.changedPercent}%`);
      assert.equal(item.regions.length, 1);
      const [region] = item.regions;
      assert.equal(region.width, 200);
      assert.equal(region.height, 120);
      assert.equal(region.changedPixels, 200 * 120);
      assert.equal(region.x, 16);
      assert.ok(item.path && existsSync(join(changed.runDir, item.path)), 'diff image is written');
      assert.ok(existsSync(join(changed.runDir, item.baseline)), 'baseline path resolves from the report directory');
    }
    const markdown = readFileSync(changed.markdownPath, 'utf8');
    assert.match(markdown, /\| \/ \| 1440x900 \| changed \| \d+\.\d+% \| 1 \| `diffs\/index__1440x900\.diff\.png` \|/);

    // Accept the new look.
    const accepted = await runQa({ ...quick, updateBaseline: true });
    assert.equal(accepted.report.summary.visual.baselineUpdated, true);
    assert.deepEqual(byRule('visual-diff', accepted.report), []);

    const after = await runQa(quick);
    assert.equal(after.report.summary.visual.changed, 0);
    assert.equal(after.report.summary.visual.compared, 2);
  } finally {
    fixture.state.variant = 'a';
  }
});

test('--baseline points the comparison at another directory', { timeout: 60_000 }, async () => {
  const baselineDir = join(outRoot, 'golden');
  const first = await runQa({ url: fixture.url, outDir: outRoot, baselineDir, maxPages: 1, interact: false, viewports: '800x600' });
  assert.equal(first.report.summary.visual.newBaselines, 1);
  assert.ok(existsSync(join(baselineDir, 'index__800x600.png')));
  assert.deepEqual(first.report.summary.viewports, ['800x600']);
  const second = await runQa({ url: fixture.url, outDir: outRoot, baselineDir, maxPages: 1, interact: false, viewports: '800x600' });
  assert.equal(second.report.summary.visual.compared, 1);
});

test('--max-pages and --depth limit the crawl', { timeout: 60_000 }, async () => {
  const limited = await runQa({ url: fixture.url, outDir: outRoot, maxPages: 2, interact: false, viewports: '800x600' });
  assert.equal(limited.report.pages.length, 2);
  assert.ok(limited.report.notes.some((note) => /not crawled because --max-pages \(2\)/.test(note)));

  const shallow = await runQa({ url: fixture.url, outDir: outRoot, depth: 0, interact: false, viewports: '800x600' });
  assert.deepEqual(shallow.report.pages.map((p) => path(p.url)), ['/']);
});

test('an unreachable app is a blocker, not a crash', { timeout: 60_000 }, async () => {
  const result = await runQa({ url: 'http://127.0.0.1:9', outDir: outRoot, timeoutMs: 5000 });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.pages[0].outcome, 'load-failed');
  assert.equal(result.report.findings.length, 1);
  assert.equal(result.report.findings[0].rule, 'page-load-failed');
  assert.equal(result.report.findings[0].severity, 'blocker');
  assert.ok(existsSync(result.markdownPath));
});

// ---------------------------------------------------------------------------
// The real entry points: CLI process and MCP server over stdio
// ---------------------------------------------------------------------------

function runCli(args: string[], cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('CLI: exit code 1 with blockers, 0 without, 2 on usage errors', { timeout: 120_000 }, async () => {
  const cwd = mkdtempSync(join(outRoot, 'cli-'));

  const failing = await runCli([fixture.url, '--max-pages', '1', '--viewports', '1024x768'], cwd);
  assert.equal(failing.code, 1, failing.stderr);
  assert.match(failing.stdout, /FAIL {2}1 blocker/);
  assert.match(failing.stdout, /Report \(Markdown\): vibe-qa-out\/[\dTZ-]+\/report\.md/);
  assert.ok(existsSync(join(cwd, 'vibe-qa-out')), 'default output directory is ./vibe-qa-out');

  const passing = await runCli([fixture.url, '--max-pages', '1', '--no-interact', '--json', '--out', 'custom-out'], cwd);
  assert.equal(passing.code, 0, passing.stderr);
  const json = JSON.parse(passing.stdout) as Report;
  assert.equal(json.summary.status, 'pass');
  assert.equal(json.summary.counts.blocker, 0);
  assert.ok(json.summary.counts.major >= 3);
  assert.ok(json.findings.some((f) => f.rule === 'console-error'));
  assert.equal(readdirSync(join(cwd, 'custom-out')).filter((name) => name !== 'baseline').length, 1);

  const usage = await runCli([], cwd);
  assert.equal(usage.code, 2);
  assert.match(usage.stderr, /Missing <url>/);

  const help = await runCli(['--help'], cwd);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /npx vibe-qa <url>/);
});

test('MCP server: run_qa and read_last_report over stdio', { timeout: 120_000 }, async () => {
  const cwd = mkdtempSync(join(outRoot, 'mcp-'));
  const child = spawn(process.execPath, [CLI, 'mcp'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map<number, (message: any) => void>();
  let buffer = '';
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  let nextId = 1;
  const request = (method: string, params?: unknown): Promise<any> => {
    const id = nextId++;
    const reply = new Promise<any>((resolve) => waiting.set(id, resolve));
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return reply;
  };

  try {
    const init = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'integration-test', version: '0' },
    });
    assert.equal(init.result.serverInfo.name, 'vibe-qa');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const tools = await request('tools/list');
    assert.deepEqual(tools.result.tools.map((t: any) => t.name), ['run_qa', 'read_last_report']);

    const empty = await request('tools/call', { name: 'read_last_report', arguments: {} });
    assert.equal(empty.result.isError, true);

    const run = await request('tools/call', {
      name: 'run_qa',
      arguments: { url: fixture.url, maxPages: 1, viewports: ['1024x768'] },
    });
    assert.notEqual(run.result.isError, true, run.result.content?.[0]?.text);
    const text: string = run.result.content[0].text;
    assert.equal(run.result.content[0].type, 'text');
    assert.match(text, /^Report directory: .*vibe-qa-out/);
    assert.match(text, /# vibe-qa report: FAIL/);
    assert.match(text, /page-error-[0-9a-f]{8}/);
    assert.match(text, /fixture: deliberate console error/);
    assert.match(text, /GET \/api\/missing → 404/);
    assert.match(text, /horizontal-overflow-[0-9a-f]{8}/);

    const markdown = await request('tools/call', { name: 'read_last_report', arguments: {} });
    assert.notEqual(markdown.result.isError, true);
    assert.match(markdown.result.content[0].text, /# vibe-qa report: FAIL/);

    const json = await request('tools/call', { name: 'read_last_report', arguments: { format: 'json' } });
    const parsed = JSON.parse(json.result.content[0].text) as Report;
    assert.equal(parsed.summary.status, 'fail');
    assert.ok(parsed.findings.some((f) => f.rule === 'horizontal-overflow'));
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.on('close', resolve));
  }
  assert.equal(child.exitCode, 0, 'the server exits cleanly when stdin closes');
});
