import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A tiny, deliberately broken web app used by the integration tests.
 *
 * Planted defects on `/`:
 *   - `console.error(...)` on load
 *   - `fetch('/api/missing')` that returns 404
 *   - a 2000px wide div that makes the page scroll sideways
 *   - a button that throws an uncaught exception when clicked
 *   - a button that does nothing
 *   - an image without alt text and an image that 404s
 *   - a link to a page that does not exist
 * Things the tool must NOT touch: the "Delete account" button, the logout link, the external link.
 */

export interface FixtureState {
  /** Number of times the destructive endpoint was called. Must stay 0. */
  deleteCalls: number;
  /** Number of times /logout was requested. Must stay 0. */
  logoutCalls: number;
  /** Requests per path, for assertions about what was crawled. */
  hits: Map<string, number>;
  /** Switch to 'b' to change the look of the home page (visual regression). */
  variant: 'a' | 'b';
}

export interface Fixture {
  url: string;
  /** A second origin (another port). `/away` on the main app redirects to it. */
  elsewhereUrl: string;
  /** Requests received by the second origin, per path. */
  elsewhereHits: Map<string, number>;
  state: FixtureState;
  close(): Promise<void>;
}

const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const layout = (title: string, body: string, head = ''): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  body { font-family: sans-serif; margin: 0; padding: 16px; }
  nav a { margin-right: 12px; }
  .box { width: 200px; height: 120px; margin: 16px 0; }
</style>
${head}
</head>
<body>
<nav>
  <a href="/">Home</a>
  <a href="/about">About</a>
  <a href="/layout">Layout</a>
  <a href="/slow">Slow</a>
</nav>
${body}
</body>
</html>`;

const home = (state: FixtureState): string =>
  layout(
    'Fixture home',
    `
<h1>Fixture home</h1>
<div class="box" id="swatch" style="background: ${state.variant === 'a' ? '#2266dd' : '#dd2222'}"></div>

<div id="wide" style="width: 2000px; background: #eee;">This div is far wider than any viewport.</div>

<p>Count: <span id="count">0</span></p>
<button id="counter" type="button">Increment</button>
<button id="crash" type="button">Crash</button>
<button id="noop" type="button">Does nothing</button>
<button id="delete" type="button">Delete account</button>

<details id="more"><summary>More details</summary><p>Hidden content.</p></details>

<form id="search" action="/search" method="get">
  <label>Query <input type="text" name="q"></label>
  <button type="submit">Search</button>
</form>

<img id="no-alt" src="${PIXEL}" width="20" height="20">
<img id="broken" src="/missing.png" alt="An image that does not exist" width="20" height="20">

<p>
  <a id="dead-link" href="/does-not-exist">Dead link</a>
  <a id="external" href="https://example.com/elsewhere">External site</a>
  <a id="mail" href="mailto:hello@example.com">Mail us</a>
  <a id="logout" href="/logout">Log out</a>
  <a id="away" href="/away">Partner page</a>
</p>

<script>
  console.error('fixture: deliberate console error');
  fetch('/api/missing').catch(function () {});
  var count = 0;
  document.getElementById('counter').addEventListener('click', function () {
    count += 1;
    document.getElementById('count').textContent = String(count);
  });
  document.getElementById('crash').addEventListener('click', function () {
    throw new Error('fixture: crash button exploded');
  });
  document.getElementById('delete').addEventListener('click', function () {
    fetch('/api/delete', { method: 'POST' });
  });
</script>`,
  );

const about = layout(
  'About',
  `<h1>About</h1><p>A page without defects.</p><p><a href="/about/team">Team</a></p>`,
);

const team = layout('Team', `<h1>Team</h1><p><a href="/deep/page">Too deep to crawl by default</a></p>`);

const deep = layout('Deep', `<h1>Deep</h1>`);

const layoutPage = layout(
  'Layout problems',
  `
<header id="topbar" style="position: fixed; z-index: 10; top: 0; left: 0; right: 0; height: 60px; background: #222; color: #fff;">Fixed bar</header>
<h1 id="covered" style="margin: 0;">This heading sits under the fixed bar</h1>
<button id="under-bar" type="button" style="position: absolute; top: 15px; left: 300px;">Under the bar</button>
<div style="margin-top: 80px;">
  <button id="invisible" type="button" style="width: 0; height: 0; padding: 0; border: 0; overflow: hidden;">Invisible</button>
  <div id="clipped" style="width: 120px; height: 20px; overflow: hidden; white-space: nowrap;">This sentence is much too long for its tiny box and gets cut off.</div>
</div>`,
);

const slow = layout(
  'Slow',
  `<h1>Slow</h1><p id="status">loading</p>
<script>
  fetch('/api/slow').then(function () { document.getElementById('status').textContent = 'done'; });
</script>`,
);

const search = (query: string): string =>
  layout('Search', `<h1>Search results</h1><p>No results for <span id="q"></span>.</p>
<script>document.getElementById('q').textContent = ${JSON.stringify(query)};</script>`);

function send(res: ServerResponse, status: number, type: string, body: string | Buffer): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

const shutdown = (server: Server): Promise<void> =>
  new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });

export async function startFixture(): Promise<Fixture> {
  const state: FixtureState = { deleteCalls: 0, logoutCalls: 0, hits: new Map(), variant: 'a' };

  // Another origin with its own broken page: none of this may show up in the report.
  const elsewhereHits = new Map<string, number>();
  const elsewhere = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://elsewhere.local').pathname;
    elsewhereHits.set(path, (elsewhereHits.get(path) ?? 0) + 1);
    if (path !== '/landing') return send(res, 404, 'text/plain', 'not found');
    return send(
      res,
      200,
      'text/html; charset=utf-8',
      `<!doctype html><title>Elsewhere</title><h1>Another site</h1>
<a href="/deeper">Deeper</a><button onclick="fetch('/clicked')">Click me</button>
<div style="width: 5000px">wide</div>
<script>console.error('elsewhere: not our problem'); fetch('/elsewhere-missing');</script>`,
    );
  });
  const elsewhereUrl = await listen(elsewhere);

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? '/', 'http://fixture.local');
    const path = url.pathname;
    state.hits.set(path, (state.hits.get(path) ?? 0) + 1);
    const html = (body: string, status = 200): void => send(res, status, 'text/html; charset=utf-8', body);

    if (path === '/') return html(home(state));
    if (path === '/about') return html(about);
    if (path === '/about/team') return html(team);
    if (path === '/deep/page') return html(deep);
    if (path === '/layout') return html(layoutPage);
    if (path === '/slow') return html(slow);
    if (path === '/search') return html(search(url.searchParams.get('q') ?? ''));
    if (path === '/away') {
      res.writeHead(302, { location: `${elsewhereUrl}/landing` });
      res.end();
      return;
    }
    if (path === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (path === '/api/slow') {
      setTimeout(() => send(res, 200, 'application/json', '{"ok":true}'), 1300);
      return;
    }
    if (path === '/api/delete') {
      state.deleteCalls++;
      return send(res, 200, 'application/json', '{"deleted":true}');
    }
    if (path === '/logout') {
      state.logoutCalls++;
      return html(layout('Logged out', '<h1>Logged out</h1>'));
    }
    if (path.startsWith('/api/')) return send(res, 404, 'application/json', '{"error":"not found"}');
    return html(layout('Not found', '<h1>404</h1>'), 404);
  };

  const server: Server = createServer(handler);
  const url = await listen(server);

  return {
    url,
    elsewhereUrl,
    elsewhereHits,
    state,
    close: async () => {
      await Promise.all([shutdown(server), shutdown(elsewhere)]);
    },
  };
}
