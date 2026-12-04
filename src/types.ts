export const VERSION = '0.1.0';

export type Severity = 'blocker' | 'major' | 'minor';

export type Category =
  | 'runtime'
  | 'network'
  | 'interaction'
  | 'layout'
  | 'visual'
  | 'accessibility'
  | 'performance';

export type RuleId =
  | 'page-load-failed'
  | 'page-error'
  | 'console-error'
  | 'console-warning'
  | 'http-error'
  | 'request-failed'
  | 'slow-request'
  | 'interaction-failed'
  | 'no-op-control'
  | 'horizontal-overflow'
  | 'element-outside-viewport'
  | 'fixed-header-overlap'
  | 'zero-size-clickable'
  | 'text-clipped'
  | 'broken-image'
  | 'missing-alt'
  | 'missing-viewport-meta'
  | 'visual-diff';

export interface Viewport {
  width: number;
  height: number;
  /** "1440x900" */
  label: string;
  kind: 'desktop' | 'tablet' | 'mobile';
}

export interface QaConfig {
  /** Entry URL (absolute, http/https). */
  url: string;
  /** Root output directory. Each run writes to `<outDir>/<timestamp>/`. */
  outDir: string;
  maxPages: number;
  /** Maximum link depth from the entry URL (entry = 0). */
  depth: number;
  viewports: Viewport[];
  /** Baseline screenshot directory. `null` means `<outDir>/baseline`. */
  baselineDir: string | null;
  updateBaseline: boolean;
  headed: boolean;
  /** Navigation timeout in milliseconds. */
  timeoutMs: number;
  /** Print the JSON report to stdout instead of the human summary. */
  json: boolean;
  /** Run the interactive exploration step. */
  interact: boolean;
  /** Maximum number of controls activated per page and viewport. */
  maxActions: number;
  /** Requests slower than this are always reported as timing outliers. */
  slowRequestMs: number;
}

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
}

export const silentLogger: Logger = { info() {}, warn() {} };

// ---------------------------------------------------------------------------
// Raw observations collected while crawling
// ---------------------------------------------------------------------------

export interface ActionRef {
  action: 'click' | 'fill' | 'toggle' | 'select';
  selector: string;
  label: string;
  kind: string;
}

export interface EventContext {
  /** The crawled page that was under test when the event fired. */
  pageUrl: string;
  viewport: string;
  phase: 'load' | 'interaction';
  action?: ActionRef;
  /**
   * The event belongs to the load of `pageUrl`, but was observed because an interaction on
   * another page navigated there (not because the crawler opened `pageUrl` itself).
   */
  viaNavigation?: boolean;
}

export type RuntimeEvent = EventContext &
  (
    | {
        kind: 'console';
        level: 'error' | 'warning';
        text: string;
        location?: { url: string; line: number; column: number };
      }
    | { kind: 'pageerror'; message: string; stack?: string }
    | {
        kind: 'response';
        method: string;
        url: string;
        status: number;
        resourceType: string;
        isMainDocument: boolean;
      }
    | { kind: 'requestfailed'; method: string; url: string; failure: string; resourceType: string }
  );

export interface TimingEntry {
  pageUrl: string;
  viewport: string;
  method: string;
  url: string;
  resourceType: string;
  status: number | null;
  durationMs: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VisualResult {
  status: 'new-baseline' | 'unchanged' | 'changed' | 'baseline-updated' | 'error';
  baselinePath: string;
  changedPercent?: number;
  changedPixels?: number;
  totalPixels?: number;
  sizeChanged?: boolean;
  baselineSize?: { width: number; height: number };
  currentSize?: { width: number; height: number };
  regions?: Array<Rect & { changedPixels: number }>;
  regionsTruncated?: boolean;
  /** Relative to the run directory. */
  diffPath?: string;
  error?: string;
}

export interface ViewResult {
  viewport: string;
  /** Relative to the run directory, e.g. `screens/index__1440x900.png`. */
  screenshot: string | null;
  loadMs: number;
  scrollWidth: number | null;
  clientWidth: number | null;
  visual: VisualResult | null;
}

export interface PageResult {
  url: string;
  finalUrl: string;
  depth: number;
  linkedFrom: string | null;
  status: number | null;
  title: string;
  /**
   * `ok` pages were fully audited; the others were only recorded.
   * `redirected` means the URL redirects to another page that is audited on its own.
   */
  outcome: 'ok' | 'http-error' | 'load-failed' | 'external-redirect' | 'redirected';
  error?: string;
  linksFound: number;
  views: ViewResult[];
}

export interface InteractionChange {
  urlBefore: string;
  urlAfter: string;
  urlChanged: boolean;
  documentReplaced: boolean;
  domMutations: number | null;
  nodeDelta: number;
  textChanged: boolean;
  formStateChanged: boolean;
  scrolled: boolean;
  dialogsOpened: number;
  dialogs: string[];
  popups: string[];
  requests: number;
  consoleMessages: number;
}

export interface InteractionResult {
  pageUrl: string;
  viewport: string;
  action: ActionRef['action'];
  kind: string;
  selector: string;
  label: string;
  html: string;
  risk: 'safe' | 'caution';
  status: 'ok' | 'failed';
  error?: string;
  /** Element that swallowed the click, when Playwright reported one. */
  interceptedBy?: string;
  change: InteractionChange | null;
  /** One-line human/agent readable description of what changed. */
  summary: string;
  newErrors: { pageErrors: number; consoleErrors: number; badResponses: number };
  durationMs: number;
}

export interface SkippedInteraction {
  pageUrl: string;
  viewport: string;
  kind: string;
  selector: string;
  label: string;
  risk: string;
  /** Machine-readable reason code, e.g. `destructive-label`. */
  code: string;
  reason: string;
}

export interface SkippedLink {
  url: string;
  foundOn: string;
  reason: string;
}

// ---------------------------------------------------------------------------
// Findings and report
// ---------------------------------------------------------------------------

export type Evidence =
  | { type: 'screenshot'; path: string; viewport: string }
  | { type: 'console'; level: string; text: string; location?: string }
  | { type: 'error'; message: string; stack?: string }
  | {
      type: 'network';
      method: string;
      url: string;
      status?: number;
      failure?: string;
      resourceType: string;
      durationMs?: number;
    }
  | { type: 'selector'; selector: string; html?: string; rect?: Rect; note?: string }
  | { type: 'action'; action: string; selector: string; label: string }
  | {
      type: 'diff';
      path?: string;
      baseline: string;
      changedPercent: number;
      regions: Array<Rect & { changedPixels: number }>;
    };

export interface Finding {
  /** Stable across runs: `<rule>-<8 hex chars>`. */
  id: string;
  rule: RuleId;
  severity: Severity;
  category: Category;
  title: string;
  /** Page where the issue was first observed. */
  page: string;
  /** Other crawled pages that showed the same issue. */
  alsoSeenOn: string[];
  viewports: string[];
  observed: string;
  evidence: Evidence[];
  suggestedFix: string;
  occurrences: number;
}

export interface ChecklistItem {
  order: number;
  id: string;
  severity: Severity;
  title: string;
  page: string;
  fix: string;
}

export interface ReportSummary {
  status: 'pass' | 'fail';
  counts: { blocker: number; major: number; minor: number; total: number };
  byCategory: Partial<Record<Category, number>>;
  pagesCrawled: number;
  viewports: string[];
  interactions: { performed: number; failed: number; skipped: number };
  screenshots: number;
  visual: { compared: number; changed: number; newBaselines: number; baselineUpdated: boolean };
}

export interface Report {
  schemaVersion: 1;
  tool: { name: 'vibe-qa'; version: string };
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  target: { url: string; origin: string };
  config: {
    maxPages: number;
    depth: number;
    viewports: string[];
    timeoutMs: number;
    interact: boolean;
    maxActions: number;
    slowRequestMs: number;
    baselineDir: string;
    updateBaseline: boolean;
  };
  summary: ReportSummary;
  findings: Finding[];
  fixChecklist: ChecklistItem[];
  pages: PageResult[];
  interactions: InteractionResult[];
  skippedInteractions: SkippedInteraction[];
  skippedLinks: SkippedLink[];
  slowRequests: TimingEntry[];
  notes: string[];
}

/** Everything the crawl produced, before it is turned into findings. */
export interface RunData {
  startedAt: Date;
  finishedAt: Date;
  config: QaConfig;
  baselineDir: string;
  pages: PageResult[];
  events: RuntimeEvent[];
  timings: TimingEntry[];
  layoutIssues: import('./layout.js').LocatedLayoutIssue[];
  interactions: InteractionResult[];
  skippedInteractions: SkippedInteraction[];
  skippedLinks: SkippedLink[];
  notes: string[];
}
