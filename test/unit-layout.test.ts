import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  elementsOutsideViewport,
  evaluateLayout,
  hasHorizontalOverflow,
  type LayoutSnapshot,
} from '../src/layout.js';

type Overflowing = LayoutSnapshot['overflowing'][number];

const snapshot = (overrides: Partial<LayoutSnapshot> = {}): LayoutSnapshot => ({
  viewportWidth: 390,
  viewportHeight: 844,
  scrollWidth: 390,
  clientWidth: 390,
  scrollHeight: 2000,
  rootClipsX: false,
  hasViewportMeta: true,
  overflowing: [],
  fixedHeaders: [],
  zeroSizeClickables: [],
  clippedText: [],
  images: [],
  truncated: false,
  ...overrides,
});

const wide = (overrides: Partial<Overflowing> = {}): Overflowing => ({
  selector: '#wide',
  html: '<div id="wide">',
  text: 'wide content',
  left: 16,
  right: 816,
  top: 100,
  width: 800,
  height: 40,
  position: 'static',
  clippedByAncestor: false,
  hasOffenderAncestor: false,
  meaningful: true,
  ...overrides,
});

const rules = (issues: ReturnType<typeof evaluateLayout>): string[] => issues.map((issue) => issue.rule);

test('a page that fits produces no layout issues', () => {
  assert.deepEqual(evaluateLayout(snapshot()), []);
});

test('horizontal overflow: scrollWidth > clientWidth', () => {
  assert.equal(hasHorizontalOverflow(snapshot({ scrollWidth: 832 })), true);
  assert.equal(hasHorizontalOverflow(snapshot({ scrollWidth: 390 })), false);
  assert.equal(hasHorizontalOverflow(snapshot({ scrollWidth: 391 })), false, 'sub-pixel rounding is tolerated');
  assert.equal(hasHorizontalOverflow(snapshot({ scrollWidth: 392 })), true);
  assert.equal(
    hasHorizontalOverflow(snapshot({ scrollWidth: 832, rootClipsX: true })),
    false,
    'overflow-x: hidden on the root means nothing scrolls',
  );
});

test('horizontal overflow is reported once, as major, and names the offender', () => {
  const issues = evaluateLayout(snapshot({ scrollWidth: 832, overflowing: [wide()] }));
  assert.deepEqual(rules(issues), ['horizontal-overflow', 'element-outside-viewport']);
  const [overflow, element] = issues;
  assert.equal(overflow.severity, 'major');
  assert.equal(overflow.selector, '#wide');
  assert.match(overflow.title, /442px wider/);
  assert.match(overflow.observed, /scrollWidth is 832px but clientWidth is 390px/);
  assert.match(overflow.suggestedFix, /#wide/);
  assert.equal(element.severity, 'minor', 'the page-level finding carries the severity');
  assert.match(element.observed, /426px past the right edge/);
});

test('horizontal overflow without an identifiable element still reports', () => {
  const issues = evaluateLayout(snapshot({ scrollWidth: 500 }));
  assert.deepEqual(rules(issues), ['horizontal-overflow']);
  assert.equal(issues[0].selector, undefined);
});

test('elements outside the viewport: what counts and what does not', () => {
  const outside = (el: Overflowing, snap: Partial<LayoutSnapshot> = {}) =>
    elementsOutsideViewport(snapshot({ overflowing: [el], ...snap })).length === 1;

  assert.equal(outside(wide()), true, 'extends past the right edge');
  assert.equal(outside(wide({ right: 391, width: 375 })), false, 'within rounding tolerance');
  assert.equal(outside(wide({ clippedByAncestor: true })), false, 'scrolls inside its own container');
  assert.equal(outside(wide({ hasOffenderAncestor: true })), false, 'only the outermost offender is reported');
  assert.equal(outside(wide({ left: -500, right: -100, width: 400 })), false, 'parked fully off-screen left');
  assert.equal(outside(wide({ left: -40, right: 200, width: 240 })), true, 'content cut off on the left');
  assert.equal(
    outside(wide({ left: -40, right: 200, width: 240, meaningful: false })),
    false,
    'decorative shapes poking out on the left do not matter',
  );
  assert.equal(outside(wide({ width: 0 })), false);
});

test('with overflow-x hidden on the root, only real content that is cut off is reported', () => {
  const clip = (el: Overflowing) => evaluateLayout(snapshot({ scrollWidth: 832, rootClipsX: true, overflowing: [el] }));

  const content = clip(wide());
  assert.deepEqual(rules(content), ['element-outside-viewport']);
  assert.equal(content[0].severity, 'major', 'clipped content is unreachable');
  assert.match(content[0].observed, /cannot be reached by scrolling/);

  assert.deepEqual(clip(wide({ meaningful: false })), [], 'decorative blobs are fine');
  assert.deepEqual(clip(wide({ left: 390, right: 690, width: 300 })), [], 'off-canvas drawer is fine');
});

test('fixed elements sticking out are cut off, not scrollable', () => {
  const issues = evaluateLayout(snapshot({ overflowing: [wide({ position: 'fixed', left: 200, right: 500, width: 300 })] }));
  assert.deepEqual(rules(issues), ['element-outside-viewport']);
  assert.equal(issues[0].severity, 'major');
});

test('element-outside-viewport issues are capped and sorted by how far they stick out', () => {
  const many = Array.from({ length: 9 }, (_, i) =>
    wide({ selector: `#w${i}`, right: 400 + i * 10, width: 384 + i * 10 }),
  );
  const issues = evaluateLayout(snapshot({ scrollWidth: 480, overflowing: many })).filter(
    (issue) => issue.rule === 'element-outside-viewport',
  );
  assert.equal(issues.length, 5);
  assert.equal(issues[0].selector, '#w8');
});

test('fixed header overlap', () => {
  const header = (overrides: Partial<LayoutSnapshot['fixedHeaders'][number]> = {}) => ({
    selector: 'header',
    html: '<header>',
    top: 0,
    width: 390,
    height: 64,
    covers: [{ selector: 'h1', text: 'Welcome', overlapPx: 40 }],
    ...overrides,
  });
  const check = (h: ReturnType<typeof header>) => evaluateLayout(snapshot({ fixedHeaders: [h] }));

  const issues = check(header());
  assert.deepEqual(rules(issues), ['fixed-header-overlap']);
  assert.equal(issues[0].severity, 'major');
  assert.match(issues[0].observed, /`h1` \("Welcome"\) \(40px hidden\)/);
  assert.match(issues[0].suggestedFix, /padding-top: 64px/);

  assert.deepEqual(check(header({ covers: [] })), [], 'covers nothing');
  assert.deepEqual(check(header({ covers: [{ selector: 'h1', text: '', overlapPx: 2 }] })), [], 'grazing overlap');
  assert.deepEqual(check(header({ top: 300 })), [], 'not at the top');
  assert.deepEqual(check(header({ width: 120 })), [], 'a small floating widget, not a header');
  assert.deepEqual(check(header({ height: 700 })), [], 'a full-screen overlay, not a header');
});

test('zero-size clickable elements', () => {
  const clickable = (overrides: Partial<LayoutSnapshot['zeroSizeClickables'][number]> = {}) => ({
    selector: '#ghost',
    html: '<button id="ghost">',
    text: 'Ghost',
    width: 0,
    height: 0,
    hasSizedDescendant: false,
    collapsedAncestor: false,
    ...overrides,
  });
  const check = (c: ReturnType<typeof clickable>) => rules(evaluateLayout(snapshot({ zeroSizeClickables: [c] })));

  assert.deepEqual(check(clickable()), ['zero-size-clickable']);
  assert.deepEqual(check(clickable({ width: 120, height: 0 })), ['zero-size-clickable']);
  assert.deepEqual(check(clickable({ width: 120, height: 32 })), []);
  assert.deepEqual(check(clickable({ hasSizedDescendant: true })), [], 'its child is the click target');
  assert.deepEqual(check(clickable({ collapsedAncestor: true })), [], 'inside a collapsed accordion');
});

test('text clipped by overflow: hidden', () => {
  const clipped = (overrides: Partial<LayoutSnapshot['clippedText'][number]> = {}) => ({
    selector: '.title',
    html: '<div class="title">',
    text: 'A very long title',
    scrollWidth: 300,
    clientWidth: 120,
    scrollHeight: 20,
    clientHeight: 20,
    clipsX: true,
    clipsY: true,
    ellipsis: false,
    lineClamp: false,
    box: { x: 0, y: 0, width: 120, height: 20 },
    ...overrides,
  });
  const check = (c: ReturnType<typeof clipped>) => evaluateLayout(snapshot({ clippedText: [c] }));

  const issues = check(clipped());
  assert.deepEqual(rules(issues), ['text-clipped']);
  assert.equal(issues[0].severity, 'minor');
  assert.match(issues[0].observed, /180px horizontally/);

  assert.deepEqual(check(clipped({ ellipsis: true })), [], 'intentional truncation');
  assert.deepEqual(check(clipped({ scrollWidth: 121 })), [], 'rounding noise');
  assert.deepEqual(check(clipped({ clipsX: false })), [], 'that axis is not clipped');
  assert.deepEqual(check(clipped({ clientWidth: 1, clientHeight: 1 })), [], 'visually-hidden helper');
  assert.deepEqual(
    rules(check(clipped({ scrollWidth: 120, scrollHeight: 90 }))),
    ['text-clipped'],
    'vertical clipping counts too',
  );
  assert.deepEqual(check(clipped({ scrollWidth: 120, scrollHeight: 90, lineClamp: true })), [], 'line-clamp is intentional');
});

test('broken images and missing alt text', () => {
  const image = (overrides: Partial<LayoutSnapshot['images'][number]> = {}) => ({
    selector: 'img.hero',
    html: '<img class="hero">',
    src: '/hero.png',
    complete: true,
    naturalWidth: 800,
    naturalHeight: 400,
    hasAlt: true,
    decorative: false,
    labelled: false,
    rendered: true,
    ...overrides,
  });
  const check = (i: ReturnType<typeof image>) => evaluateLayout(snapshot({ images: [i] }));

  assert.deepEqual(check(image()), []);

  const broken = check(image({ naturalWidth: 0, naturalHeight: 0 }));
  assert.deepEqual(rules(broken), ['broken-image']);
  assert.equal(broken[0].severity, 'major');
  assert.match(broken[0].suggestedFix, /\/hero\.png/);
  assert.deepEqual(check(image({ naturalWidth: 0, complete: false })), [], 'still loading (lazy) is not broken');

  const noAlt = check(image({ hasAlt: false }));
  assert.deepEqual(rules(noAlt), ['missing-alt']);
  assert.equal(noAlt[0].severity, 'minor');
  assert.deepEqual(check(image({ hasAlt: false, decorative: true })), []);
  assert.deepEqual(check(image({ hasAlt: false, labelled: true })), []);

  assert.deepEqual(rules(check(image({ naturalWidth: 0, hasAlt: false }))), ['broken-image', 'missing-alt']);
});

test('missing viewport meta is only reported on narrow viewports', () => {
  assert.deepEqual(rules(evaluateLayout(snapshot({ hasViewportMeta: false }))), ['missing-viewport-meta']);
  assert.deepEqual(
    evaluateLayout(snapshot({ hasViewportMeta: false, viewportWidth: 1440, clientWidth: 1440, scrollWidth: 1440 })),
    [],
  );
});

test('rule thresholds can be overridden', () => {
  const snap = snapshot({ scrollWidth: 395 });
  assert.equal(evaluateLayout(snap).length, 1);
  assert.equal(evaluateLayout(snap, { tolerancePx: 10 }).length, 0);
});

test('every issue carries a key, an observation and a concrete fix', () => {
  const issues = evaluateLayout(
    snapshot({
      scrollWidth: 832,
      hasViewportMeta: false,
      overflowing: [wide()],
      images: [
        {
          selector: 'img',
          html: '<img>',
          src: '',
          complete: true,
          naturalWidth: 0,
          naturalHeight: 0,
          hasAlt: false,
          decorative: false,
          labelled: false,
          rendered: true,
        },
      ],
    }),
  );
  assert.ok(issues.length >= 4);
  for (const issue of issues) {
    assert.ok(issue.key, issue.rule);
    assert.ok(issue.title.length > 5, issue.rule);
    assert.ok(issue.observed.length > 20, issue.rule);
    assert.ok(issue.suggestedFix.length > 20, issue.rule);
  }
});
