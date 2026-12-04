import type { Dialog, Download, Page } from 'playwright';
import type { PageCollector } from './collector.js';
import type { PageSnapshot } from './inpage.js';
import { callInPage } from './pageapi.js';
import { classifyElement, elementKey, type ElementDescriptor, type RiskDecision } from './risk.js';
import type { ActionRef, InteractionChange, InteractionResult, Logger, SkippedInteraction } from './types.js';
import { classifyHref, isSameOrigin, normalizeUrl } from './url.js';

export interface ExploreOptions {
  page: Page;
  collector: PageCollector;
  /** URL of the page under test; the page is reloaded to this URL whenever its state is dirty. */
  pageUrl: string;
  origin: string;
  viewport: string;
  timeoutMs: number;
  maxActions: number;
  /** Controls already exercised on this page at another viewport. */
  seenKeys: Set<string>;
  /** Internal link targets already click-verified anywhere in the run. */
  verifiedLinks: Set<string>;
  logger: Logger;
}

export interface ExploreOutcome {
  results: InteractionResult[];
  skipped: SkippedInteraction[];
  /** Same-origin URLs the page navigated to as a result of an interaction. */
  discoveredUrls: string[];
}

const MAX_CANDIDATES = 250;

function describeChange(change: InteractionChange, pageUrl: string): string {
  const parts: string[] = [];
  if (change.urlChanged) {
    let to = change.urlAfter;
    if (isSameOrigin(to, pageUrl)) {
      const parsed = new URL(to);
      to = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    parts.push(`URL → ${to}`);
  } else if (change.documentReplaced) {
    parts.push('page reloaded');
  }
  if (change.dialogs.length > 0) parts.push(`dialog: "${change.dialogs[0].slice(0, 80)}"`);
  if (change.dialogsOpened > 0) parts.push('modal opened');
  if (change.popups.length > 0) parts.push(`popup: ${change.popups[0]}`);
  if (!change.documentReplaced && change.domMutations !== null && change.domMutations > 0) {
    parts.push(`${change.domMutations} DOM mutation${change.domMutations === 1 ? '' : 's'}`);
  }
  if (change.textChanged && !change.urlChanged) parts.push('visible text changed');
  if (change.formStateChanged) parts.push('form state changed');
  if (change.scrolled && parts.length === 0) parts.push('scrolled');
  if (change.requests > 0 && !change.documentReplaced) {
    parts.push(`${change.requests} request${change.requests === 1 ? '' : 's'}`);
  }
  return parts.length > 0 ? parts.join(', ') : 'no observable change';
}

/** True when an activation left no trace at all: no navigation, DOM, form, scroll, network or console activity. */
export function isNoOp(change: InteractionChange): boolean {
  return (
    !change.urlChanged &&
    !change.documentReplaced &&
    (change.domMutations ?? 0) === 0 &&
    change.nodeDelta === 0 &&
    !change.textChanged &&
    !change.formStateChanged &&
    !change.scrolled &&
    change.dialogsOpened === 0 &&
    change.dialogs.length === 0 &&
    change.popups.length === 0 &&
    change.requests === 0 &&
    change.consoleMessages === 0
  );
}

function sameControl(fresh: ElementDescriptor | null, expected: ElementDescriptor): fresh is ElementDescriptor {
  return (
    fresh !== null &&
    fresh.visible &&
    fresh.tag === expected.tag &&
    fresh.kind === expected.kind &&
    fresh.label === expected.label &&
    fresh.href === expected.href
  );
}

/**
 * Activates every safe interactive control on the page once and records what changed.
 *
 * Safety properties:
 * - every control goes through the risk classifier, and again right before it is activated
 *   (selectors are positional, so the element is re-read and must still be the same control);
 * - native confirm/prompt dialogs are dismissed, popups closed, downloads cancelled;
 * - the browser context blocks top-level navigations to other origins (see runner.ts).
 */
export async function exploreInteractions(options: ExploreOptions): Promise<ExploreOutcome> {
  const { page, collector, pageUrl, viewport, logger } = options;
  const results: InteractionResult[] = [];
  const skipped: SkippedInteraction[] = [];
  const discovered = new Set<string>();
  const actionTimeout = Math.max(1000, Math.min(options.timeoutMs, 3000));

  const dialogs: string[] = [];
  const popups: string[] = [];
  const onDialog = (dialog: Dialog): void => {
    dialogs.push(`${dialog.type()}: ${dialog.message()}`);
    // Dismissing answers "Cancel" to confirm(), which is the safe choice.
    const settle = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss();
    settle.catch(() => {});
  };
  const onPopup = (popup: Page): void => {
    popups.push(popup.url() || 'about:blank');
    popup.close().catch(() => {});
  };
  const onDownload = (download: Download): void => {
    download.cancel().catch(() => {});
  };
  page.on('dialog', onDialog);
  page.on('popup', onPopup);
  page.on('download', onDownload);

  let dirty = false;
  let freshlyLoaded = true;

  const reset = async (): Promise<void> => {
    collector.setPhase({ phase: 'discard' });
    try {
      // Going through about:blank forces a real reload even when only the hash differs.
      await page.goto('about:blank', { timeout: options.timeoutMs }).catch(() => {});
      await page.goto(pageUrl, { waitUntil: 'load', timeout: options.timeoutMs });
      await collector.waitForQuiet(2000, 250);
    } catch (error) {
      logger.warn(`could not reset ${pageUrl}: ${error instanceof Error ? error.message.split('\n')[0] : error}`);
    }
    dirty = false;
    freshlyLoaded = true;
  };

  /** Waits for the consequences of an action: short when nothing happened, longer when the network got busy. */
  const settle = async (requestsBefore: number): Promise<void> => {
    await page.waitForTimeout(150);
    if (collector.mark().requests === requestsBefore) return;
    await collector.waitForQuiet(2000, 200);
    await page.waitForLoadState('load', { timeout: Math.min(options.timeoutMs, 5000) }).catch(() => {});
    await collector.waitForQuiet(1000, 150);
  };

  const skip = (el: ElementDescriptor, decision: Pick<RiskDecision, 'risk' | 'code' | 'reason'>): void => {
    skipped.push({
      pageUrl,
      viewport,
      kind: el.kind,
      selector: el.selector,
      label: el.label,
      risk: decision.risk,
      code: decision.code,
      reason: decision.reason,
    });
  };

  const perform = async (el: ElementDescriptor, decision: RiskDecision): Promise<void> => {
    const started = Date.now();
    const action = decision.action as ActionRef['action'];
    const ref: ActionRef = { action, selector: el.selector, label: el.label, kind: el.kind };
    const locator = page.locator(el.selector).first();

    const attempt = async (): Promise<{ error: Error | null; before: PageSnapshot }> => {
      const before = await callInPage(page, 'snapshot');
      await callInPage(page, 'watch');
      dialogs.length = 0;
      popups.length = 0;
      collector.setPhase({ pageUrl, phase: 'interaction', action: ref });
      try {
        if (action === 'fill') {
          await locator.fill(decision.value ?? '', { timeout: actionTimeout });
          await locator.blur({ timeout: actionTimeout }).catch(() => {});
        } else if (action === 'select') {
          const index = await locator.evaluate((node) => {
            const select = node as HTMLSelectElement;
            for (let i = 0; i < select.options.length; i++) {
              if (i !== select.selectedIndex && !select.options[i].disabled) return i;
            }
            return -1;
          });
          if (index < 0) throw new Error('select has no other enabled option');
          await locator.selectOption({ index }, { timeout: actionTimeout });
        } else {
          await locator.click({ timeout: actionTimeout });
        }
        return { error: null, before };
      } catch (error) {
        return { error: error instanceof Error ? error : new Error(String(error)), before };
      }
    };

    let mark = collector.mark();
    let { error, before } = await attempt();
    if (error && !freshlyLoaded) {
      // The page may be in a state left behind by an earlier action (open modal, overlay…): retry from a clean load.
      await reset();
      const fresh = await callInPage(page, 'describe', el.selector).catch(() => null);
      if (sameControl(fresh, el) && classifyElement(fresh).activate) {
        mark = collector.mark();
        ({ error, before } = await attempt());
      }
    }
    freshlyLoaded = false;

    await settle(mark.requests);

    let after: PageSnapshot | null = null;
    let mutations: number | null = null;
    let documentReplaced = false;
    try {
      const counts = await callInPage(page, 'unwatch');
      documentReplaced = counts === null;
      mutations = counts ? counts.total : null;
      after = await callInPage(page, 'snapshot');
    } catch {
      documentReplaced = true;
    }

    const delta = collector.since(mark);
    const urlAfter = after?.url ?? page.url();
    const change: InteractionChange = {
      urlBefore: before.url,
      urlAfter,
      urlChanged: urlAfter !== before.url,
      documentReplaced,
      domMutations: mutations,
      nodeDelta: after ? after.nodeCount - before.nodeCount : 0,
      textChanged: after ? after.textHash !== before.textHash : true,
      formStateChanged: after ? !documentReplaced && after.formHash !== before.formHash : false,
      scrolled: after ? after.scrollX !== before.scrollX || after.scrollY !== before.scrollY : false,
      dialogsOpened: after ? Math.max(0, after.dialogs - before.dialogs) : 0,
      dialogs: [...dialogs],
      popups: [...popups],
      requests: delta.requests,
      consoleMessages: delta.consoleMessages,
    };

    const newErrors = { pageErrors: 0, consoleErrors: 0, badResponses: 0 };
    for (const event of delta.events) {
      // Events of a document the click navigated to are that page's load errors, not this control's.
      if (event.phase !== 'interaction') continue;
      if (event.kind === 'pageerror') newErrors.pageErrors++;
      else if (event.kind === 'console' && event.level === 'error') newErrors.consoleErrors++;
      else if (event.kind === 'response' || event.kind === 'requestfailed') newErrors.badResponses++;
    }

    let message: string | undefined;
    let interceptedBy: string | undefined;
    if (error) {
      // Playwright colours its call log; strip the ANSI escapes before reading it.
      const lines = error.message
        .replace(/\u001b\[[0-9;]*m/g, '')
        .split('\n')
        .map((line) => line.trim());
      const intercept = lines.find((line) => /intercepts pointer events/.test(line));
      if (intercept) interceptedBy = intercept.replace(/^-\s*/, '').replace(/\s*intercepts pointer events.*$/, '');
      message = interceptedBy
        ? `another element intercepts the click: ${interceptedBy}`
        : (lines.find((line) => line !== '') ?? 'action failed');
    }

    // A URL reached by submitting a non-GET form is the response to that submission, not a page to crawl.
    const viaPost = el.isSubmit && el.form !== null && el.form.method !== 'get';
    const normalizedAfter = normalizeUrl(urlAfter);
    if (
      !viaPost &&
      normalizedAfter &&
      isSameOrigin(normalizedAfter, pageUrl) &&
      normalizedAfter !== normalizeUrl(pageUrl)
    ) {
      discovered.add(normalizedAfter);
    }

    results.push({
      pageUrl,
      viewport,
      action,
      kind: el.kind,
      selector: el.selector,
      label: el.label,
      html: el.html,
      risk: decision.risk === 'caution' ? 'caution' : 'safe',
      status: error ? 'failed' : 'ok',
      error: message,
      interceptedBy,
      change,
      summary: error ? `failed: ${message}` : describeChange(change, pageUrl),
      newErrors,
      durationMs: Date.now() - started,
    });

    dirty =
      documentReplaced ||
      change.urlChanged ||
      change.dialogsOpened > 0 ||
      (el.isSubmit && el.form !== null) ||
      error !== null ||
      !isSameOrigin(page.url(), pageUrl);
  };

  try {
    let candidates: ElementDescriptor[] = [];
    try {
      candidates = await callInPage(page, 'enumerateInteractive', MAX_CANDIDATES);
    } catch (error) {
      logger.warn(`could not enumerate controls on ${pageUrl}: ${error instanceof Error ? error.message : error}`);
    }

    let performed = 0;
    for (const el of candidates) {
      const key = elementKey(el);
      if (options.seenKeys.has(key)) continue;
      options.seenKeys.add(key);

      const decision = classifyElement(el);
      if (!decision.activate) {
        skip(el, decision);
        continue;
      }

      if (el.kind === 'link' && el.href !== null) {
        const target = classifyHref(el.href, el.baseUrl);
        if (target.kind === 'internal' && target.url) {
          // The same navigation link appears on every page; verifying it once is enough.
          if (options.verifiedLinks.has(target.url)) continue;
          options.verifiedLinks.add(target.url);
        }
        // A link to the page itself (no fragment) just reloads it, which the crawl already did.
        if (target.kind === 'anchor' && !el.href.includes('#')) continue;
      }

      if (performed >= options.maxActions) {
        skip(el, { risk: 'safe', code: 'budget', reason: `per-page action budget (${options.maxActions}) exhausted` });
        continue;
      }

      if (dirty) await reset();
      let fresh = await callInPage(page, 'describe', el.selector).catch(() => null);
      if (!sameControl(fresh, el) && !freshlyLoaded) {
        await reset();
        fresh = await callInPage(page, 'describe', el.selector).catch(() => null);
      }
      if (!sameControl(fresh, el)) {
        skip(el, { risk: 'unsupported', code: 'stale', reason: 'control changed or disappeared before it could be activated' });
        continue;
      }
      const recheck = classifyElement(fresh);
      if (!recheck.activate) {
        skip(fresh, recheck);
        continue;
      }

      performed++;
      try {
        await perform(fresh, recheck);
      } catch (error) {
        logger.warn(
          `interaction with ${el.selector} on ${pageUrl} aborted: ${error instanceof Error ? error.message.split('\n')[0] : error}`,
        );
        dirty = true;
      }
    }
  } finally {
    page.off('dialog', onDialog);
    page.off('popup', onPopup);
    page.off('download', onDownload);
    collector.setPhase({ phase: 'discard' });
  }

  return { results, skipped, discoveredUrls: [...discovered] };
}
