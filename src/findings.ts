import { findTimingOutliers } from './collector.js';
import { isNoOp } from './interact.js';
import type {
  Category,
  ChecklistItem,
  Evidence,
  Finding,
  RuleId,
  RunData,
  RuntimeEvent,
  Severity,
} from './types.js';
import { isSameOrigin, normalizeUrl, pathKey, shortHash, stripOrigin } from './url.js';

export const RULE_CATEGORY: Record<RuleId, Category> = {
  'page-load-failed': 'runtime',
  'page-error': 'runtime',
  'console-error': 'runtime',
  'console-warning': 'runtime',
  'http-error': 'network',
  'request-failed': 'network',
  'slow-request': 'performance',
  'interaction-failed': 'interaction',
  'no-op-control': 'interaction',
  'horizontal-overflow': 'layout',
  'element-outside-viewport': 'layout',
  'fixed-header-overlap': 'layout',
  'zero-size-clickable': 'layout',
  'text-clipped': 'layout',
  'broken-image': 'layout',
  'missing-viewport-meta': 'layout',
  'missing-alt': 'accessibility',
  'visual-diff': 'visual',
};

const SEVERITY_ORDER: Record<Severity, number> = { blocker: 0, major: 1, minor: 2 };
const CATEGORY_ORDER: Category[] = [
  'runtime',
  'network',
  'interaction',
  'layout',
  'visual',
  'accessibility',
  'performance',
];
const MAX_EVIDENCE = 14;

const HTTP_STATUS: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  408: 'Request Timeout',
  409: 'Conflict',
  410: 'Gone',
  413: 'Payload Too Large',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

interface Draft {
  rule: RuleId;
  severity: Severity;
  /** `page`: identity includes the page path. `global`: the same issue on several pages is one finding. */
  scope: 'page' | 'global';
  key: string;
  page: string;
  viewport: string;
  title: string;
  observed: string;
  evidence: Evidence[];
  suggestedFix: string;
}

const article = (noun: string): string => (/^([aeiou]|xhr)/i.test(noun) ? 'An' : 'A');

const oneLine = (text: string, max = 160): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Stable finding id: depends only on the rule, the page path and the issue's own identity. */
export function findingId(rule: RuleId, scope: 'page' | 'global', page: string, key: string): string {
  const pagePart = scope === 'page' ? pathKey(normalizeUrl(page) ?? page) : '';
  return `${rule}-${shortHash(`${rule}|${pagePart}|${key}`)}`;
}

class FindingStore {
  private readonly byId = new Map<string, Finding>();
  private readonly observed = new Map<string, Map<string, string>>();
  private readonly pageOrder = new Map<string, number>();

  constructor(pages: string[]) {
    pages.forEach((url, index) => this.pageOrder.set(url, index));
  }

  add(draft: Draft): void {
    const id = findingId(draft.rule, draft.scope, draft.page, draft.key);
    const existing = this.byId.get(id);
    if (!existing) {
      this.byId.set(id, {
        id,
        rule: draft.rule,
        severity: draft.severity,
        category: RULE_CATEGORY[draft.rule],
        title: oneLine(draft.title, 140),
        page: draft.page,
        alsoSeenOn: [],
        viewports: [draft.viewport],
        observed: draft.observed,
        evidence: [...draft.evidence],
        suggestedFix: draft.suggestedFix,
        occurrences: 1,
      });
      this.observed.set(id, new Map([[draft.viewport, draft.observed]]));
      return;
    }

    existing.occurrences++;
    if (SEVERITY_ORDER[draft.severity] < SEVERITY_ORDER[existing.severity]) existing.severity = draft.severity;
    if (draft.page !== existing.page && !existing.alsoSeenOn.includes(draft.page)) {
      existing.alsoSeenOn.push(draft.page);
    }
    if (!existing.viewports.includes(draft.viewport)) existing.viewports.push(draft.viewport);
    if (draft.page === existing.page) {
      const perViewport = this.observed.get(id)!;
      if (!perViewport.has(draft.viewport)) perViewport.set(draft.viewport, draft.observed);
    }
    const seen = new Set(existing.evidence.map((e) => JSON.stringify(e)));
    for (const item of draft.evidence) {
      if (existing.evidence.length >= MAX_EVIDENCE) break;
      const serialized = JSON.stringify(item);
      if (seen.has(serialized)) continue;
      seen.add(serialized);
      existing.evidence.push(item);
    }
  }

  list(): Finding[] {
    const findings = [...this.byId.values()];
    for (const finding of findings) {
      // The same issue can look different per viewport (e.g. overflow widths): keep each description.
      const perViewport = this.observed.get(finding.id)!;
      const distinct = new Set(perViewport.values());
      if (distinct.size > 1) {
        finding.observed = [...perViewport.entries()].map(([viewport, text]) => `At ${viewport}: ${text}`).join('\n\n');
      }
    }
    const order = (url: string): number => this.pageOrder.get(url) ?? Number.MAX_SAFE_INTEGER;
    return findings.sort(
      (a, b) =>
        SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
        CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) ||
        order(a.page) - order(b.page) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  }
}

function displayUrl(url: string, origin: string): string {
  if (!isSameOrigin(url, origin)) return url;
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return url;
  }
}

function trigger(event: RuntimeEvent, origin: string): string {
  const where = `\`${displayUrl(event.pageUrl, origin)}\``;
  if (event.phase === 'interaction' && event.action) {
    const verb = { click: 'clicking', fill: 'typing into', toggle: 'toggling', select: 'changing' }[event.action.action];
    const name = event.action.label ? `"${event.action.label}" ` : '';
    return `after ${verb} ${name}(\`${event.action.selector}\`) on ${where}`;
  }
  return `while ${where} loads`;
}

function consoleFix(text: string, location: string | undefined): string {
  const at = location ? ` (reported at ${location})` : '';
  if (/hydrat|did not match|server-rendered HTML/i.test(text)) {
    return `Fix the hydration mismatch${at}: make the server and client render the same markup. Move browser-only values (Date.now(), Math.random(), window/localStorage, locale formatting) into an effect or a client-only component, and check for invalid HTML nesting.`;
  }
  if (/unique "key" prop/i.test(text)) {
    return `Add a stable, unique \`key\` prop to the elements rendered in the list${at}. Use an id from the data, not the array index.`;
  }
  if (/CORS|Access-Control-Allow-Origin/i.test(text)) {
    return `The request is blocked by CORS${at}. Call the API through the same origin (dev-server proxy / relative URL) or have the server send the correct Access-Control-Allow-Origin header for this origin.`;
  }
  if (/Content Security Policy/i.test(text)) {
    return `A resource is blocked by the Content-Security-Policy${at}. Either load it from an allowed source or extend the relevant CSP directive.`;
  }
  if (/is not defined|is not a function|Cannot read propert|undefined|null/i.test(text)) {
    return `Open the code that logs this${at} and fix the underlying bug: a value is undefined/null or missing at that point. Guard against missing data, fix the import/variable name, and only then remove the error log.`;
  }
  return `Find where this is logged${at} (search the codebase for a distinctive part of the message) and fix the underlying cause rather than silencing the log.`;
}

function firstFrame(stack: string | undefined, origin: string): string | undefined {
  if (!stack) return undefined;
  const match = stack.match(/(https?:\/\/[^\s)]+?):(\d+):(\d+)/);
  return match ? `${displayUrl(match[1], origin)}:${match[2]}:${match[3]}` : undefined;
}

function pageErrorFix(message: string, frame: string | undefined): string {
  const at = frame ? ` thrown at ${frame}` : '';
  if (/Cannot read propert|undefined is not|null is not|of undefined|of null/i.test(message)) {
    return `Fix the exception${at}: a value is undefined/null when it is used. Make sure the data is loaded/initialised before it is accessed (default values, optional chaining, loading state) and that the element or property name is correct.`;
  }
  if (/is not defined/i.test(message)) {
    return `Fix the ReferenceError${at}: the identifier does not exist in that scope. Add the missing import/declaration or correct the name.`;
  }
  if (/is not a function/i.test(message)) {
    return `Fix the TypeError${at}: the value being called is not a function. Check the import/export shape, the property name, and that the object is what you expect.`;
  }
  return `Fix the uncaught exception${at}. Reproduce it with the steps in the evidence, correct the faulty code path, and add error handling so one failure cannot break the whole page.`;
}

function httpFix(method: string, shown: string, status: number, resourceType: string, isDocument: boolean, linkedFrom: string | null): string {
  const pathOnly = shown.split('?')[0];
  if (status >= 500) {
    return `The server crashed handling \`${method} ${shown}\` (${status}). Check the server log / stack trace for that route handler, fix the exception, and return a proper error response for invalid input instead of a 5xx.`;
  }
  if (status === 401 || status === 403) {
    return `\`${method} ${shown}\` is rejected with ${status}. If the page should work for this visitor, send the right credentials (cookie / Authorization header) or relax the route guard; otherwise do not fire the request for unauthenticated users and handle the ${status} in the UI.`;
  }
  if (status === 404 || status === 410) {
    if (isDocument) {
      return linkedFrom
        ? `\`${shown}\` does not exist but \`${linkedFrom}\` links to it. Create the route/page, or fix or remove the link.`
        : `\`${shown}\` does not exist. Create the route/page or fix the URL.`;
    }
    if (resourceType === 'fetch' || resourceType === 'xhr') {
      return `Either implement the \`${method} ${pathOnly}\` endpoint on the server or correct the URL in the client code that requests it (search the codebase for \`${pathOnly}\`). Also handle a non-OK response in the caller.`;
    }
    return `The ${resourceType} \`${shown}\` is missing. Fix the path where it is referenced (search the codebase for \`${pathOnly.split('/').pop()}\`), or add the file to the directory your server serves static assets from.`;
  }
  return `\`${method} ${shown}\` fails with ${status}${HTTP_STATUS[status] ? ` ${HTTP_STATUS[status]}` : ''}. Fix the request (URL, method, headers, payload) or the route handler so it succeeds, and handle the error case in the UI.`;
}

/** Turns the raw crawl data into a de-duplicated, ordered list of findings with stable ids. */
export function buildFindings(data: RunData): Finding[] {
  const origin = new URL(data.config.url).origin;
  const entry = normalizeUrl(data.config.url) ?? data.config.url;
  const store = new FindingStore(data.pages.map((page) => page.url));

  const pageByUrl = new Map(data.pages.map((page) => [page.url, page]));
  const screenshot = (pageUrl: string, viewport: string): Evidence[] => {
    const view = pageByUrl.get(pageUrl)?.views.find((v) => v.viewport === viewport);
    return view?.screenshot ? [{ type: 'screenshot', path: view.screenshot, viewport }] : [];
  };
  const actionEvidence = (event: RuntimeEvent): Evidence[] =>
    event.phase === 'interaction' && event.action
      ? [{ type: 'action', action: event.action.action, selector: event.action.selector, label: event.action.label }]
      : [];
  const urlKey = (url: string): string => (isSameOrigin(url, origin) ? pathKey(url) : url);

  // --- pages that could not be loaded at all ---
  for (const page of data.pages) {
    const isEntry = page.url === entry || page.depth === 0;
    if (page.outcome === 'load-failed') {
      store.add({
        rule: 'page-load-failed',
        severity: 'blocker',
        scope: 'page',
        key: 'load',
        page: page.url,
        viewport: data.config.viewports[0].label,
        title: `Page failed to load: ${displayUrl(page.url, origin)}`,
        observed: `Navigating to ${page.url} failed: ${oneLine(page.error ?? 'unknown error', 300)}`,
        evidence: page.linkedFrom
          ? [{ type: 'selector', selector: `a[href]`, note: `linked from ${page.linkedFrom}` }]
          : [],
        suggestedFix: isEntry
          ? 'Make sure the app is running and reachable at this URL (correct port, dev server started, no crash on boot), then re-run vibe-qa.'
          : 'Check why this route never finishes loading: a crashing server handler, an endless redirect, or a request that never completes.',
      });
    } else if (page.outcome === 'external-redirect' && isEntry) {
      store.add({
        rule: 'page-load-failed',
        severity: 'blocker',
        scope: 'page',
        key: 'external-redirect',
        page: page.url,
        viewport: data.config.viewports[0].label,
        title: 'Entry URL redirects to another origin',
        observed: `${page.url} redirected to ${page.finalUrl}, which is outside the origin under test, so nothing could be audited.`,
        evidence: [],
        suggestedFix:
          'Point vibe-qa at a URL that is served by the app itself, or make the app usable without the external redirect (e.g. a local auth bypass for development).',
      });
    }
  }

  // --- runtime and network events ---
  const audited = new Set(data.pages.filter((page) => page.views.length > 0).map((page) => page.url));
  for (const event of data.events) {
    // A click navigated to a page the crawler also opened directly: that page's own load already covers this.
    if (event.viaNavigation && audited.has(event.pageUrl)) continue;
    const when = trigger(event, origin);
    if (event.kind === 'console') {
      const text = stripOrigin(event.text, origin);
      const location = event.location
        ? `${displayUrl(event.location.url, origin)}:${event.location.line + 1}:${event.location.column + 1}`
        : undefined;
      const isError = event.level === 'error';
      store.add({
        rule: isError ? 'console-error' : 'console-warning',
        severity: isError ? 'major' : 'minor',
        scope: 'global',
        key: oneLine(text, 300),
        page: event.pageUrl,
        viewport: event.viewport,
        title: `Console ${event.level}: ${oneLine(text, 110)}`,
        observed: `The browser console logs ${isError ? 'an error' : 'a warning'} ${when}: "${oneLine(text, 400)}"`,
        evidence: [
          { type: 'console', level: event.level, text: oneLine(text, 600), location },
          ...actionEvidence(event),
          ...screenshot(event.pageUrl, event.viewport),
        ],
        suggestedFix: consoleFix(text, location),
      });
    } else if (event.kind === 'pageerror') {
      const message = stripOrigin(event.message, origin);
      const frame = firstFrame(event.stack, origin);
      store.add({
        rule: 'page-error',
        severity: 'blocker',
        scope: 'global',
        key: oneLine(message, 300),
        page: event.pageUrl,
        viewport: event.viewport,
        title: `Uncaught exception: ${oneLine(message, 110)}`,
        observed: `An uncaught JavaScript exception is thrown ${when}: "${oneLine(message, 400)}"${frame ? ` at ${frame}` : ''}.`,
        evidence: [
          {
            type: 'error',
            message: oneLine(message, 600),
            stack: event.stack ? stripOrigin(event.stack, origin).split('\n').slice(0, 8).join('\n') : undefined,
          },
          ...actionEvidence(event),
          ...screenshot(event.pageUrl, event.viewport),
        ],
        suggestedFix: pageErrorFix(message, frame),
      });
    } else if (event.kind === 'response') {
      const shown = displayUrl(event.url, origin);
      const page = pageByUrl.get(event.pageUrl);
      const isEntryDocument = event.isMainDocument && (page?.depth ?? 1) === 0 && event.phase === 'load';
      const isFavicon = /\/favicon\.[a-z]+$/i.test(event.url.split('?')[0]);
      const severity: Severity =
        event.status >= 500 || isEntryDocument ? 'blocker' : isFavicon ? 'minor' : 'major';
      const statusText = HTTP_STATUS[event.status] ? ` ${HTTP_STATUS[event.status]}` : '';
      const linkSource = event.phase === 'interaction' ? event.pageUrl : (page?.linkedFrom ?? null);
      const linkedFrom = event.isMainDocument && linkSource ? displayUrl(linkSource, origin) : null;
      store.add({
        rule: 'http-error',
        severity,
        scope: 'global',
        key: `${event.method} ${urlKey(event.url)} ${event.status}`,
        page: event.pageUrl,
        viewport: event.viewport,
        title: event.isMainDocument
          ? `Page ${shown} responds with ${event.status}${statusText}`
          : `${event.method} ${shown} → ${event.status}${statusText} (${event.resourceType})`,
        observed: event.isMainDocument
          ? `Navigating to \`${shown}\` returns HTTP ${event.status}${statusText}${linkedFrom ? ` (linked from \`${linkedFrom}\`)` : ''}.`
          : `${article(event.resourceType)} ${event.resourceType} request \`${event.method} ${shown}\` is answered with HTTP ${event.status}${statusText} ${when}.`,
        evidence: [
          {
            type: 'network',
            method: event.method,
            url: event.url,
            status: event.status,
            resourceType: event.resourceType,
          },
          ...actionEvidence(event),
          ...screenshot(event.pageUrl, event.viewport),
        ],
        suggestedFix: httpFix(event.method, shown, event.status, event.resourceType, event.isMainDocument, linkedFrom),
      });
    } else {
      // The document request of a page that never loaded is already reported as page-load-failed.
      if (
        event.resourceType === 'document' &&
        pageByUrl.get(event.pageUrl)?.outcome === 'load-failed' &&
        normalizeUrl(event.url) === event.pageUrl
      ) {
        continue;
      }
      const shown = displayUrl(event.url, origin);
      const thirdParty = !isSameOrigin(event.url, origin);
      store.add({
        rule: 'request-failed',
        severity: 'major',
        scope: 'global',
        key: `${event.method} ${urlKey(event.url)} ${event.failure}`,
        page: event.pageUrl,
        viewport: event.viewport,
        title: `${event.method} ${shown} failed: ${event.failure}`,
        observed: `${article(event.resourceType)} ${event.resourceType} request \`${event.method} ${shown}\` never received a response ${when} (${event.failure}).`,
        evidence: [
          {
            type: 'network',
            method: event.method,
            url: event.url,
            failure: event.failure,
            resourceType: event.resourceType,
          },
          ...actionEvidence(event),
          ...screenshot(event.pageUrl, event.viewport),
        ],
        suggestedFix: thirdParty
          ? `The third-party resource \`${event.url}\` is unreachable. Verify the URL, self-host or vendor the dependency, and make the page work when it is unavailable (offline, ad blockers, CI).`
          : `The server did not answer \`${event.method} ${shown}\`. Check that the backend/API process is running on the expected host and port, that the URL and scheme are right, and that the handler does not close the connection.`,
      });
    }
  }

  // --- slow requests ---
  for (const slow of findTimingOutliers(data.timings, data.config.slowRequestMs)) {
    const shown = displayUrl(slow.url, origin);
    store.add({
      rule: 'slow-request',
      severity: 'minor',
      scope: 'global',
      key: `${slow.method} ${urlKey(slow.url)}`,
      page: slow.pageUrl,
      viewport: slow.viewport,
      title: `Slow request: ${slow.method} ${shown} took ${slow.durationMs}ms`,
      observed: `\`${slow.method} ${shown}\` (${slow.resourceType}) took ${slow.durationMs}ms on \`${displayUrl(slow.pageUrl, origin)}\`, far slower than the other requests in this run.`,
      evidence: [
        {
          type: 'network',
          method: slow.method,
          url: slow.url,
          status: slow.status ?? undefined,
          resourceType: slow.resourceType,
          durationMs: slow.durationMs,
        },
      ],
      suggestedFix: `Profile the handler behind \`${shown}\` (slow queries, N+1 calls, missing caching, artificial delays) or shrink/defer the asset. If it must be slow, load it after first paint and show a loading state.`,
    });
  }

  // --- layout ---
  for (const issue of data.layoutIssues) {
    const evidence: Evidence[] = [];
    if (issue.selector) {
      evidence.push({
        type: 'selector',
        selector: issue.selector,
        html: issue.html,
        rect: issue.rect,
        note: `at ${issue.viewport}`,
      });
    }
    for (const related of issue.related ?? []) {
      if (related.selector === issue.selector && evidence.length === 1) {
        (evidence[0] as Extract<Evidence, { type: 'selector' }>).note = `at ${issue.viewport}: ${related.note}`;
        continue;
      }
      evidence.push({ type: 'selector', selector: related.selector, note: `at ${issue.viewport}: ${related.note}` });
    }
    if (issue.screenshot) evidence.push({ type: 'screenshot', path: issue.screenshot, viewport: issue.viewport });
    store.add({
      rule: issue.rule,
      severity: issue.severity,
      scope: 'page',
      key: issue.key,
      page: issue.pageUrl,
      viewport: issue.viewport,
      title: issue.title,
      observed: issue.observed,
      evidence,
      suggestedFix: issue.suggestedFix,
    });
  }

  // --- interactions ---
  for (const result of data.interactions) {
    const name = result.label ? `"${result.label}"` : `\`${result.selector}\``;
    const base = {
      scope: 'page' as const,
      key: `${result.kind}|${result.selector}`,
      page: result.pageUrl,
      viewport: result.viewport,
    };
    const evidence: Evidence[] = [
      { type: 'action', action: result.action, selector: result.selector, label: result.label },
      { type: 'selector', selector: result.selector, html: result.html },
      ...screenshot(result.pageUrl, result.viewport),
    ];
    if (result.status === 'failed') {
      store.add({
        ...base,
        rule: 'interaction-failed',
        severity: result.interceptedBy ? 'major' : 'minor',
        title: result.interceptedBy
          ? `Control ${name} cannot be clicked: covered by another element`
          : `Control ${name} could not be activated`,
        observed: result.interceptedBy
          ? `Trying to ${result.action} ${name} (\`${result.selector}\`) failed even on a freshly loaded page because ${result.interceptedBy} is on top of it and receives the click.`
          : `Trying to ${result.action} ${name} (\`${result.selector}\`) failed: ${result.error ?? 'unknown error'}.`,
        evidence,
        suggestedFix: result.interceptedBy
          ? `Stop ${result.interceptedBy} from covering \`${result.selector}\`: fix the stacking order (z-index), remove or resize the overlay, or set \`pointer-events: none\` on purely decorative layers.`
          : `Check that \`${result.selector}\` is visible, enabled and stable (not animating or re-rendering continuously) so that a user can actually ${result.action} it.`,
      });
    } else if (
      result.action === 'click' &&
      (result.kind === 'button' || result.kind === 'disclosure') &&
      result.change &&
      isNoOp(result.change) &&
      result.newErrors.pageErrors + result.newErrors.consoleErrors + result.newErrors.badResponses === 0
    ) {
      store.add({
        ...base,
        rule: 'no-op-control',
        severity: 'minor',
        title: `Clicking ${name} does nothing`,
        observed: `Clicking ${name} (\`${result.selector}\`) produced no observable effect: no navigation, DOM change, form change, scroll, network request, dialog or console output.`,
        evidence,
        suggestedFix: `Wire up \`${result.selector}\`: attach the missing click handler (or fix the one that returns early), or remove/disable the control until it is implemented. Ignore this if the handler only touches the clipboard, storage or a canvas.`,
      });
    }
  }

  // --- visual regression ---
  for (const page of data.pages) {
    for (const view of page.views) {
      const visual = view.visual;
      if (!visual || visual.status !== 'changed') continue;
      const percent = visual.changedPercent ?? 0;
      const regions = visual.regions ?? [];
      const sizeNote =
        visual.sizeChanged && visual.baselineSize && visual.currentSize
          ? ` The page size changed from ${visual.baselineSize.width}x${visual.baselineSize.height} to ${visual.currentSize.width}x${visual.currentSize.height}.`
          : '';
      const regionList = regions
        .slice(0, 3)
        .map((r) => `${r.width}x${r.height} at (${r.x}, ${r.y})`)
        .join('; ');
      store.add({
        rule: 'visual-diff',
        severity: percent >= 5 ? 'major' : 'minor',
        scope: 'page',
        key: 'screenshot',
        page: page.url,
        viewport: view.viewport,
        title: `Visual change on ${displayUrl(page.url, origin)}`,
        observed:
          `${percent.toFixed(2)}% of the pixels differ from the baseline screenshot in ${regions.length}${visual.regionsTruncated ? '+' : ''} region${regions.length === 1 ? '' : 's'}` +
          `${regionList ? ` (largest: ${regionList})` : ''}.${sizeNote}`,
        evidence: [
          {
            type: 'diff',
            path: visual.diffPath,
            baseline: visual.baselinePath,
            changedPercent: percent,
            regions,
          },
          ...(view.screenshot ? [{ type: 'screenshot' as const, path: view.screenshot, viewport: view.viewport }] : []),
        ],
        suggestedFix:
          'Open the diff image and compare the highlighted regions with the baseline. If the change is unintended, revert or fix the CSS/markup responsible for those regions. If it is intended, accept it as the new baseline by re-running with `--update-baseline`.',
      });
    }
  }

  return store.list();
}

export function buildChecklist(findings: Finding[]): ChecklistItem[] {
  return findings.map((finding, index) => ({
    order: index + 1,
    id: finding.id,
    severity: finding.severity,
    title: finding.title,
    page: finding.page,
    fix: oneLine(finding.suggestedFix, 220),
  }));
}
