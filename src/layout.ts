import type { Rect, RuleId, Severity } from './types.js';

/** Raw measurements taken inside the page by `collectLayout()` (see inpage.ts). */
export interface LayoutSnapshot {
  viewportWidth: number;
  viewportHeight: number;
  /** `document.documentElement.scrollWidth` */
  scrollWidth: number;
  /** `document.documentElement.clientWidth` */
  clientWidth: number;
  scrollHeight: number;
  /** `overflow-x: hidden|clip` on `<html>` or `<body>`: overflowing content is cut off instead of scrollable. */
  rootClipsX: boolean;
  hasViewportMeta: boolean;
  /** Elements whose box crosses the left or right edge of the viewport (viewport coordinates). */
  overflowing: Array<{
    selector: string;
    html: string;
    text: string;
    left: number;
    right: number;
    top: number;
    width: number;
    height: number;
    position: string;
    /** An ancestor other than html/body has a non-visible overflow-x, so the page itself is not widened. */
    clippedByAncestor: boolean;
    hasOffenderAncestor: boolean;
    /** Has text or media/interactive content (as opposed to a purely decorative shape). */
    meaningful: boolean;
  }>;
  /** `position: fixed` bars near the top of the viewport and the content they sit on top of at scroll 0. */
  fixedHeaders: Array<{
    selector: string;
    html: string;
    top: number;
    width: number;
    height: number;
    covers: Array<{ selector: string; text: string; overlapPx: number }>;
  }>;
  /** Rendered clickable elements with a zero-width or zero-height box. */
  zeroSizeClickables: Array<{
    selector: string;
    html: string;
    text: string;
    width: number;
    height: number;
    hasSizedDescendant: boolean;
    collapsedAncestor: boolean;
  }>;
  /** Text containers with overflow hidden whose content is larger than their box. */
  clippedText: Array<{
    selector: string;
    html: string;
    text: string;
    scrollWidth: number;
    clientWidth: number;
    scrollHeight: number;
    clientHeight: number;
    clipsX: boolean;
    clipsY: boolean;
    ellipsis: boolean;
    lineClamp: boolean;
    box: Rect;
  }>;
  images: Array<{
    selector: string;
    html: string;
    src: string;
    complete: boolean;
    naturalWidth: number;
    naturalHeight: number;
    hasAlt: boolean;
    decorative: boolean;
    labelled: boolean;
    rendered: boolean;
  }>;
  truncated: boolean;
}

export interface LayoutIssue {
  rule: Extract<
    RuleId,
    | 'horizontal-overflow'
    | 'element-outside-viewport'
    | 'fixed-header-overlap'
    | 'zero-size-clickable'
    | 'text-clipped'
    | 'broken-image'
    | 'missing-alt'
    | 'missing-viewport-meta'
  >;
  severity: Severity;
  /** Identity of the issue within a page (usually the selector). Feeds the stable finding id. */
  key: string;
  title: string;
  observed: string;
  suggestedFix: string;
  selector?: string;
  html?: string;
  rect?: Rect;
  /** Extra selectors worth looking at (offenders, covered elements…). */
  related?: Array<{ selector: string; note: string }>;
}

export interface LocatedLayoutIssue extends LayoutIssue {
  pageUrl: string;
  viewport: string;
  screenshot: string | null;
}

export interface LayoutRuleOptions {
  /** Sub-pixel rounding tolerance in CSS pixels. */
  tolerancePx: number;
  /** Viewports narrower than this are treated as mobile. */
  mobileMaxWidth: number;
  /** Maximum number of `element-outside-viewport` issues per page and viewport. */
  maxElementIssues: number;
  /** Minimum vertical overlap before a fixed header is reported as covering content. */
  minHeaderOverlapPx: number;
  /** Minimum hidden overflow before text is reported as clipped. */
  minClipPx: number;
}

export const DEFAULT_LAYOUT_OPTIONS: LayoutRuleOptions = {
  tolerancePx: 1,
  mobileMaxWidth: 600,
  maxElementIssues: 5,
  minHeaderOverlapPx: 4,
  minClipPx: 3,
};

type Overflowing = LayoutSnapshot['overflowing'][number];

const label = (text: string): string => (text ? ` ("${text}")` : '');

/** `scrollWidth > clientWidth` on the root element, i.e. the page scrolls sideways. */
export function hasHorizontalOverflow(snapshot: LayoutSnapshot, tolerancePx = 1): boolean {
  return !snapshot.rootClipsX && snapshot.scrollWidth > snapshot.clientWidth + tolerancePx;
}

/**
 * Elements that stick out of the viewport horizontally and are not contained by a scroll container.
 * Elements parked completely off-screen (off-canvas menus, skip links) are treated as intentional.
 */
export function elementsOutsideViewport(snapshot: LayoutSnapshot, tolerancePx = 1): Overflowing[] {
  const width = snapshot.clientWidth;
  return snapshot.overflowing
    .filter((el) => {
      if (el.hasOffenderAncestor || el.clippedByAncestor) return false;
      if (el.width < 1 || el.height < 1) return false;
      const overRight = el.right > width + tolerancePx;
      const overLeft = el.left < -tolerancePx;
      if (!overRight && !overLeft) return false;
      // Entirely to the left of the viewport: never reachable by scrolling, almost always intentional.
      if (el.right <= 0) return false;
      const cutOff = snapshot.rootClipsX || el.position === 'fixed';
      if (cutOff) {
        // Nothing scrolls, so this only matters when real content is being cut off.
        if (!el.meaningful) return false;
        if (el.left >= width) return false; // parked off-canvas panel
      } else if (!overRight) {
        // Sticking out on the left never creates a scrollbar; only report real content.
        if (!el.meaningful) return false;
      }
      return true;
    })
    .sort((a, b) => overshoot(b, width) - overshoot(a, width));
}

function overshoot(el: Overflowing, viewportWidth: number): number {
  return Math.max(el.right - viewportWidth, -el.left, 0);
}

/**
 * Applies the layout rules to a snapshot. Pure: no browser needed, which keeps the
 * thresholds unit-testable.
 */
export function evaluateLayout(
  snapshot: LayoutSnapshot,
  options: Partial<LayoutRuleOptions> = {},
): LayoutIssue[] {
  const opts = { ...DEFAULT_LAYOUT_OPTIONS, ...options };
  const issues: LayoutIssue[] = [];
  const width = snapshot.clientWidth;
  const outside = elementsOutsideViewport(snapshot, opts.tolerancePx);
  const pageScrolls = hasHorizontalOverflow(snapshot, opts.tolerancePx);

  if (pageScrolls) {
    const overflowPx = snapshot.scrollWidth - snapshot.clientWidth;
    const culprits = outside.filter((el) => el.right > width + opts.tolerancePx).slice(0, 3);
    issues.push({
      rule: 'horizontal-overflow',
      severity: 'major',
      key: 'document',
      title: `Page scrolls horizontally (${overflowPx}px wider than the viewport)`,
      observed:
        `document.documentElement.scrollWidth is ${snapshot.scrollWidth}px but clientWidth is ` +
        `${snapshot.clientWidth}px, so the page overflows by ${overflowPx}px and shows a horizontal scrollbar.` +
        (culprits.length
          ? ` Widest offender: \`${culprits[0].selector}\` (${culprits[0].width}px wide, right edge at ${culprits[0].right}px).`
          : ''),
      suggestedFix: culprits.length
        ? `Constrain \`${culprits[0].selector}\` to its container: replace fixed widths/min-widths with ` +
          '`max-width: 100%` or fluid units, allow wrapping (`flex-wrap: wrap`, `min-width: 0` on flex/grid children, ' +
          '`overflow-wrap: anywhere` for long strings), or give intentionally wide content (tables, code) its own ' +
          '`overflow-x: auto` wrapper. Do not hide the problem with `overflow-x: hidden` on body.'
        : 'Find the element wider than the viewport (check fixed widths, negative margins, `100vw` plus padding, ' +
          'unwrapped long strings) and constrain it with `max-width: 100%` or wrap it in an `overflow-x: auto` container.',
      selector: culprits[0]?.selector,
      html: culprits[0]?.html,
      related: culprits.map((el) => ({
        selector: el.selector,
        note: `${el.width}px wide, extends ${el.right - width}px past the right edge`,
      })),
    });
  }

  for (const el of outside.slice(0, opts.maxElementIssues)) {
    const overRight = Math.max(el.right - width, 0);
    const overLeft = Math.max(-el.left, 0);
    const cutOff = snapshot.rootClipsX || el.position === 'fixed';
    const where = [
      overRight > 0 ? `${overRight}px past the right edge` : '',
      overLeft > 0 ? `${overLeft}px past the left edge` : '',
    ]
      .filter(Boolean)
      .join(' and ');
    issues.push({
      rule: 'element-outside-viewport',
      // When the root clips, the content is silently unreachable; otherwise the page-level
      // overflow finding already carries the "major" and this pinpoints the element.
      severity: cutOff ? 'major' : 'minor',
      key: el.selector,
      title: `Element extends outside the viewport: ${el.selector}`,
      observed:
        `\`${el.selector}\`${label(el.text)} is ${el.width}px wide in a ${width}px viewport and extends ${where}.` +
        (cutOff
          ? ' The overflow is clipped (overflow-x: hidden on html/body or position: fixed), so that part cannot be reached by scrolling.'
          : ''),
      suggestedFix:
        `Make \`${el.selector}\` fit the viewport: use \`max-width: 100%\` / \`width: 100%\` instead of a fixed ` +
        'width, add `box-sizing: border-box` if padding pushes it out, let its children wrap or shrink ' +
        '(`min-width: 0`), or add a responsive breakpoint for this viewport width.',
      selector: el.selector,
      html: el.html,
      rect: { x: el.left, y: el.top, width: el.width, height: el.height },
    });
  }

  for (const header of snapshot.fixedHeaders) {
    if (header.top > opts.tolerancePx) continue;
    if (header.width < snapshot.viewportWidth * 0.5) continue;
    if (header.height < 1 || header.height >= snapshot.viewportHeight * 0.5) continue;
    const covered = header.covers.filter((c) => c.overlapPx >= opts.minHeaderOverlapPx);
    if (covered.length === 0) continue;
    issues.push({
      rule: 'fixed-header-overlap',
      severity: 'major',
      key: header.selector,
      title: `Fixed header covers page content: ${header.selector}`,
      observed:
        `\`${header.selector}\` is position: fixed (${header.height}px tall) and, with the page scrolled to the top, ` +
        `sits on top of ${covered.length} content element${covered.length === 1 ? '' : 's'}, e.g. ` +
        `\`${covered[0].selector}\`${label(covered[0].text)} (${covered[0].overlapPx}px hidden).`,
      suggestedFix:
        `Reserve space for the fixed header: add \`padding-top: ${header.height}px\` (or a matching spacer / ` +
        '`scroll-padding-top`) to the element that wraps the page content, or switch the header to ' +
        '`position: sticky; top: 0` so it stays in the document flow.',
      selector: header.selector,
      html: header.html,
      rect: { x: 0, y: header.top, width: header.width, height: header.height },
      related: covered
        .slice(0, 3)
        .map((c) => ({ selector: c.selector, note: `${c.overlapPx}px covered${label(c.text)}` })),
    });
  }

  for (const el of snapshot.zeroSizeClickables) {
    if (el.width >= 1 && el.height >= 1) continue;
    if (el.hasSizedDescendant || el.collapsedAncestor) continue;
    issues.push({
      rule: 'zero-size-clickable',
      severity: 'major',
      key: el.selector,
      title: `Clickable element has no size: ${el.selector}`,
      observed:
        `\`${el.selector}\`${label(el.text)} is rendered with a ${el.width}x${el.height}px box, ` +
        'so users cannot see or click it.',
      suggestedFix: el.text
        ? `Give \`${el.selector}\` a real box: remove the zero width/height (or the collapsing parent styles), ` +
          'or set `display: inline-block` with padding. If it is meant to be hidden, use `display: none` or the `hidden` attribute.'
        : `\`${el.selector}\` has no content. Add visible text or an icon with an accessible name, ` +
          'or remove the element if it is unused.',
      selector: el.selector,
      html: el.html,
    });
  }

  for (const el of snapshot.clippedText) {
    if (el.clientWidth <= 1 || el.clientHeight <= 1) continue; // visually-hidden helpers
    const hiddenX = el.clipsX && !el.ellipsis ? el.scrollWidth - el.clientWidth : 0;
    const hiddenY = el.clipsY && !el.lineClamp ? el.scrollHeight - el.clientHeight : 0;
    if (hiddenX < opts.minClipPx && hiddenY < opts.minClipPx) continue;
    const parts = [
      hiddenX >= opts.minClipPx ? `${hiddenX}px horizontally` : '',
      hiddenY >= opts.minClipPx ? `${hiddenY}px vertically` : '',
    ].filter(Boolean);
    issues.push({
      rule: 'text-clipped',
      severity: 'minor',
      key: el.selector,
      title: `Text is cut off by overflow: hidden: ${el.selector}`,
      observed:
        `\`${el.selector}\`${label(el.text)} has overflow: hidden and its content is larger than its ` +
        `${el.clientWidth}x${el.clientHeight}px box: ${parts.join(' and ')} of content is invisible.`,
      suggestedFix:
        `Let \`${el.selector}\` grow with its content (remove the fixed height/width or use min-height), allow the ` +
        'text to wrap, or make the truncation intentional with `text-overflow: ellipsis` / `line-clamp` plus a ' +
        'title or tooltip that exposes the full text.',
      selector: el.selector,
      html: el.html,
      rect: el.box,
    });
  }

  for (const image of snapshot.images) {
    if (image.complete && image.naturalWidth === 0) {
      issues.push({
        rule: 'broken-image',
        severity: 'major',
        key: image.selector,
        title: `Image failed to load: ${image.src || image.selector}`,
        observed: image.src
          ? `\`${image.selector}\` (src="${image.src}") finished loading with a natural size of 0x0, so it renders as a broken image.`
          : `\`${image.selector}\` has no usable src, so nothing is rendered.`,
        suggestedFix: image.src
          ? `Check that "${image.src}" exists and is served with an image content type: fix the path ` +
            '(public/static directory, base path, import), or add the missing file.'
          : `Set a valid src on \`${image.selector}\` or remove the element.`,
        selector: image.selector,
        html: image.html,
      });
    }
    if (!image.hasAlt && !image.decorative && !image.labelled) {
      issues.push({
        rule: 'missing-alt',
        severity: 'minor',
        key: image.selector,
        title: `Image is missing alt text: ${image.selector}`,
        observed: `\`${image.selector}\`${image.src ? ` (src="${image.src}")` : ''} has no alt attribute.`,
        suggestedFix:
          `Add an alt attribute to \`${image.selector}\`: a short description of the image, ` +
          'or `alt=""` if it is purely decorative.',
        selector: image.selector,
        html: image.html,
      });
    }
  }

  if (!snapshot.hasViewportMeta && snapshot.viewportWidth < opts.mobileMaxWidth) {
    issues.push({
      rule: 'missing-viewport-meta',
      severity: 'major',
      key: 'document',
      title: 'Missing responsive viewport meta tag',
      observed:
        'The document has no `<meta name="viewport" content="width=device-width, …">`. ' +
        'Phones will render it at ~980px and zoom out, making everything tiny.',
      suggestedFix:
        'Add `<meta name="viewport" content="width=device-width, initial-scale=1">` to the document `<head>`.',
      selector: 'head',
    });
  }

  return issues;
}
