import type { ConsoleMessage, Frame, Page, Request, Response } from 'playwright';
import type { ActionRef, RuntimeEvent, TimingEntry } from './types.js';
import { isSameOrigin, normalizeUrl } from './url.js';

export interface CollectorPhase {
  pageUrl: string;
  viewport: string;
  /** `discard` drops everything, e.g. while the page is being reloaded to reset its state. */
  phase: 'load' | 'interaction' | 'discard';
  action?: ActionRef;
  viaNavigation?: boolean;
}

export interface CollectorMark {
  events: number;
  requests: number;
  consoleMessages: number;
}

const LONG_LIVED = new Set(['websocket', 'eventsource']);

/**
 * Listens to everything a page reports at runtime — console output, uncaught errors,
 * failed requests, 4xx/5xx responses and request timings — and tags each event with the
 * crawl phase it happened in.
 */
export class PageCollector {
  readonly events: RuntimeEvent[] = [];
  readonly timings: TimingEntry[] = [];
  /** Set when the tab was sent to another origin (e.g. by a server-side redirect). */
  foreignNavigation: string | null = null;

  private phase: CollectorPhase;
  private requests = 0;
  private consoleMessages = 0;
  private inflight = new Set<Request>();
  private started = new Map<Request, number>();
  private timingByRequest = new WeakMap<Request, TimingEntry>();
  private documentNavigationPending = false;
  private lastActivity = Date.now();
  private readonly detach: Array<() => void> = [];

  constructor(
    private readonly page: Page,
    phase: CollectorPhase,
  ) {
    this.phase = phase;
    const on = <T>(event: string, handler: (arg: T) => void): void => {
      // The Playwright typings overload `on` per event; the handlers below are typed individually.
      (page as unknown as { on(e: string, h: (arg: T) => void): void }).on(event, handler);
      this.detach.push(() =>
        (page as unknown as { off(e: string, h: (arg: T) => void): void }).off(event, handler),
      );
    };

    on<ConsoleMessage>('console', (message) => this.onConsole(message));
    on<Error>('pageerror', (error) => this.onPageError(error));
    on<Request>('request', (request) => this.onRequest(request));
    on<Response>('response', (response) => this.onResponse(response));
    on<Request>('requestfinished', (request) => this.onRequestDone(request, null));
    on<Request>('requestfailed', (request) => this.onRequestDone(request, request.failure()?.errorText ?? 'failed'));
    on<Frame>('framenavigated', (frame) => this.onNavigated(frame));
  }

  setPhase(phase: Partial<CollectorPhase>): void {
    this.phase = { ...this.phase, viaNavigation: undefined, ...phase };
    if (phase.phase && phase.phase !== 'interaction') this.phase.action = undefined;
  }

  mark(): CollectorMark {
    return { events: this.events.length, requests: this.requests, consoleMessages: this.consoleMessages };
  }

  since(mark: CollectorMark): { events: RuntimeEvent[]; requests: number; consoleMessages: number } {
    return {
      events: this.events.slice(mark.events),
      requests: this.requests - mark.requests,
      consoleMessages: this.consoleMessages - mark.consoleMessages,
    };
  }

  /** Resolves once no request has been in flight for `quietMs`, or after `maxMs`. */
  async waitForQuiet(maxMs: number, quietMs = 300): Promise<void> {
    const deadline = Date.now() + maxMs;
    for (;;) {
      const now = Date.now();
      if (now >= deadline) return;
      if (this.inflight.size === 0 && now - this.lastActivity >= quietMs) return;
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, deadline - now)));
    }
  }

  dispose(): void {
    for (const off of this.detach) off();
    this.detach.length = 0;
  }

  private get recording(): boolean {
    return this.phase.phase !== 'discard';
  }

  private context(): Pick<RuntimeEvent, 'pageUrl' | 'viewport' | 'phase' | 'action' | 'viaNavigation'> {
    return {
      pageUrl: this.phase.pageUrl,
      viewport: this.phase.viewport,
      phase: this.phase.phase === 'interaction' ? 'interaction' : 'load',
      action: this.phase.action,
      ...(this.phase.viaNavigation ? { viaNavigation: true } : {}),
    };
  }

  private onConsole(message: ConsoleMessage): void {
    this.consoleMessages++;
    if (!this.recording) return;
    const type = message.type();
    if (type !== 'error' && type !== 'warning') return;
    const text = message.text();
    // Chromium logs every failed resource; the network collector already reports those with more detail.
    if (/^Failed to load resource:/.test(text)) return;
    const location = message.location();
    this.events.push({
      ...this.context(),
      kind: 'console',
      level: type,
      text,
      location: location?.url
        ? { url: location.url, line: location.lineNumber, column: location.columnNumber }
        : undefined,
    });
  }

  private onPageError(error: Error): void {
    if (!this.recording) return;
    this.events.push({
      ...this.context(),
      kind: 'pageerror',
      message: error.message || String(error),
      stack: error.stack,
    });
  }

  private isForeign(url: string): boolean {
    return /^https?:/i.test(url) && !isSameOrigin(url, this.phase.pageUrl);
  }

  private isMainDocumentRequest(request: Request): boolean {
    try {
      return request.isNavigationRequest() && request.frame() === this.page.mainFrame();
    } catch {
      return false; // the frame is gone
    }
  }

  private onRequest(request: Request): void {
    this.requests++;
    this.lastActivity = Date.now();
    if (this.isMainDocumentRequest(request)) {
      this.documentNavigationPending = true;
      if (this.isForeign(request.url())) this.foreignNavigation = request.url();
    }
    if (LONG_LIVED.has(request.resourceType())) return;
    this.inflight.add(request);
    this.started.set(request, Date.now());
  }

  /**
   * A click that loads a new document ends the interaction: what the new document logs
   * belongs to that page's own load, not to the control that was clicked.
   */
  private onNavigated(frame: Frame): void {
    if (frame !== this.page.mainFrame()) return;
    const newDocument = this.documentNavigationPending;
    this.documentNavigationPending = false;
    if (this.isForeign(frame.url())) {
      // The tab ended up on another site (server-side redirect): nothing there is the app's doing.
      this.phase = { ...this.phase, phase: 'discard', action: undefined };
      return;
    }
    if (!newDocument || this.phase.phase !== 'interaction') return;
    const destination = normalizeUrl(frame.url());
    if (!destination || destination === normalizeUrl(this.phase.pageUrl) || !isSameOrigin(destination, this.phase.pageUrl)) {
      // Reloading the page under test only repeats what its load phase already recorded.
      this.phase = { ...this.phase, phase: 'discard', action: undefined };
    } else {
      this.phase = { ...this.phase, pageUrl: destination, phase: 'load', action: undefined, viaNavigation: true };
    }
  }

  private onResponse(response: Response): void {
    const status = response.status();
    const request = response.request();
    // Headers are in: for "is the page still busy" purposes the request is done. Waiting for
    // requestfinished would hang on streamed responses and on fetch() calls that never read the body.
    this.lastActivity = Date.now();
    this.inflight.delete(request);
    const isMainDocument = this.isMainDocumentRequest(request);
    // A document served by another origin (after a redirect) is not part of the app under test.
    if (isMainDocument && this.isForeign(response.url())) return;
    this.recordTiming(request, status);
    if (status < 400 || !this.recording) return;
    this.events.push({
      ...this.context(),
      kind: 'response',
      method: request.method(),
      url: response.url(),
      status,
      resourceType: request.resourceType(),
      isMainDocument,
    });
  }

  private onRequestDone(request: Request, failure: string | null): void {
    this.lastActivity = Date.now();
    this.inflight.delete(request);
    if (failure !== null && this.isMainDocumentRequest(request)) this.documentNavigationPending = false;
    if (!this.recording) {
      this.started.delete(request);
      return;
    }

    if (this.isMainDocumentRequest(request) && this.isForeign(request.url())) {
      this.started.delete(request);
      return;
    }
    if (failure !== null) {
      this.started.delete(request);
      // Aborted requests are navigations/cancellations (including our own origin guard), not app bugs.
      if (/ERR_ABORTED|ERR_BLOCKED_BY_CLIENT|NS_BINDING_ABORTED/i.test(failure)) return;
      this.events.push({
        ...this.context(),
        kind: 'requestfailed',
        method: request.method(),
        url: request.url(),
        failure,
        resourceType: request.resourceType(),
      });
      return;
    }

    this.recordTiming(request, null);
    this.started.delete(request);
  }

  /** Called when headers arrive and again when the body is complete; keeps the longer duration. */
  private recordTiming(request: Request, status: number | null): void {
    if (!this.recording) return;
    const url = request.url();
    if (url.startsWith('data:') || url.startsWith('blob:')) return;
    const startedAt = this.started.get(request);
    let durationMs = -1;
    try {
      durationMs = request.timing().responseEnd;
    } catch {
      /* timing unavailable */
    }
    if (!(durationMs >= 0) && startedAt !== undefined) durationMs = Date.now() - startedAt;
    if (!(durationMs >= 0)) return;
    durationMs = Math.round(durationMs);

    const existing = this.timingByRequest.get(request);
    if (existing) {
      existing.durationMs = Math.max(existing.durationMs, durationMs);
      if (status !== null) existing.status = status;
      return;
    }
    const entry: TimingEntry = {
      pageUrl: this.phase.pageUrl,
      viewport: this.phase.viewport,
      method: request.method(),
      url,
      resourceType: request.resourceType(),
      status,
      durationMs,
    };
    this.timingByRequest.set(request, entry);
    this.timings.push(entry);
  }
}

/**
 * Picks the requests worth reporting as slow: everything above the absolute threshold,
 * plus statistical outliers (far above the median of the run) once there is enough data.
 */
export function findTimingOutliers(entries: TimingEntry[], absoluteMs: number): TimingEntry[] {
  if (entries.length === 0) return [];
  const sorted = entries.map((e) => e.durationMs).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const deviations = sorted.map((d) => Math.abs(d - median)).sort((a, b) => a - b);
  const mad = deviations[Math.floor(deviations.length / 2)];
  const relative = entries.length >= 8 ? Math.max(median + 10 * Math.max(mad, 5), absoluteMs / 3) : Infinity;

  const slowest = new Map<string, TimingEntry>();
  for (const entry of entries) {
    if (entry.durationMs < absoluteMs && entry.durationMs < relative) continue;
    const key = `${entry.method} ${entry.url}`;
    const existing = slowest.get(key);
    if (!existing || entry.durationMs > existing.durationMs) slowest.set(key, entry);
  }
  return [...slowest.values()].sort((a, b) => b.durationMs - a.durationMs);
}
