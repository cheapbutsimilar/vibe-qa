import { join, relative, resolve, sep } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page, type Response } from 'playwright';
import { PageCollector } from './collector.js';
import { resolveConfig, type QaInput } from './config.js';
import { exploreInteractions } from './interact.js';
import { evaluateLayout } from './layout.js';
import { callInPage } from './pageapi.js';
import { buildReport } from './report.js';
import { createRunDir, writeReport } from './store.js';
import {
  silentLogger,
  type Logger,
  type PageResult,
  type QaConfig,
  type Report,
  type RunData,
  type Viewport,
  type ViewResult,
} from './types.js';
import { classifyHref, isRiskyPath, isSameOrigin, normalizeUrl, pageSlug } from './url.js';
import { baselineFile, compareWithBaseline } from './visual.js';

/** Thrown when Chromium is not installed for the bundled Playwright version. */
export class BrowserUnavailableError extends Error {
  constructor(cause: string) {
    super(
      'Chromium is not installed for Playwright. Run `npx playwright install chromium` once, then retry.\n' +
        `(${cause})`,
    );
    this.name = 'BrowserUnavailableError';
  }
}

export interface RunResult {
  report: Report;
  runDir: string;
  markdownPath: string;
  jsonPath: string;
  /** 1 when the report contains blockers, 0 otherwise. */
  exitCode: 0 | 1;
}

interface QueueItem {
  url: string;
  depth: number;
  linkedFrom: string | null;
}

const posix = (path: string): string => path.split(sep).join('/');
const firstLine = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).split('\n')[0].trim();

async function launch(config: QaConfig): Promise<Browser> {
  try {
    return await chromium.launch({ headless: !config.headed });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/Executable doesn't exist|playwright install|browserType\.launch: Failed to find/i.test(message)) {
      throw new BrowserUnavailableError(firstLine(error));
    }
    throw error;
  }
}

/** Scrolls through the page once so lazy images and scroll-triggered content load before it is measured. */
async function autoScroll(page: Page): Promise<void> {
  await page
    .evaluate(async () => {
      const step = Math.max(200, window.innerHeight);
      const end = Math.min(document.documentElement.scrollHeight, step * 20);
      for (let y = step; y < end; y += step) {
        window.scrollTo(0, y);
        await new Promise((done) => setTimeout(done, 40));
      }
      window.scrollTo(0, 0);
    })
    .catch(() => {});
}

/**
 * Runs the full QA pass: crawl, collect runtime/network errors, explore controls,
 * check layout per viewport, screenshot and diff, then write `report.md` / `report.json`.
 */
export async function runQa(input: QaInput, logger: Logger = silentLogger): Promise<RunResult> {
  const config = resolveConfig(input);
  const startedAt = new Date();
  const outRoot = resolve(config.outDir);
  const baselineDir = resolve(config.baselineDir ?? join(outRoot, 'baseline'));
  const origin = new URL(config.url).origin;
  const entry = normalizeUrl(config.url) ?? config.url;

  const browser = await launch(config);
  const runDir = createRunDir(outRoot, startedAt);

  const data: RunData = {
    startedAt,
    finishedAt: startedAt,
    config,
    baselineDir,
    pages: [],
    events: [],
    timings: [],
    layoutIssues: [],
    interactions: [],
    skippedInteractions: [],
    skippedLinks: [],
    notes: [],
  };

  const contexts = new Map<string, BrowserContext>();
  const blockedNavigations: string[] = [];

  try {
    for (const viewport of config.viewports) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        ignoreHTTPSErrors: true,
      });
      context.setDefaultTimeout(config.timeoutMs);
      // Origin guard: the crawl must never navigate a tab away from the app under test.
      await context.route(
        (url) => url.origin !== origin,
        async (route) => {
          const request = route.request();
          let topLevelNavigation = false;
          try {
            topLevelNavigation = request.isNavigationRequest() && request.frame().parentFrame() === null;
          } catch {
            topLevelNavigation = request.isNavigationRequest();
          }
          try {
            if (topLevelNavigation) {
              blockedNavigations.push(request.url());
              await route.abort('aborted');
            } else {
              await route.continue();
            }
          } catch {
            /* the page was closed while the request was pending */
          }
        },
      );
      contexts.set(viewport.label, context);
    }

    const queue: QueueItem[] = [{ url: entry, depth: 0, linkedFrom: null }];
    const known = new Set<string>([entry]);
    const verifiedLinks = new Set<string>();
    const ignoredLinks = { external: 0, other: 0, tooDeep: 0 };
    const riskyLinks = new Set<string>();

    const enqueue = (rawHref: string, baseUrl: string, from: QueueItem): void => {
      const link = classifyHref(rawHref, baseUrl);
      if (link.kind === 'external') {
        ignoredLinks.external++;
        return;
      }
      if (link.kind !== 'internal' || !link.url) {
        if (link.kind !== 'anchor') ignoredLinks.other++;
        return;
      }
      if (known.has(link.url)) return;
      if (isRiskyPath(link.url)) {
        if (!riskyLinks.has(link.url)) {
          riskyLinks.add(link.url);
          data.skippedLinks.push({
            url: link.url,
            foundOn: from.url,
            reason: 'URL looks destructive or session-ending (logout/delete/…), not requested',
          });
        }
        return;
      }
      if (from.depth + 1 > config.depth) {
        ignoredLinks.tooDeep++;
        return;
      }
      known.add(link.url);
      queue.push({ url: link.url, depth: from.depth + 1, linkedFrom: from.url });
    };

    const auditView = async (
      item: QueueItem,
      result: PageResult,
      viewport: Viewport,
      index: number,
      seenKeys: Set<string>,
      page: Page,
      collector: PageCollector,
    ): Promise<void> => {
      const started = Date.now();
      const blockedBefore = blockedNavigations.length;
      let response: Response | null = null;
      try {
        response = await page.goto(item.url, { waitUntil: 'load', timeout: config.timeoutMs });
      } catch (error) {
        const message = firstLine(error);
        if (blockedNavigations.length > blockedBefore || collector.foreignNavigation) {
          // The app sent the browser to another origin; whether that site answers is not our concern.
          result.outcome = 'external-redirect';
          result.finalUrl = collector.foreignNavigation ?? blockedNavigations[blockedNavigations.length - 1];
          return;
        }
        const readyState = await page.evaluate(() => document.readyState).catch(() => null);
        if (/Timeout/i.test(message) && readyState && readyState !== 'loading' && page.url() !== 'about:blank') {
          data.notes.push(
            `${item.url} (${viewport.label}): the load event did not fire within ${config.timeoutMs}ms; the partially loaded page was audited.`,
          );
        } else {
          result.outcome = 'load-failed';
          result.error = message;
          return;
        }
      }
      await collector.waitForQuiet(Math.min(config.timeoutMs, 3000), 400);

      const landed = page.url();
      if (!isSameOrigin(landed, origin)) {
        result.outcome = 'external-redirect';
        result.finalUrl = landed;
        return;
      }
      const finalUrl = normalizeUrl(landed) ?? landed;
      if (index === 0) {
        result.finalUrl = finalUrl;
        result.status = response?.status() ?? null;
        result.title = await page.title().catch(() => '');
        if (finalUrl !== item.url) {
          if (known.has(finalUrl)) {
            // Redirects to a page that is (or will be) audited under its own URL.
            result.outcome = 'redirected';
            return;
          }
          known.add(finalUrl);
        }
      }

      const slug = pageSlug(item.url);
      const screenshotRel = `screens/${slug}__${viewport.label}.png`;
      const view: ViewResult = {
        viewport: viewport.label,
        screenshot: null,
        loadMs: Date.now() - started,
        scrollWidth: null,
        clientWidth: null,
        visual: null,
      };
      result.views.push(view);

      const takeScreenshot = async (): Promise<boolean> => {
        try {
          await page.screenshot({
            path: join(runDir, screenshotRel),
            fullPage: true,
            animations: 'disabled',
            caret: 'hide',
            timeout: config.timeoutMs,
          });
          view.screenshot = screenshotRel;
          return true;
        } catch (error) {
          data.notes.push(`${item.url} (${viewport.label}): screenshot failed: ${firstLine(error)}`);
          return false;
        }
      };

      const status = response?.status() ?? null;
      if (status !== null && status >= 400) {
        // An error page: keep a screenshot as evidence, but its layout and controls are not the app's.
        result.outcome = 'http-error';
        await takeScreenshot();
        return;
      }

      await autoScroll(page);
      await collector.waitForQuiet(1500, 200);

      if (index === 0) {
        try {
          const { baseUrl, hrefs } = await callInPage(page, 'collectLinks');
          result.linksFound = hrefs.length;
          for (const href of hrefs) enqueue(href, baseUrl, item);
        } catch (error) {
          data.notes.push(`${item.url}: could not read links: ${firstLine(error)}`);
        }
      }

      const shot = await takeScreenshot();

      try {
        const snapshot = await callInPage(page, 'collectLayout', 40);
        view.scrollWidth = snapshot.scrollWidth;
        view.clientWidth = snapshot.clientWidth;
        if (snapshot.truncated) {
          data.notes.push(`${item.url} (${viewport.label}): very large DOM, layout checks covered only part of it.`);
        }
        for (const issue of evaluateLayout(snapshot)) {
          data.layoutIssues.push({
            ...issue,
            pageUrl: item.url,
            viewport: viewport.label,
            screenshot: view.screenshot,
          });
        }
      } catch (error) {
        data.notes.push(`${item.url} (${viewport.label}): layout checks failed: ${firstLine(error)}`);
      }

      if (shot) {
        const baselinePath = baselineFile(baselineDir, slug, viewport.label);
        const diffRel = `diffs/${slug}__${viewport.label}.diff.png`;
        view.visual = compareWithBaseline({
          currentPath: join(runDir, screenshotRel),
          baselinePath,
          baselineRelativePath: posix(relative(runDir, baselinePath)),
          diffPath: join(runDir, diffRel),
          diffRelativePath: diffRel,
          updateBaseline: config.updateBaseline,
        });
      }

      if (config.interact) {
        const outcome = await exploreInteractions({
          page,
          collector,
          pageUrl: item.url,
          origin,
          viewport: viewport.label,
          timeoutMs: config.timeoutMs,
          maxActions: config.maxActions,
          seenKeys,
          verifiedLinks,
          logger,
        });
        data.interactions.push(...outcome.results);
        data.skippedInteractions.push(...outcome.skipped);
        // Client-side routes reached by clicking are crawl candidates too.
        for (const url of outcome.discoveredUrls) enqueue(url, item.url, item);
      }
    };

    while (queue.length > 0 && data.pages.length < config.maxPages) {
      const item = queue.shift()!;
      logger.info(`[${data.pages.length + 1}/${config.maxPages}] ${item.url}`);
      const result: PageResult = {
        url: item.url,
        finalUrl: item.url,
        depth: item.depth,
        linkedFrom: item.linkedFrom,
        status: null,
        title: '',
        outcome: 'ok',
        linksFound: 0,
        views: [],
      };
      const seenKeys = new Set<string>();

      for (const [index, viewport] of config.viewports.entries()) {
        const page = await contexts.get(viewport.label)!.newPage();
        const collector = new PageCollector(page, { pageUrl: item.url, viewport: viewport.label, phase: 'load' });
        try {
          await auditView(item, result, viewport, index, seenKeys, page, collector);
        } catch (error) {
          data.notes.push(`${item.url} (${viewport.label}): audit aborted: ${firstLine(error)}`);
        } finally {
          data.events.push(...collector.events);
          data.timings.push(...collector.timings);
          collector.dispose();
          await page.close().catch(() => {});
        }
        if (result.outcome !== 'ok') break;
      }

      if (result.outcome === 'redirected') {
        data.notes.push(`${item.url} redirects to ${result.finalUrl}, which is audited separately.`);
      } else if (result.outcome === 'external-redirect' && item.depth > 0) {
        data.notes.push(`${item.url} redirects to another origin (${result.finalUrl}) and was not audited.`);
      }
      data.pages.push(result);
    }

    if (queue.length > 0) {
      data.notes.push(
        `${queue.length} discovered page${queue.length === 1 ? ' was' : 's were'} not crawled because --max-pages (${config.maxPages}) was reached: ` +
          `${queue
            .slice(0, 8)
            .map((item) => item.url)
            .join(', ')}${queue.length > 8 ? ', …' : ''}`,
      );
    }
    if (ignoredLinks.tooDeep > 0) {
      data.notes.push(`${ignoredLinks.tooDeep} link(s) were beyond --depth ${config.depth} and were not followed.`);
    }
    if (ignoredLinks.external + ignoredLinks.other > 0) {
      data.notes.push(
        `Ignored ${ignoredLinks.external} external link(s) and ${ignoredLinks.other} non-page link(s) (mailto:, tel:, downloads, …).`,
      );
    }
  } finally {
    for (const context of contexts.values()) await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }

  data.finishedAt = new Date();
  const report = buildReport(data);
  const paths = writeReport(runDir, report);
  return { report, ...paths, exitCode: report.summary.counts.blocker > 0 ? 1 : 0 };
}
