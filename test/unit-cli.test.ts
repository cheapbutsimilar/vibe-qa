import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HELP, parseCliArgs, UsageError } from '../src/args.js';
import { parseViewports, resolveConfig } from '../src/config.js';
import { startMcpServer, TOOLS } from '../src/mcp.js';
import { VERSION } from '../src/types.js';

const run = (argv: string[]) => {
  const parsed = parseCliArgs(argv);
  assert.equal(parsed.command, 'run');
  return (parsed as Extract<typeof parsed, { command: 'run' }>).config;
};

test('defaults match the documented interface', () => {
  const config = run(['http://localhost:3000']);
  assert.equal(config.url, 'http://localhost:3000/');
  assert.equal(config.outDir, 'vibe-qa-out');
  assert.equal(config.maxPages, 15);
  assert.equal(config.depth, 2);
  assert.equal(config.timeoutMs, 15000);
  assert.deepEqual(
    config.viewports.map((v) => [v.label, v.kind]),
    [
      ['1440x900', 'desktop'],
      ['390x844', 'mobile'],
    ],
  );
  assert.equal(config.baselineDir, null);
  assert.equal(config.updateBaseline, false);
  assert.equal(config.json, false);
  assert.equal(config.headed, false);
  assert.equal(config.interact, true);
});

test('all flags are parsed', () => {
  const config = run([
    'localhost:5173',
    '--out', 'qa',
    '--max-pages', '3',
    '--viewports', '1280x800, 375x667',
    '--baseline', 'golden',
    '--depth', '0',
    '--json',
    '--headed',
    '--timeout', '5000',
    '--update-baseline',
    '--no-interact',
    '--max-actions', '7',
    '--slow-ms', '250',
  ]);
  assert.equal(config.url, 'http://localhost:5173/');
  assert.equal(config.outDir, 'qa');
  assert.equal(config.maxPages, 3);
  assert.deepEqual(config.viewports.map((v) => v.label), ['1280x800', '375x667']);
  assert.equal(config.baselineDir, 'golden');
  assert.equal(config.depth, 0);
  assert.equal(config.json, true);
  assert.equal(config.headed, true);
  assert.equal(config.timeoutMs, 5000);
  assert.equal(config.updateBaseline, true);
  assert.equal(config.interact, false);
  assert.equal(config.maxActions, 7);
  assert.equal(config.slowRequestMs, 250);
  assert.equal(run(['--max-pages=4', 'http://localhost:3000']).maxPages, 4, 'flags may come first and use =');
});

test('subcommands and informational flags', () => {
  assert.deepEqual(parseCliArgs(['mcp']), { command: 'mcp' });
  assert.deepEqual(parseCliArgs(['--help']), { command: 'help' });
  assert.deepEqual(parseCliArgs(['-h']), { command: 'help' });
  assert.deepEqual(parseCliArgs(['--version']), { command: 'version' });
  assert.deepEqual(parseCliArgs(['http://localhost:3000', '--help']), { command: 'help' });
});

test('invalid invocations raise UsageError', () => {
  const bad: string[][] = [
    [],
    ['http://a.test', 'http://b.test'],
    ['mcp', 'extra'],
    ['http://localhost:3000', '--max-pages', 'many'],
    ['http://localhost:3000', '--max-pages', '0'],
    ['http://localhost:3000', '--depth', '-1'],
    ['http://localhost:3000', '--viewports', 'big'],
    ['http://localhost:3000', '--viewports', '10x10'],
    ['http://localhost:3000', '--timeout'],
    ['http://localhost:3000', '--nope'],
    ['ftp://example.com'],
  ];
  for (const argv of bad) {
    assert.throws(() => parseCliArgs(argv), UsageError, `expected a usage error for: ${argv.join(' ')}`);
  }
});

test('help documents every flag of the interface', () => {
  for (const flag of ['--out', '--max-pages', '--viewports', '--baseline', '--depth', '--json', '--headed', '--timeout', '--update-baseline']) {
    assert.ok(HELP.includes(flag), `help should mention ${flag}`);
  }
  assert.ok(HELP.includes('vibe-qa mcp'));
});

test('parseViewports', () => {
  assert.deepEqual(parseViewports('1440x900,390x844').map((v) => `${v.width}/${v.height}/${v.kind}`), [
    '1440/900/desktop',
    '390/844/mobile',
  ]);
  assert.equal(parseViewports('768X1024')[0].kind, 'tablet');
  assert.equal(parseViewports('800x600,800x600').length, 1, 'duplicates are dropped');
  assert.deepEqual(parseViewports(['1024x768']).map((v) => v.label), ['1024x768']);
  assert.throws(() => parseViewports(''), /At least one viewport/);
  assert.throws(() => parseViewports('1440'), /Invalid viewport/);
  assert.throws(() => parseViewports('99999x100'), /Invalid viewport|out of range/);
});

test('resolveConfig validates programmatic input', () => {
  assert.equal(resolveConfig({ url: '3000' }).url, 'http://localhost:3000/');
  assert.deepEqual(resolveConfig({ url: '3000', viewports: ['800x600'] }).viewports.map((v) => v.label), ['800x600']);
  assert.throws(() => resolveConfig({ url: '3000', maxPages: 0 }), /max-pages/);
  assert.throws(() => resolveConfig({ url: '3000', maxPages: 1.5 }), /max-pages/);
  assert.throws(() => resolveConfig({ url: '' }), /empty/);
});

test('VERSION matches package.json', () => {
  const pkgPath = fileURLToPath(new URL('../../package.json', import.meta.url));
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  assert.equal(VERSION, pkg.version);
  assert.equal(pkg.bin['vibe-qa'], 'dist/cli.js');
  assert.equal(pkg.type, 'module');
});

// ---------------------------------------------------------------------------
// MCP protocol (no browser involved)
// ---------------------------------------------------------------------------

function mcpSession() {
  const input = new PassThrough();
  const output = new PassThrough();
  const closed = startMcpServer({ input, output, logger: { info() {}, warn() {} } });
  const waiting = new Map<number, (message: any) => void>();
  const unsolicited: any[] = [];
  let buffer = '';
  output.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const message = JSON.parse(line);
      const resolve = waiting.get(message.id);
      if (resolve) {
        waiting.delete(message.id);
        resolve(message);
      } else {
        unsolicited.push(message);
      }
    }
  });
  let nextId = 1;
  return {
    unsolicited,
    request(method: string, params?: unknown): Promise<any> {
      const id = nextId++;
      const reply = new Promise<any>((resolve) => waiting.set(id, resolve));
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return reply;
    },
    raw(line: string): void {
      input.write(`${line}\n`);
    },
    async close(): Promise<void> {
      input.end();
      await closed;
    },
  };
}

test('mcp: initialize handshake negotiates the protocol version', async () => {
  const session = mcpSession();
  const init = await session.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  });
  assert.equal(init.jsonrpc, '2.0');
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.result.serverInfo.name, 'vibe-qa');
  assert.equal(init.result.serverInfo.version, VERSION);
  assert.ok(init.result.capabilities.tools);
  assert.ok(init.result.instructions.includes('run_qa'));

  const old = await session.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  assert.equal(old.result.protocolVersion, '2024-11-05');
  const unknown = await session.request('initialize', { protocolVersion: '1999-01-01', capabilities: {} });
  assert.match(unknown.result.protocolVersion, /^\d{4}-\d{2}-\d{2}$/);

  session.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  assert.deepEqual((await session.request('ping')).result, {});
  assert.deepEqual(session.unsolicited, [], 'notifications get no response');
  await session.close();
});

test('mcp: tools/list exposes run_qa and read_last_report with JSON schemas', async () => {
  const session = mcpSession();
  const { result } = await session.request('tools/list');
  assert.deepEqual(result.tools.map((tool: any) => tool.name), ['run_qa', 'read_last_report']);
  for (const tool of result.tools) {
    assert.ok(tool.description.length > 40);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(typeof tool.inputSchema.properties, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  const runQa = result.tools[0];
  assert.deepEqual(runQa.inputSchema.required, ['url']);
  assert.equal(runQa.inputSchema.properties.url.type, 'string');
  assert.equal(runQa.inputSchema.properties.maxPages.type, 'integer');
  assert.equal(runQa.inputSchema.properties.viewports.type, 'array');
  assert.deepEqual(result.tools[1].inputSchema.properties.format.enum, ['markdown', 'json']);
  assert.equal(TOOLS.length, 2);
  await session.close();
});

test('mcp: errors are reported the way clients expect', async () => {
  const session = mcpSession();

  const unknownMethod = await session.request('resources/list');
  assert.equal(unknownMethod.error.code, -32601);

  const unknownTool = await session.request('tools/call', { name: 'nope', arguments: {} });
  assert.equal(unknownTool.error.code, -32602);

  const missingUrl = await session.request('tools/call', { name: 'run_qa', arguments: {} });
  assert.equal(missingUrl.result.isError, true);
  assert.match(missingUrl.result.content[0].text, /"url" is required/);

  const badType = await session.request('tools/call', { name: 'run_qa', arguments: { url: 'http://localhost:1', maxPages: 'three' } });
  assert.equal(badType.result.isError, true);
  assert.match(badType.result.content[0].text, /"maxPages" must be an integer/);

  const extra = await session.request('tools/call', { name: 'run_qa', arguments: { url: 'http://localhost:1', shell: 'rm -rf' } });
  assert.equal(extra.result.isError, true);
  assert.match(extra.result.content[0].text, /Unknown argument/);

  const noReport = await session.request('tools/call', {
    name: 'read_last_report',
    arguments: { outDir: 'definitely/not/a/real/dir' },
  });
  assert.equal(noReport.result.isError, true);
  assert.match(noReport.result.content[0].text, /No vibe-qa report found/);

  const badFormat = await session.request('tools/call', { name: 'read_last_report', arguments: { format: 'pdf' } });
  assert.equal(badFormat.result.isError, true);

  session.raw('this is not json');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(session.unsolicited.at(-1).error.code, -32700);

  await session.close();
});
