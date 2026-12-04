import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { DEFAULT_VIEWPORTS, DEFAULTS } from './config.js';
import { readLatestReport } from './store.js';
import { VERSION, type Logger } from './types.js';

/**
 * Minimal Model Context Protocol server over stdio (newline-delimited JSON-RPC 2.0).
 *
 * Only the parts of the protocol that tools need are implemented: `initialize`, `ping`,
 * `tools/list` and `tools/call`. stdout carries protocol messages only; all logging goes to stderr.
 */

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_TEXT = 200_000;

type JsonRpcId = string | number;

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId | null;
  method: string;
  params?: Record<string, unknown>;
}

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export const TOOLS = [
  {
    name: 'run_qa',
    title: 'Run vibe-qa',
    description:
      'Crawl a running web app (usually a local dev server) with a headless browser and return an agent-ready QA report in Markdown: ' +
      'console errors, uncaught exceptions, 4xx/5xx responses, broken interactions, layout problems at desktop and mobile viewports, ' +
      'and visual regressions against the previous baseline. Each finding has a stable id, severity (blocker/major/minor), evidence and a suggested fix. ' +
      'Safe by design: it never leaves the origin and never activates destructive-looking controls (delete, logout, pay…). ' +
      'The full report is also written to <outDir>/<timestamp>/report.md and report.json.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Entry URL of the running app, e.g. http://localhost:3000',
        },
        maxPages: {
          type: 'integer',
          minimum: 1,
          default: DEFAULTS.maxPages,
          description: 'Maximum number of same-origin pages to crawl.',
        },
        depth: {
          type: 'integer',
          minimum: 0,
          default: DEFAULTS.depth,
          description: 'Maximum link depth from the entry URL.',
        },
        viewports: {
          type: 'array',
          items: { type: 'string', pattern: '^\\d+x\\d+$' },
          default: DEFAULT_VIEWPORTS.split(','),
          description: 'Viewports to check, as WIDTHxHEIGHT strings.',
        },
        outDir: {
          type: 'string',
          default: DEFAULTS.outDir,
          description: 'Output root directory, relative to the server working directory.',
        },
        baselineDir: {
          type: 'string',
          description: 'Baseline screenshot directory. Defaults to <outDir>/baseline.',
        },
        updateBaseline: {
          type: 'boolean',
          default: false,
          description: "Accept this run's screenshots as the new visual baseline.",
        },
        timeoutMs: {
          type: 'integer',
          minimum: 100,
          default: DEFAULTS.timeoutMs,
          description: 'Navigation timeout per page in milliseconds.',
        },
        interact: {
          type: 'boolean',
          default: true,
          description: 'Click/fill safe interactive controls. Set false to only load and measure pages.',
        },
        maxActions: {
          type: 'integer',
          minimum: 0,
          default: DEFAULTS.maxActions,
          description: 'Maximum number of controls activated per page and viewport.',
        },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_last_report',
    title: 'Read the last vibe-qa report',
    description:
      'Return the most recent vibe-qa report from the output directory without running the browser again. ' +
      'Use format "markdown" (default) to read it, or "json" for the machine-readable findings array.',
    inputSchema: {
      type: 'object',
      properties: {
        outDir: {
          type: 'string',
          default: DEFAULTS.outDir,
          description: 'Output root directory that was used for the run.',
        },
        format: {
          type: 'string',
          enum: ['markdown', 'json'],
          default: 'markdown',
          description: 'Which report file to return.',
        },
      },
      additionalProperties: false,
    },
  },
] as const;

class InvalidParams extends Error {}

const text = (value: string, isError = false): ToolResult => ({
  content: [{ type: 'text', text: value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}\n\n[truncated]` : value }],
  ...(isError ? { isError: true } : {}),
});

function optional<T>(args: Record<string, unknown>, key: string, check: (value: unknown) => value is T, expected: string): T | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!check(value)) throw new InvalidParams(`"${key}" must be ${expected}`);
  return value;
}

const isString = (value: unknown): value is string => typeof value === 'string';
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
const isInteger = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value);
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

function rejectUnknownKeys(args: Record<string, unknown>, tool: (typeof TOOLS)[number]): void {
  const allowed = Object.keys(tool.inputSchema.properties);
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new InvalidParams(`Unknown argument(s) for ${tool.name}: ${unknown.join(', ')}. Allowed: ${allowed.join(', ')}`);
  }
}

async function runQaTool(args: Record<string, unknown>, logger: Logger): Promise<ToolResult> {
  rejectUnknownKeys(args, TOOLS[0]);
  const url = args.url;
  if (!isString(url) || url.trim() === '') throw new InvalidParams('"url" is required and must be a string');

  const input = {
    url,
    maxPages: optional(args, 'maxPages', isInteger, 'an integer'),
    depth: optional(args, 'depth', isInteger, 'an integer'),
    viewports: optional(args, 'viewports', isStringArray, 'an array of "WIDTHxHEIGHT" strings'),
    outDir: optional(args, 'outDir', isString, 'a string'),
    baselineDir: optional(args, 'baselineDir', isString, 'a string'),
    updateBaseline: optional(args, 'updateBaseline', isBoolean, 'a boolean'),
    timeoutMs: optional(args, 'timeoutMs', isInteger, 'an integer'),
    interact: optional(args, 'interact', isBoolean, 'a boolean'),
    maxActions: optional(args, 'maxActions', isInteger, 'an integer'),
  };

  // Loaded lazily so that listing tools never needs the browser dependency.
  const { runQa } = await import('./runner.js');
  const result = await runQa(input, logger);

  const markdown = readFileSync(result.markdownPath, 'utf8');
  const header =
    `Report directory: ${result.runDir}\n` +
    `Markdown: ${result.markdownPath}\n` +
    `JSON: ${result.jsonPath}\n` +
    '(Evidence paths in the report are relative to the report directory.)\n\n';
  return text(header + markdown);
}

function readLastReportTool(args: Record<string, unknown>): ToolResult {
  rejectUnknownKeys(args, TOOLS[1]);
  const outDir = optional(args, 'outDir', isString, 'a string') ?? DEFAULTS.outDir;
  const format = optional(args, 'format', isString, '"markdown" or "json"') ?? 'markdown';
  if (format !== 'markdown' && format !== 'json') throw new InvalidParams('"format" must be "markdown" or "json"');
  const latest = readLatestReport(outDir, format);
  if (!latest) {
    return text(`No vibe-qa report found in "${outDir}". Run the run_qa tool (or \`npx vibe-qa <url>\`) first.`, true);
  }
  if (format === 'json') return text(latest.content);
  return text(`Report directory: ${latest.runDir}\n\n${latest.content}`);
}

export interface McpServerOptions {
  input?: Readable;
  output?: Writable;
  logger?: Logger;
}

/** Starts the server and resolves when the input stream ends. */
export function startMcpServer(options: McpServerOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const logger: Logger = options.logger ?? {
    info: (message) => process.stderr.write(`[vibe-qa] ${message}\n`),
    warn: (message) => process.stderr.write(`[vibe-qa] warning: ${message}\n`),
  };

  const send = (message: object): void => {
    output.write(`${JSON.stringify(message)}\n`);
  };
  const reply = (id: JsonRpcId, result: unknown): void => send({ jsonrpc: '2.0', id, result });
  const fail = (id: JsonRpcId | null, code: number, message: string): void =>
    send({ jsonrpc: '2.0', id, error: { code, message } });

  // One browser run at a time keeps output directories and machine load predictable.
  let queue: Promise<unknown> = Promise.resolve();
  const pending = new Set<Promise<unknown>>();

  const callTool = async (name: string, args: Record<string, unknown>): Promise<ToolResult> => {
    if (name === 'run_qa') {
      const run = queue.then(() => runQaTool(args, logger));
      queue = run.catch(() => {});
      return run;
    }
    if (name === 'read_last_report') return readLastReportTool(args);
    throw new InvalidParams(`Unknown tool: ${name}`);
  };

  const handle = async (message: JsonRpcRequest): Promise<void> => {
    const id = message.id ?? null;
    const isRequest = id !== null;
    switch (message.method) {
      case 'initialize': {
        if (!isRequest) return;
        const requested = message.params?.protocolVersion;
        const protocolVersion =
          typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : SUPPORTED_PROTOCOL_VERSIONS[1];
        reply(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'vibe-qa', title: 'vibe-qa', version: VERSION },
          instructions:
            'Use run_qa with the URL of a running web app to get a QA report with stable finding ids, evidence and suggested fixes. ' +
            'Fix the findings in the order of the "Fix checklist", then call run_qa again to verify. ' +
            'Use read_last_report to re-read the previous report without re-running the browser.',
        });
        return;
      }
      case 'ping':
        if (isRequest) reply(id, {});
        return;
      case 'tools/list':
        if (isRequest) reply(id, { tools: TOOLS });
        return;
      case 'tools/call': {
        if (!isRequest) return;
        const name = message.params?.name;
        const args = message.params?.arguments ?? {};
        if (typeof name !== 'string') return fail(id, -32602, 'tools/call requires a tool name');
        if (typeof args !== 'object' || args === null || Array.isArray(args)) {
          return fail(id, -32602, 'tools/call arguments must be an object');
        }
        if (!TOOLS.some((tool) => tool.name === name)) return fail(id, -32602, `Unknown tool: ${name}`);
        try {
          reply(id, await callTool(name, args as Record<string, unknown>));
        } catch (error) {
          // Tool failures are reported in-band so the model can read and react to them.
          const detail = error instanceof Error ? error.message : String(error);
          logger.warn(`${name} failed: ${detail}`);
          reply(id, text(`${name} failed: ${detail}`, true));
        }
        return;
      }
      default:
        if (message.method.startsWith('notifications/')) return;
        if (isRequest) fail(id, -32601, `Method not found: ${message.method}`);
    }
  };

  const dispatch = (raw: unknown): void => {
    if (typeof raw !== 'object' || raw === null || typeof (raw as JsonRpcRequest).method !== 'string') {
      // Responses to requests we never send, or malformed messages.
      if (typeof raw === 'object' && raw !== null && ('result' in raw || 'error' in raw)) return;
      fail(null, -32600, 'Invalid Request');
      return;
    }
    const task = handle(raw as JsonRpcRequest).catch((error) => {
      const id = (raw as JsonRpcRequest).id ?? null;
      if (id !== null) fail(id, -32603, error instanceof Error ? error.message : String(error));
    });
    pending.add(task);
    void task.finally(() => pending.delete(task));
  };

  return new Promise((resolveClosed) => {
    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.on('line', (line) => {
      const trimmed = line.trim();
      if (trimmed === '') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        fail(null, -32700, 'Parse error');
        return;
      }
      if (Array.isArray(parsed)) parsed.forEach(dispatch);
      else dispatch(parsed);
    });
    lines.on('close', () => {
      // Let in-flight tool calls finish writing their responses before the process exits.
      void Promise.allSettled([...pending]).then(() => resolveClosed());
    });
  });
}
