# vibe-qa

One-command E2E + visual regression QA for vibe-coded web apps.

Point it at a running local web app and get back a QA report that an AI coding agent (Claude Code, Codex, …) can read and fix directly:

```bash
npx vibe-qa http://localhost:3000
```

vibe-qa drives a real Chromium through Playwright. In one run it:

- **crawls** the app from the entry URL (same-origin links, breadth-first, deduplicated),
- **clicks and fills** the interactive controls it considers safe, and records what changed,
- **collects** console errors and warnings, uncaught exceptions, failed requests, 4xx/5xx responses and slow requests,
- **checks layout** at a desktop and a mobile viewport: horizontal overflow, elements outside the viewport, fixed headers covering content, zero-size clickables, clipped text, broken images, missing alt text,
- **screenshots** every page at every viewport and **diffs** them against the previous baseline,
- **writes** `report.md` and `report.json` with stable finding ids, evidence and a concrete suggested fix per finding.

The process exits with code `1` when blockers were found, so it also works as a gate in scripts and CI.

## Install

Requirements: Node.js 20 or newer.

```bash
# no install: run on demand
npx vibe-qa http://localhost:3000

# or add it to the project
npm install --save-dev vibe-qa
```

vibe-qa uses Playwright's Chromium. If it is not on the machine yet, install it once:

```bash
npx playwright install chromium
```

> The package is not on the npm registry yet. Until it is published, run it straight from GitHub
> (`npx github:cheapbutsimilar/vibe-qa http://localhost:3000`) or from a clone (see [Development](#development)).

## Quickstart

1. Start your app as usual, for example `npm run dev`.
2. Run vibe-qa against it:

   ```bash
   npx vibe-qa http://localhost:3000
   ```

3. Read the summary in the terminal, then open the report:

   ```text
   FAIL  1 blocker, 9 major, 5 minor  ·  7 pages, 14 interactions, 13 screenshots

     blocker page-error-5069da70  Uncaught exception: fixture: crash button exploded
     major   console-error-5a8168fb  Console error: fixture: deliberate console error
     major   http-error-989ddfa3  GET /api/missing → 404 Not Found (fetch)
     major   horizontal-overflow-9235697e  Page scrolls horizontally (576px wider than the viewport)
     …

   Report (Markdown): vibe-qa-out/2026-01-31T09-15-02Z/report.md
   Report (JSON):     vibe-qa-out/2026-01-31T09-15-02Z/report.json
   ```

4. Hand the report to your coding agent: *"Read `vibe-qa-out/<latest>/report.md` and work through the fix checklist."*
5. Run vibe-qa again. Fixed findings disappear; the ones that remain keep their ids.

`localhost:3000` and even a bare port (`3000`) are accepted as the URL.

## Flags

```text
npx vibe-qa <url> [--out dir] [--max-pages 15] [--viewports 1440x900,390x844] [--baseline dir]
                  [--depth 2] [--json] [--headed] [--timeout 15000] [--update-baseline]
npx vibe-qa mcp
```

| Flag | Default | Description |
|---|---|---|
| `--out <dir>` | `vibe-qa-out` | Output root. Every run writes to `<dir>/<timestamp>/`. |
| `--max-pages <n>` | `15` | Maximum number of pages to crawl. |
| `--depth <n>` | `2` | Maximum link depth from the entry URL (the entry URL is depth 0). |
| `--viewports <list>` | `1440x900,390x844` | Comma-separated `WIDTHxHEIGHT` list. Every page is checked and captured at each one. |
| `--baseline <dir>` | `<out>/baseline` | Directory with the baseline screenshots used for visual regression. |
| `--update-baseline` | off | Accept this run's screenshots as the new baseline (no visual findings are reported for that run). |
| `--timeout <ms>` | `15000` | Navigation timeout per page. |
| `--json` | off | Print the JSON report to stdout (progress goes to stderr). The files are written either way. |
| `--headed` | off | Show the browser window while it runs. |
| `--max-actions <n>` | `30` | Maximum number of controls activated per page and viewport. |
| `--no-interact` | off | Do not click or fill anything; only load, measure and capture. |
| `--slow-ms <ms>` | `1000` | Requests slower than this are always reported as timing outliers. |
| `-h`, `--help` / `-v`, `--version` | | Usage and version. |

Exit codes: `0` no blockers, `1` blockers found, `2` usage or setup error (bad flag, Chromium not installed).

## What it checks

| Rule | Severity | Reported when |
|---|---|---|
| `page-load-failed` | blocker | A page cannot be loaded at all (connection refused, timeout before any content). |
| `page-error` | blocker | An uncaught exception or unhandled rejection, on load or after an interaction. |
| `http-error` | blocker / major / minor | A response with status 4xx/5xx. 5xx and a failing entry page are blockers, other 4xx are major, a missing favicon is minor. |
| `request-failed` | major | A request never got a response (DNS, connection reset, CORS failure…). |
| `console-error` / `console-warning` | major / minor | `console.error` / `console.warn` output. |
| `interaction-failed` | major / minor | A visible control cannot be activated. Major when another element sits on top of it. |
| `no-op-control` | minor | Clicking a button had no observable effect at all. |
| `horizontal-overflow` | major | `scrollWidth > clientWidth` on the document: the page scrolls sideways. |
| `element-outside-viewport` | minor / major | An element sticks out of the viewport. Major when the overflow is clipped and the content is unreachable. |
| `fixed-header-overlap` | major | A `position: fixed` bar covers content at the top of the page. |
| `zero-size-clickable` | major | A rendered link, button or input has a 0-width or 0-height box. |
| `text-clipped` | minor | Text is cut off by `overflow: hidden` (ellipsis and line-clamp are treated as intentional). |
| `broken-image` | major | An image finished loading with a natural size of 0. |
| `missing-alt` | minor | An image has no `alt` attribute and is not marked decorative. |
| `missing-viewport-meta` | major | No responsive viewport meta tag (checked at mobile widths). |
| `visual-diff` | major / minor | The screenshot differs from the baseline. Major from 5% changed pixels. |
| `slow-request` | minor | A request was far slower than the rest of the run or above `--slow-ms`. |

The overall result is **FAIL** when at least one blocker exists, otherwise **PASS** (majors and minors are still listed).

### Interactive exploration and safety

vibe-qa enumerates visible buttons, links, tabs, disclosure controls (`<summary>`, `aria-expanded`, `aria-controls`), inputs, selects and textareas, and activates each one once: clicking, typing a benign sample value, toggling, or choosing another option. For every activation it records the state change (URL, DOM mutations, visible text, form state, dialogs, popups, requests) and any new errors.

A heuristic risk classifier decides what is safe. It never activates:

- controls whose label or attributes look destructive, financial or session-ending: delete, remove, reset, logout, pay, checkout, buy, unsubscribe, deactivate… (English and Korean keywords), or that are styled as dangerous (`btn-danger`),
- submit buttons of forms that contain a password or payment field, or that look destructive,
- external links, `mailto:`/`tel:` links, downloads, file inputs and password fields,
- anything inside an element marked `data-vibe-qa="skip"`.

Additionally, native `confirm()` dialogs are answered with Cancel, popups are closed, downloads are cancelled, URLs such as `/logout` or `/items/3/delete` are not crawled, and navigations to another origin are blocked. Everything that was skipped is listed in the report with the reason, so you know what still needs a manual look.

Forms that pass these checks **are submitted** (with the sample values). If that is not acceptable for your app, mark the form with `data-vibe-qa="skip"` or run with `--no-interact`.

### Visual regression

Each run saves full-page screenshots to `<out>/<timestamp>/screens/<page>__<viewport>.png`.

- The first run has no baseline, so it stores its screenshots as the baseline (`<out>/baseline/` or `--baseline <dir>`).
- Later runs compare against it. A changed page produces a `visual-diff` finding with the percentage of changed pixels, the bounding boxes of the changed regions, and a diff image in `<out>/<timestamp>/diffs/`.
- When the change is intended, accept it: `npx vibe-qa <url> --update-baseline`.

Screenshots are taken with animations disabled, before any interaction. The diff is a built-in pixel comparison (no native dependencies).

## Output

```text
vibe-qa-out/
├── baseline/                         baseline screenshots
└── 2026-01-31T09-15-02Z/             one directory per run
    ├── report.md                     for humans and agents
    ├── report.json                   machine-readable
    ├── screens/index__1440x900.png   full-page screenshots, per page and viewport
    └── diffs/index__390x844.diff.png only when a page changed
```

Add `vibe-qa-out/` to `.gitignore`, or commit `vibe-qa-out/baseline/` if you want a shared baseline.

### Example report excerpt

```markdown
# vibe-qa report: FAIL

Target: http://localhost:3000/ · 2026-01-31T09:15:02.000Z · 7 pages · viewports 1440x900, 390x844 · vibe-qa 0.1.0

## Summary

- Result: **FAIL**: 1 blocker must be fixed
- Findings: 15 (blocker 1, major 9, minor 5)
- Pages crawled: 7 (max 15, depth 2)
- Interactions: 14 performed (1 failed), 4 skipped
- Screenshots: 13 in `screens/`
- Visual regression: no previous baseline; 12 screenshots saved as the new baseline

## Fix checklist

1. [ ] `page-error-5069da70` (blocker) Uncaught exception: fixture: crash button exploded. Fix: Fix the uncaught exception thrown at /:59:11. …
2. [ ] `console-error-5a8168fb` (major) Console error: fixture: deliberate console error. Fix: Find where this is logged (reported at /:51:11) …
3. [ ] `http-error-989ddfa3` (major) GET /api/missing → 404 Not Found (fetch). Fix: Either implement the `GET /api/missing` endpoint on the server or correct the URL in the client code …

## Findings

### page-error-5069da70: Uncaught exception: fixture: crash button exploded

- **ID:** `page-error-5069da70`
- **Severity:** blocker
- **Category:** runtime (rule `page-error`)
- **Page:** http://localhost:3000/
- **Viewport:** 1440x900

**Observed:** An uncaught JavaScript exception is thrown after clicking "Crash" (`#crash`) on `/`: "fixture: crash button exploded" at /:59:11.

**Evidence:**

- Uncaught error: `fixture: crash button exploded`
- Triggered by: click on `#crash` ("Crash")
- Screenshot (1440x900): `screens/index__1440x900.png`

**Suggested fix:** Fix the uncaught exception thrown at /:59:11. Reproduce it with the steps in the evidence, correct the faulty code path, and add error handling so one failure cannot break the whole page.

### horizontal-overflow-9235697e: Page scrolls horizontally (576px wider than the viewport)

- **ID:** `horizontal-overflow-9235697e`
- **Severity:** major
- **Category:** layout (rule `horizontal-overflow`)
- **Page:** http://localhost:3000/
- **Viewport:** 1440x900, 390x844

**Observed:** At 1440x900: document.documentElement.scrollWidth is 2016px but clientWidth is 1440px, so the page overflows by 576px and shows a horizontal scrollbar. Widest offender: `#wide` (2000px wide, right edge at 2016px).

**Evidence:**

- DOM selector: `#wide` — at 1440x900: 2000px wide, extends 576px past the right edge — `<div id="wide" style="width: 2000px; background: #eee;">`
- Screenshot (1440x900): `screens/index__1440x900.png`

**Suggested fix:** Constrain `#wide` to its container: replace fixed widths/min-widths with `max-width: 100%` or fluid units, …
```

The report continues with tables of the crawled pages, every interaction and its state change, the skipped controls with reasons, the visual regression result per page and viewport, request timing outliers, and the run configuration.

### `report.json`

```jsonc
{
  "schemaVersion": 1,
  "tool": { "name": "vibe-qa", "version": "0.1.0" },
  "target": { "url": "http://localhost:3000/", "origin": "http://localhost:3000" },
  "summary": {
    "status": "fail",                                   // "fail" when blockers exist, else "pass"
    "counts": { "blocker": 1, "major": 9, "minor": 5, "total": 15 },
    "pagesCrawled": 7,
    "interactions": { "performed": 14, "failed": 1, "skipped": 4 },
    "visual": { "compared": 0, "changed": 0, "newBaselines": 12, "baselineUpdated": false }
  },
  "findings": [
    {
      "id": "http-error-989ddfa3",                      // stable across runs
      "rule": "http-error",
      "severity": "major",                              // blocker | major | minor
      "category": "network",
      "title": "GET /api/missing → 404 Not Found (fetch)",
      "page": "http://localhost:3000/",
      "alsoSeenOn": [],
      "viewports": ["1440x900", "390x844"],
      "observed": "A fetch request `GET /api/missing` is answered with HTTP 404 Not Found while `/` loads.",
      "evidence": [
        { "type": "network", "method": "GET", "url": "http://localhost:3000/api/missing", "status": 404, "resourceType": "fetch" },
        { "type": "screenshot", "path": "screens/index__1440x900.png", "viewport": "1440x900" }
      ],
      "suggestedFix": "Either implement the `GET /api/missing` endpoint on the server or correct the URL in the client code that requests it …",
      "occurrences": 2
    }
  ],
  "fixChecklist": [{ "order": 1, "id": "page-error-5069da70", "severity": "blocker", "title": "…", "page": "…", "fix": "…" }],
  "pages": [],               // per page: status, depth, title, screenshots, visual result per viewport
  "interactions": [],        // every activated control with its state change
  "skippedInteractions": [], // every skipped control with risk, reason code and reason
  "skippedLinks": [],
  "slowRequests": [],
  "notes": []
}
```

Evidence types: `screenshot`, `console`, `error` (with stack), `network`, `selector` (CSS selector, HTML snippet, box), `action` (what was clicked) and `diff` (changed percentage, regions, diff image).

Finding ids are derived from the rule, the page path and the identity of the issue (message, request, selector), not from the port, the viewport or the order of discovery. The same issue therefore keeps its id from run to run.

## How an agent should consume the report

The Markdown report is written to be followed literally. A prompt as short as this works:

> Run `npx vibe-qa http://localhost:3000`, read the generated `report.md`, fix every blocker and major finding in checklist order, then re-run vibe-qa to verify.

What the agent should do with it:

1. **Start at the Fix checklist.** It is ordered by severity (blocker, major, minor) and, within a severity, by how fundamental the problem is (runtime errors and failed requests before layout and polish). Fixing a runtime error often makes later layout findings disappear.
2. **Open the finding with the same id.** *Observed* states what happened and under which circumstances (page, viewport, which control was clicked). *Evidence* says where to look: the console line with its source location, the network entry, the CSS selector with an HTML snippet, the screenshot. *Suggested fix* is a concrete starting point, not a guarantee.
3. **Locate the code.** Selectors and URLs come from the rendered page, so search the codebase for the distinctive parts (an id, a class, an API path, an error message).
4. **Look at the screenshots** for layout and visual findings; paths are relative to the report directory.
5. **Re-run and compare ids.** A finding that is gone is fixed. A finding that is still there has the same id. New ids are regressions introduced by the fix.
6. **Treat skipped controls as untested.** The *Skipped* table lists what vibe-qa deliberately did not touch (delete buttons, logout, payment, external links). Those flows need a manual or dedicated test.
7. **Accept intended visual changes** with `--update-baseline` instead of "fixing" them.

For scripts, `--json` prints the same data to stdout and the exit code tells whether blockers exist:

```bash
npx vibe-qa http://localhost:3000 --json > qa.json || echo "blockers found"
```

## MCP setup

`npx vibe-qa mcp` starts a [Model Context Protocol](https://modelcontextprotocol.io) server on stdio, so an agent can run the QA pass itself.

| Tool | Arguments | Returns |
|---|---|---|
| `run_qa` | `url` (required), `maxPages`, `depth`, `viewports` (array of `"WIDTHxHEIGHT"`), `outDir`, `baselineDir`, `updateBaseline`, `timeoutMs`, `interact`, `maxActions` | The Markdown report, preceded by the paths of the report directory, `report.md` and `report.json`. |
| `read_last_report` | `outDir`, `format` (`"markdown"` or `"json"`) | The most recent report in `outDir`, without running the browser again. |

Both tools publish JSON Schemas for their arguments via `tools/list`. Output is written relative to the directory the server was started in.

Client configuration (Claude Desktop, Cursor, and other clients that use an `mcpServers` map, e.g. a project-level `.mcp.json`):

```json
{
  "mcpServers": {
    "vibe-qa": {
      "command": "npx",
      "args": ["-y", "vibe-qa", "mcp"]
    }
  }
}
```

Claude Code:

```bash
claude mcp add vibe-qa -- npx -y vibe-qa mcp
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.vibe-qa]
command = "npx"
args = ["-y", "vibe-qa", "mcp"]
```

Until the package is on npm, replace `"vibe-qa"` in `args` with `"github:cheapbutsimilar/vibe-qa"`, or point `command`/`args` at a local build: `"command": "node", "args": ["/path/to/vibe-qa/dist/cli.js", "mcp"]`.

## Programmatic use

```ts
import { runQa } from 'vibe-qa';

const { report, markdownPath, exitCode } = await runQa({ url: 'http://localhost:3000', maxPages: 5 });
console.log(report.summary.status, report.findings.length, markdownPath, exitCode);
```

## Limitations

- **Heuristics, not proof.** The risk classifier, the no-op detection and the layout rules are heuristics. Expect occasional false positives (a button whose handler only touches the clipboard looks like a no-op) and false negatives. Treat suggested fixes as starting points.
- **Chromium only.** No Firefox or WebKit, and viewports are resized desktop Chromium, not emulated devices (no touch events, no mobile user agent).
- **No login flow.** vibe-qa does not authenticate. Pages behind a login are only reachable if the app lets a fresh browser in. Forms with password fields are never submitted.
- **One level of interaction.** Each control is activated once, from the freshly loaded state of its page. Controls that only appear after another interaction (the buttons inside a modal, the second step of a wizard) are not explored, and multi-step flows are not attempted.
- **Forms are submitted** unless they look destructive or contain credentials or payment fields. Use `data-vibe-qa="skip"` or `--no-interact` when a submission has side effects you do not want.
- **Server-side redirects to another origin are followed once** by the browser before vibe-qa notices and stops; nothing on the other origin is audited or clicked.
- **Shadow DOM and iframes** are not traversed for controls or layout checks. Canvas-only UIs have no DOM to inspect.
- **Visual diffs need deterministic pages.** Animations are disabled for screenshots, but random content, dates, ads or data that changes between runs will show up as visual changes.
- **Crawling is link-based.** Pages that are only reachable through a search, a deep interaction chain or a URL that is not linked anywhere must be passed as the entry URL in a separate run.
- **Error pages are not audited.** For a page that answers 4xx/5xx only a screenshot is kept.

## Development

```bash
git clone https://github.com/cheapbutsimilar/vibe-qa.git
cd vibe-qa
npm install                       # also builds dist/ via the prepare script
npx playwright install chromium   # once per machine
npm run build                     # tsc → dist/
npm test                          # unit tests + Playwright integration tests
npm run test:unit                 # unit tests only, no browser
node dist/cli.js http://localhost:3000
```

The integration test starts a tiny, deliberately broken fixture app (`test/fixture/server.ts`: a console error, a fetch that returns 404, an overflowing div, a button that throws, a destructive button that must not be clicked, …) and asserts that the report contains exactly those problems. It needs no network access beyond the locally installed Chromium.

Source layout:

| File | Responsibility |
|---|---|
| `src/cli.ts`, `src/args.ts`, `src/config.ts` | Command line, flag parsing, defaults |
| `src/runner.ts` | Crawl loop, per-page and per-viewport audit, origin guard |
| `src/collector.ts` | Console, page error, network and timing collection |
| `src/interact.ts`, `src/risk.ts` | Interactive exploration and the risk classifier |
| `src/inpage.ts`, `src/layout.ts` | In-page measurements and the pure layout rules |
| `src/visual.ts`, `src/png.ts` | Baseline handling, pixel diff, PNG codec |
| `src/findings.ts`, `src/report.ts`, `src/store.ts` | Findings with stable ids, Markdown/JSON rendering, output files |
| `src/mcp.ts` | MCP server (stdio) |

## License

[MIT](LICENSE)
