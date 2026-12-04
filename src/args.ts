import { parseArgs } from 'node:util';
import { DEFAULT_VIEWPORTS, DEFAULTS, resolveConfig } from './config.js';
import { VERSION, type QaConfig } from './types.js';

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export type CliCommand =
  | { command: 'run'; config: QaConfig }
  | { command: 'mcp' }
  | { command: 'help' }
  | { command: 'version' };

export const HELP = `vibe-qa ${VERSION}: one-command E2E + visual regression QA for vibe-coded web apps

Usage
  npx vibe-qa <url> [options]     Crawl a running app and write an agent-ready QA report
  npx vibe-qa mcp                 Start the MCP server on stdio (tools: run_qa, read_last_report)

Options
  --out <dir>            Output root; each run goes to <dir>/<timestamp>/   [${DEFAULTS.outDir}]
  --max-pages <n>        Maximum number of pages to crawl                    [${DEFAULTS.maxPages}]
  --depth <n>            Maximum link depth from the entry URL               [${DEFAULTS.depth}]
  --viewports <list>     Comma-separated WIDTHxHEIGHT list                   [${DEFAULT_VIEWPORTS}]
  --baseline <dir>       Baseline screenshot directory                       [<out>/baseline]
  --update-baseline      Accept this run's screenshots as the new baseline
  --timeout <ms>         Navigation timeout per page                         [${DEFAULTS.timeoutMs}]
  --max-actions <n>      Controls activated per page and viewport            [${DEFAULTS.maxActions}]
  --no-interact          Do not click or fill anything, only load and measure
  --slow-ms <ms>         Requests slower than this are reported              [${DEFAULTS.slowRequestMs}]
  --json                 Print the JSON report to stdout
  --headed               Show the browser window
  -h, --help             Show this help
  -v, --version          Show the version

Exit codes
  0  no blockers    1  blockers found    2  usage or setup error

Examples
  npx vibe-qa http://localhost:3000
  npx vibe-qa localhost:5173 --max-pages 5 --viewports 1280x800,375x667
  npx vibe-qa http://localhost:3000 --update-baseline
`;

/** Parses `process.argv.slice(2)`. Throws `UsageError` for anything invalid. */
export function parseCliArgs(argv: string[]): CliCommand {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        out: { type: 'string' },
        'max-pages': { type: 'string' },
        depth: { type: 'string' },
        viewports: { type: 'string' },
        baseline: { type: 'string' },
        'update-baseline': { type: 'boolean' },
        timeout: { type: 'string' },
        'max-actions': { type: 'string' },
        'no-interact': { type: 'boolean' },
        'slow-ms': { type: 'string' },
        json: { type: 'boolean' },
        headed: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }

  const { values, positionals } = parsed;
  if (values.help) return { command: 'help' };
  if (values.version) return { command: 'version' };
  if (positionals.length === 0) throw new UsageError('Missing <url>. Example: npx vibe-qa http://localhost:3000');
  if (positionals[0] === 'mcp') {
    if (positionals.length > 1) throw new UsageError('`vibe-qa mcp` takes no arguments');
    return { command: 'mcp' };
  }
  if (positionals.length > 1) {
    throw new UsageError(`Expected a single <url>, got: ${positionals.join(' ')}`);
  }

  const number = (value: string | undefined, name: string): number | undefined => {
    if (value === undefined) return undefined;
    if (!/^\d+$/.test(value)) throw new UsageError(`--${name} expects a non-negative integer, got "${value}"`);
    return Number(value);
  };

  try {
    return {
      command: 'run',
      config: resolveConfig({
        url: positionals[0],
        outDir: values.out,
        maxPages: number(values['max-pages'], 'max-pages'),
        depth: number(values.depth, 'depth'),
        viewports: values.viewports,
        baselineDir: values.baseline,
        updateBaseline: values['update-baseline'],
        timeoutMs: number(values.timeout, 'timeout'),
        maxActions: number(values['max-actions'], 'max-actions'),
        interact: values['no-interact'] ? false : undefined,
        slowRequestMs: number(values['slow-ms'], 'slow-ms'),
        json: values.json,
        headed: values.headed,
      }),
    };
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}
