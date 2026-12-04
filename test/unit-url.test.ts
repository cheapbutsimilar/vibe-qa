import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyHref, isRiskyPath, isSameOrigin, normalizeUrl, pageSlug, pathKey, toTargetUrl } from '../src/url.js';

test('normalizeUrl resolves relative URLs against the base', () => {
  assert.equal(normalizeUrl('/about', 'http://localhost:3000/'), 'http://localhost:3000/about');
  assert.equal(normalizeUrl('team', 'http://localhost:3000/about/'), 'http://localhost:3000/about/team');
  assert.equal(normalizeUrl('../x', 'http://localhost:3000/a/b/c'), 'http://localhost:3000/a/x');
});

test('normalizeUrl drops fragments, trailing slashes, index.html and default ports', () => {
  assert.equal(normalizeUrl('http://localhost:3000/about/#team'), 'http://localhost:3000/about');
  assert.equal(normalizeUrl('http://localhost:3000/docs/index.html'), 'http://localhost:3000/docs');
  assert.equal(normalizeUrl('http://localhost:3000/index.html'), 'http://localhost:3000/');
  assert.equal(normalizeUrl('http://localhost:3000'), 'http://localhost:3000/');
  assert.equal(normalizeUrl('http://Example.COM:80/A//b/'), 'http://example.com/A/b');
  assert.equal(normalizeUrl('https://example.com:443/'), 'https://example.com/');
});

test('normalizeUrl keeps hash-router routes but not plain anchors', () => {
  assert.equal(normalizeUrl('http://localhost:3000/#/users/1'), 'http://localhost:3000/#/users/1');
  assert.equal(normalizeUrl('http://localhost:3000/#!/users'), 'http://localhost:3000/#!/users');
  assert.equal(normalizeUrl('http://localhost:3000/#top'), 'http://localhost:3000/');
  assert.equal(normalizeUrl('http://localhost:3000/#/'), 'http://localhost:3000/');
});

test('normalizeUrl sorts query parameters and removes tracking parameters', () => {
  assert.equal(
    normalizeUrl('http://localhost:3000/list?b=2&a=1&utm_source=x&fbclid=abc'),
    'http://localhost:3000/list?a=1&b=2',
  );
  assert.equal(normalizeUrl('http://localhost:3000/list?tag=b&tag=a'), 'http://localhost:3000/list?tag=a&tag=b');
  assert.equal(normalizeUrl('http://localhost:3000/list?utm_campaign=x'), 'http://localhost:3000/list');
});

test('normalizeUrl dedupes equivalent spellings of the same page', () => {
  const variants = [
    'http://localhost:3000/about',
    'http://localhost:3000/about/',
    'http://localhost:3000/about#section',
    'http://LOCALHOST:3000/about?utm_medium=email',
    'http://user:secret@localhost:3000//about',
  ];
  assert.equal(new Set(variants.map((v) => normalizeUrl(v))).size, 1);
});

test('normalizeUrl rejects anything that is not http(s)', () => {
  assert.equal(normalizeUrl('mailto:a@b.c'), null);
  assert.equal(normalizeUrl('tel:+123'), null);
  assert.equal(normalizeUrl('javascript:void(0)'), null);
  assert.equal(normalizeUrl('ftp://example.com/file'), null);
  assert.equal(normalizeUrl('not a url'), null);
  assert.equal(normalizeUrl('data:text/html,hi'), null);
});

test('classifyHref separates internal, anchor, external and non-page links', () => {
  const page = 'http://localhost:3000/docs';
  assert.deepEqual(classifyHref('/pricing', page), { kind: 'internal', url: 'http://localhost:3000/pricing' });
  assert.deepEqual(classifyHref('#install', page), { kind: 'anchor', url: 'http://localhost:3000/docs' });
  assert.deepEqual(classifyHref('/docs/', page), { kind: 'anchor', url: 'http://localhost:3000/docs' });
  assert.equal(classifyHref('https://github.com/x/y', page).kind, 'external');
  assert.equal(classifyHref('http://localhost:4000/', page).kind, 'external', 'another port is another origin');
  assert.equal(classifyHref('//cdn.example.com/lib.js', page).kind, 'external');
  assert.equal(classifyHref('mailto:hi@example.com', page).kind, 'mailto');
  assert.equal(classifyHref('MAILTO:hi@example.com', page).kind, 'mailto');
  assert.equal(classifyHref('tel:+15550100', page).kind, 'tel');
  assert.equal(classifyHref('javascript:void(0)', page).kind, 'javascript');
  assert.equal(classifyHref('blob:http://localhost:3000/abc', page).kind, 'other-scheme');
  assert.equal(classifyHref('/report.pdf', page).kind, 'asset');
  assert.equal(classifyHref('/logo.PNG?v=2', page).kind, 'asset');
  assert.equal(classifyHref('', page).kind, 'invalid');
  assert.equal(classifyHref(null, page).kind, 'invalid');
  assert.equal(classifyHref('http://[bad', page).kind, 'invalid');
});

test('isRiskyPath flags URLs that log out or delete on GET', () => {
  assert.equal(isRiskyPath('http://localhost:3000/logout'), true);
  assert.equal(isRiskyPath('http://localhost:3000/auth/sign-out'), true);
  assert.equal(isRiskyPath('http://localhost:3000/posts/3/delete'), true);
  assert.equal(isRiskyPath('http://localhost:3000/#/logout'), true);
  assert.equal(isRiskyPath('http://localhost:3000/posts/3'), false);
  assert.equal(isRiskyPath('http://localhost:3000/blog/how-to-delete-files'), false);
});

test('toTargetUrl accepts the shorthand people type', () => {
  assert.equal(toTargetUrl('http://localhost:3000'), 'http://localhost:3000/');
  assert.equal(toTargetUrl('localhost:5173/app'), 'http://localhost:5173/app');
  assert.equal(toTargetUrl('3000'), 'http://localhost:3000/');
  assert.equal(toTargetUrl(':8080/x'), 'http://localhost:8080/x');
  assert.equal(toTargetUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.throws(() => toTargetUrl(''), /empty/);
  assert.throws(() => toTargetUrl('ftp://example.com'), /http/);
});

test('pathKey and isSameOrigin ignore what should be ignored', () => {
  assert.equal(pathKey('http://localhost:3000/a?b=1'), '/a?b=1');
  assert.equal(pathKey('http://localhost:9999/a?b=1'), '/a?b=1', 'independent of the port');
  assert.equal(isSameOrigin('http://localhost:3000/a', 'http://localhost:3000/b'), true);
  assert.equal(isSameOrigin('http://localhost:3000/a', 'https://localhost:3000/a'), false);
  assert.equal(isSameOrigin('nonsense', 'http://localhost:3000'), false);
});

test('pageSlug is deterministic, filesystem-safe and collision-free', () => {
  assert.equal(pageSlug('http://localhost:3000/'), 'index');
  assert.equal(pageSlug('http://localhost:3000/about'), 'about');
  assert.equal(pageSlug('http://localhost:3000/about/team'), 'about-team');
  assert.equal(pageSlug('http://localhost:1/about'), pageSlug('http://localhost:2/about'));
  const slugs = [
    'http://localhost:3000/a/b',
    'http://localhost:3000/a-b',
    'http://localhost:3000/a/b?x=1',
    'http://localhost:3000/a/b?x=2',
    'http://localhost:3000/a b',
  ].map(pageSlug);
  assert.equal(new Set(slugs).size, slugs.length, `expected unique slugs, got ${slugs.join(', ')}`);
  for (const slug of slugs) assert.match(slug, /^[A-Za-z0-9._-]+$/);
  assert.ok(pageSlug(`http://localhost:3000/${'x'.repeat(300)}`).length < 80);
});
