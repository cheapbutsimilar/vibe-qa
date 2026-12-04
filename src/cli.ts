#!/usr/bin/env node
import { relative } from 'node:path';
import { HELP, parseCliArgs, UsageError, type CliCommand } from './args.js';
import { VERSION, type Logger, type QaConfig } from './types.js';

const logger: Logger = {
  info: (message) => process.stderr.write(`vibe-qa: ${message}\n`),
  warn: (message) => process.stderr.write(`vibe-qa: warning: ${message}\n`),
};

const shown = (path: string): string => {
  const rel = relative(process.cwd(), path);
  return rel === '' || rel.startsWith('..') ? path : rel;
};

async function run(config: QaConfig): Promise<number> {
  const { runQa, BrowserUnavailableError } = await import('./runner.js');
  logger.info(
    `${config.url} · up to ${config.maxPages} pages, depth ${config.depth} · viewports ${config.viewports.map((v) => v.label).join(', ')}`,
  );

  let result;
  try {
    result = await runQa(config, logger);
  } catch (error) {
    if (error instanceof BrowserUnavailableError) {
      process.stderr.write(`vibe-qa: ${error.message}\n`);
      return 2;
    }
    throw error;
  }

  const { report } = result;
  if (config.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const { counts } = report.summary;
    const lines = [
      '',
      `${report.summary.status === 'fail' ? 'FAIL' : 'PASS'}  ${counts.blocker} blocker, ${counts.major} major, ${counts.minor} minor` +
        `  ·  ${report.summary.pagesCrawled} pages, ${report.summary.interactions.performed} interactions, ${report.summary.screenshots} screenshots`,
      '',
    ];
    for (const finding of report.findings.slice(0, 15)) {
      lines.push(`  ${finding.severity.padEnd(7)} ${finding.id}  ${finding.title}`);
    }
    if (report.findings.length > 15) lines.push(`  … ${report.findings.length - 15} more in the report`);
    if (report.findings.length > 0) lines.push('');
    lines.push(`Report (Markdown): ${shown(result.markdownPath)}`);
    lines.push(`Report (JSON):     ${shown(result.jsonPath)}`);
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  logger.info(`report written to ${shown(result.runDir)}`);
  return result.exitCode;
}

async function main(): Promise<number> {
  let command: CliCommand;
  try {
    command = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`vibe-qa: ${error.message}\n\nRun \`vibe-qa --help\` for usage.\n`);
    return 2;
  }

  switch (command.command) {
    case 'help':
      process.stdout.write(HELP);
      return 0;
    case 'version':
      process.stdout.write(`${VERSION}\n`);
      return 0;
    case 'mcp': {
      const { startMcpServer } = await import('./mcp.js');
      await startMcpServer();
      return 0;
    }
    case 'run':
      return run(command.config);
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    process.stderr.write(`vibe-qa: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 2;
  },
);
