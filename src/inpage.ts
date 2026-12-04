import type { ElementDescriptor } from './risk.js';
import type { LayoutSnapshot } from './layout.js';

export interface PageSnapshot {
  url: string;
  title: string;
  nodeCount: number;
  textHash: number;
  textLength: number;
  formHash: number;
  dialogs: number;
  scrollX: number;
  scrollY: number;
}

export interface MutationCounts {
  total: number;
  added: number;
  removed: number;
  attributes: number;
  text: number;
}

export interface InPageApi {
  collectLinks(): { baseUrl: string; hrefs: string[] };
  collectLayout(limit: number): LayoutSnapshot;
  enumerateInteractive(limit: number): ElementDescriptor[];
  describe(selector: string): ElementDescriptor | null;
  snapshot(): PageSnapshot;
  watch(): void;
  unwatch(): MutationCounts | null;
}

/**
 * Installs `window.__vibeqa` in the page.
 *
 * This function is serialized by Playwright and executed inside the browser, so it must be
 * completely self-contained: no imports, no references to anything outside its own body.
 */
export function installInPageHelpers(): void {
  const host = window as unknown as { __vibeqa?: InPageApi };
  if (host.__vibeqa) return;

  const clean = (value: string | null | undefined, max = 80): string => {
    const text = (value ?? '').replace(/\s+/g, ' ').trim();
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  };

  const hash = (text: string): number => {
    let h = 5381;
    for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
    return h;
  };

  const isUniqueId = (id: string): boolean => {
    try {
      return document.querySelectorAll(`#${CSS.escape(id)}`).length === 1;
    } catch {
      return false;
    }
  };

  /** Shortest reasonably stable CSS selector: nearest unique id / test id, then a structural path. */
  const cssPath = (element: Element | null): string => {
    if (!element) return '';
    if (element === document.documentElement) return 'html';
    const parts: string[] = [];
    let current: Element | null = element;
    while (current && current !== document.documentElement) {
      if (current === document.body) {
        parts.unshift('body');
        break;
      }
      const id = current.getAttribute('id');
      if (id && /^[A-Za-z][\w-]*$/.test(id) && isUniqueId(id)) {
        parts.unshift(`#${id}`);
        break;
      }
      const testId = current.getAttribute('data-testid');
      if (testId && /^[\w-]+$/.test(testId) && document.querySelectorAll(`[data-testid="${testId}"]`).length === 1) {
        parts.unshift(`[data-testid="${testId}"]`);
        break;
      }
      const tag = current.localName;
      const parent: Element | null = current.parentElement;
      if (!parent) {
        parts.unshift(tag);
        break;
      }
      const sameTag = Array.from(parent.children).filter((child) => child.localName === tag);
      parts.unshift(sameTag.length > 1 ? `${tag}:nth-of-type(${sameTag.indexOf(current) + 1})` : tag);
      current = parent;
    }
    return parts.join(' > ');
  };

  const openTag = (element: Element): string => {
    const html = (element.cloneNode(false) as Element).outerHTML;
    const end = html.indexOf('>');
    return clean(end >= 0 ? html.slice(0, end + 1) : html, 200);
  };

  const isRendered = (element: Element): boolean => {
    if (element.getClientRects().length === 0) return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse';
  };

  const isVisible = (element: Element): boolean => {
    if (!isRendered(element)) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    const checker = element as Element & { checkVisibility?: (options?: object) => boolean };
    if (typeof checker.checkVisibility === 'function') {
      return checker.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    return true;
  };

  const textOf = (element: Element, max = 80): string =>
    clean((element as HTMLElement).innerText ?? element.textContent, max);

  const box = (rect: DOMRect) => ({
    x: Math.round(rect.left + window.scrollX),
    y: Math.round(rect.top + window.scrollY),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  });

  // -------------------------------------------------------------------------
  // Links
  // -------------------------------------------------------------------------

  const collectLinks = () => ({
    baseUrl: document.baseURI,
    hrefs: Array.from(document.querySelectorAll('a[href], area[href]'))
      .map((anchor) => anchor.getAttribute('href') ?? '')
      .filter((href) => href !== ''),
  });

  // -------------------------------------------------------------------------
  // Layout
  // -------------------------------------------------------------------------

  const CLIPPING = (value: string): boolean => value === 'hidden' || value === 'clip';
  const TEXT_LEVEL = new Set([
    'p', 'span', 'a', 'strong', 'em', 'b', 'i', 'u', 'small', 'code', 'label', 'br',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'mark', 'time', 'abbr',
  ]);
  const MEANINGFUL = 'img, video, canvas, iframe, input, button, select, textarea, a[href], table, pre';
  const CONTENT = 'h1, h2, h3, h4, h5, h6, p, a, button, input, select, textarea, img, label, li';
  const CLICKABLE =
    'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [onclick]';

  const hasDirectText = (element: Element): boolean => {
    for (const node of Array.from(element.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim() !== '') return true;
    }
    return false;
  };

  const isTextContainer = (element: Element): boolean => {
    if (hasDirectText(element)) return true;
    const children = Array.from(element.children);
    if (children.length === 0 || children.length > 6) return false;
    if (!children.every((child) => TEXT_LEVEL.has(child.localName))) return false;
    return (element.textContent ?? '').trim() !== '';
  };

  const collectLayout = (limit: number): LayoutSnapshot => {
    window.scrollTo(0, 0);
    const root = document.documentElement;
    const body = document.body;
    const viewportWidth = root.clientWidth;
    const viewportHeight = window.innerHeight;
    const rootStyle = getComputedStyle(root);
    const bodyStyle = body ? getComputedStyle(body) : null;
    const rootClipsX = CLIPPING(rootStyle.overflowX) || (bodyStyle !== null && CLIPPING(bodyStyle.overflowX));

    const snapshot: LayoutSnapshot = {
      viewportWidth,
      viewportHeight,
      scrollWidth: root.scrollWidth,
      clientWidth: root.clientWidth,
      scrollHeight: root.scrollHeight,
      rootClipsX,
      hasViewportMeta: /width\s*=/.test(
        document.querySelector('meta[name="viewport" i]')?.getAttribute('content') ?? '',
      ),
      overflowing: [],
      fixedHeaders: [],
      zeroSizeClickables: [],
      clippedText: [],
      images: [],
      truncated: false,
    };
    if (!body) return snapshot;

    const all: Element[] = [body, ...Array.from(body.querySelectorAll('*'))];
    const MAX_SCAN = 6000;
    if (all.length > MAX_SCAN) {
      all.length = MAX_SCAN;
      snapshot.truncated = true;
    }

    const offenders = new WeakSet<Element>();
    const contentElements = Array.from(document.querySelectorAll(CONTENT));

    for (const element of all) {
      const tag = element.localName;
      if (tag === 'script' || tag === 'style' || tag === 'template' || tag === 'noscript') continue;
      const rect = element.getBoundingClientRect();
      const parent = element.parentElement;
      const underOffender = parent !== null && offenders.has(parent);
      if (underOffender) offenders.add(element);
      if (rect.width < 1 || rect.height < 1) continue;
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden') continue;

      // --- elements crossing the left/right edge of the viewport ---
      if (rect.right > viewportWidth + 0.5 || rect.left < -0.5) {
        offenders.add(element);
        if (!underOffender && snapshot.overflowing.length < limit && isVisible(element)) {
          let clippedByAncestor = false;
          if (style.position !== 'fixed') {
            for (let a = element.parentElement; a && a !== body && a !== root; a = a.parentElement) {
              if (getComputedStyle(a).overflowX !== 'visible') {
                clippedByAncestor = true;
                break;
              }
            }
          }
          const decorative =
            element.getAttribute('aria-hidden') === 'true' || style.pointerEvents === 'none';
          const meaningful =
            !decorative &&
            (textOf(element, 20) !== '' || element.matches(MEANINGFUL) || element.querySelector(MEANINGFUL) !== null);
          snapshot.overflowing.push({
            selector: cssPath(element),
            html: openTag(element),
            text: textOf(element, 60),
            left: Math.round(rect.left),
            right: Math.round(rect.right),
            top: Math.round(rect.top + window.scrollY),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            position: style.position,
            clippedByAncestor,
            hasOffenderAncestor: false,
            meaningful,
          });
        }
      }

      // --- fixed bars pinned to the top of the viewport ---
      if (
        style.position === 'fixed' &&
        rect.top < 50 &&
        rect.width > viewportWidth * 0.3 &&
        rect.height < viewportHeight * 0.7 &&
        snapshot.fixedHeaders.length < 5 &&
        isVisible(element)
      ) {
        const covers: LayoutSnapshot['fixedHeaders'][number]['covers'] = [];
        for (const content of contentElements) {
          if (covers.length >= 5) break;
          if (element.contains(content) || content.contains(element)) continue;
          const other = content.getBoundingClientRect();
          if (other.width < 1 || other.height < 1) continue;
          if (other.top >= rect.bottom || other.bottom <= rect.top) continue;
          if (other.left >= rect.right || other.right <= rect.left) continue;
          if (!isVisible(content)) continue;
          let pinned = false;
          for (let a: Element | null = content; a && a !== body; a = a.parentElement) {
            const position = getComputedStyle(a).position;
            if (position === 'fixed' || position === 'sticky') {
              pinned = true;
              break;
            }
          }
          if (pinned) continue;
          covers.push({
            selector: cssPath(content),
            text: textOf(content, 60),
            overlapPx: Math.round(Math.min(other.bottom, rect.bottom) - Math.max(other.top, rect.top)),
          });
        }
        snapshot.fixedHeaders.push({
          selector: cssPath(element),
          html: openTag(element),
          top: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          covers,
        });
      }

      // --- text cut off by overflow: hidden ---
      const clipsX = CLIPPING(style.overflowX);
      const clipsY = CLIPPING(style.overflowY);
      if (
        (clipsX || clipsY) &&
        snapshot.clippedText.length < limit &&
        (element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight) &&
        isTextContainer(element) &&
        isVisible(element)
      ) {
        const lineClamp = style.getPropertyValue('-webkit-line-clamp');
        snapshot.clippedText.push({
          selector: cssPath(element),
          html: openTag(element),
          text: textOf(element, 60),
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
          scrollHeight: element.scrollHeight,
          clientHeight: element.clientHeight,
          clipsX,
          clipsY,
          ellipsis: style.textOverflow === 'ellipsis',
          lineClamp: lineClamp !== '' && lineClamp !== 'none',
          box: box(rect),
        });
      }
    }

    // --- clickable elements that take up no space ---
    for (const element of Array.from(document.querySelectorAll(CLICKABLE))) {
      if (snapshot.zeroSizeClickables.length >= limit) break;
      if (!isRendered(element)) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width >= 1 && rect.height >= 1) continue;
      let hasSizedDescendant = false;
      for (const child of Array.from(element.querySelectorAll('*')).slice(0, 50)) {
        const childRect = child.getBoundingClientRect();
        if (childRect.width >= 1 && childRect.height >= 1) {
          hasSizedDescendant = true;
          break;
        }
      }
      let collapsedAncestor = false;
      for (let a = element.parentElement; a && a !== body; a = a.parentElement) {
        const ancestorRect = a.getBoundingClientRect();
        if (ancestorRect.width < 1 || ancestorRect.height < 1) {
          const ancestorStyle = getComputedStyle(a);
          if (ancestorStyle.overflowX !== 'visible' || ancestorStyle.overflowY !== 'visible') {
            collapsedAncestor = true;
            break;
          }
        }
      }
      snapshot.zeroSizeClickables.push({
        selector: cssPath(element),
        html: openTag(element),
        text: clean(element.textContent, 60),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        hasSizedDescendant,
        collapsedAncestor,
      });
    }

    // --- images ---
    for (const image of Array.from(document.images)) {
      if (snapshot.images.length >= 200) {
        snapshot.truncated = true;
        break;
      }
      const role = image.getAttribute('role');
      snapshot.images.push({
        selector: cssPath(image),
        html: openTag(image),
        src: clean(image.getAttribute('src') ?? image.currentSrc ?? '', 200),
        complete: image.complete,
        naturalWidth: image.naturalWidth,
        naturalHeight: image.naturalHeight,
        hasAlt: image.hasAttribute('alt'),
        decorative:
          image.getAttribute('aria-hidden') === 'true' ||
          role === 'presentation' ||
          role === 'none' ||
          image.closest('[aria-hidden="true"]') !== null,
        labelled: image.hasAttribute('aria-label') || image.hasAttribute('aria-labelledby'),
        rendered: isRendered(image),
      });
    }

    return snapshot;
  };

  // -------------------------------------------------------------------------
  // Interactive elements
  // -------------------------------------------------------------------------

  const INTERACTIVE = [
    'a[href]',
    'button',
    'summary',
    'input:not([type="hidden"])',
    'select',
    'textarea',
    '[role="button"]',
    '[role="link"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="switch"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[aria-expanded]',
    '[aria-controls]',
    '[onclick]',
  ].join(', ');
  const CONTAINER = 'a[href], button, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"]';

  const labelOf = (element: Element): string => {
    const aria = clean(element.getAttribute('aria-label'));
    if (aria) return aria;
    const labelledBy = element.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = clean(
        labelledBy
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent ?? '')
          .join(' '),
      );
      if (text) return text;
    }
    if (element instanceof HTMLInputElement) {
      if (['submit', 'button', 'reset'].includes(element.type) && element.value) return clean(element.value);
      const associated = clean(element.labels?.[0]?.innerText);
      if (associated) return associated;
      return clean(element.placeholder || element.getAttribute('alt') || element.title || element.name);
    }
    if (element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement) {
      const associated = clean(element.labels?.[0]?.innerText);
      if (associated) return associated;
      return clean(element.getAttribute('placeholder') || element.title || element.name);
    }
    const text = textOf(element);
    if (text) return text;
    const image = element.querySelector('img[alt], svg[aria-label]');
    const imageLabel = clean(image?.getAttribute('alt') ?? image?.getAttribute('aria-label'));
    if (imageLabel) return imageLabel;
    return clean(element.getAttribute('title') || element.getAttribute('value'));
  };

  const kindOf = (element: Element): ElementDescriptor['kind'] => {
    const role = element.getAttribute('role');
    if (element instanceof HTMLInputElement) {
      if (element.type === 'checkbox') return 'checkbox';
      if (element.type === 'radio') return 'radio';
      if (['submit', 'button', 'image', 'reset'].includes(element.type)) return 'button';
      return 'input';
    }
    if (element instanceof HTMLSelectElement) return 'select';
    if (element instanceof HTMLTextAreaElement) return 'textarea';
    if (role === 'tab') return 'tab';
    if (role === 'checkbox' || role === 'switch') return 'checkbox';
    if (role === 'radio') return 'radio';
    if ((element.localName === 'a' && element.hasAttribute('href')) || role === 'link') return 'link';
    if (
      element.localName === 'summary' ||
      element.hasAttribute('aria-expanded') ||
      element.hasAttribute('aria-controls')
    ) {
      return 'disclosure';
    }
    return 'button';
  };

  const describeElement = (element: Element): ElementDescriptor => {
    const control = element as HTMLInputElement;
    const tag = element.localName;
    const form: HTMLFormElement | null =
      (control.form as HTMLFormElement | null | undefined) ?? element.closest('form');
    const type =
      tag === 'input' || tag === 'button' ? (control.type || '').toLowerCase() || null : null;
    const isSubmit =
      form !== null &&
      ((tag === 'button' && type === 'submit') || (tag === 'input' && (type === 'submit' || type === 'image')));
    const hints = [
      element.getAttribute('aria-label'),
      element.getAttribute('title'),
      element.getAttribute('name'),
      element.getAttribute('id'),
      tag === 'input' && ['submit', 'button', 'reset'].includes(type ?? '') ? control.value : null,
      element.getAttribute('class'),
      element.getAttribute('data-testid'),
      element.getAttribute('data-action'),
      element.getAttribute('formaction'),
    ]
      .map((value) => clean(value, 120))
      .filter((value) => value !== '');

    return {
      selector: cssPath(element),
      tag,
      role: element.getAttribute('role'),
      type,
      kind: kindOf(element),
      label: labelOf(element),
      hints,
      html: openTag(element),
      href: tag === 'a' || tag === 'area' ? element.getAttribute('href') : null,
      target: element.getAttribute('target'),
      download: element.hasAttribute('download'),
      disabled:
        control.disabled === true ||
        element.getAttribute('aria-disabled') === 'true' ||
        element.closest('fieldset[disabled]') !== null,
      readOnly: control.readOnly === true || element.getAttribute('aria-readonly') === 'true',
      visible: isVisible(element),
      optOut: element.closest('[data-vibe-qa="skip"], [data-vibe-qa-skip]') !== null,
      isSubmit,
      form: form
        ? {
            method: (form.getAttribute('method') || 'get').toLowerCase(),
            action: form.getAttribute('action'),
            hasPassword: form.querySelector('input[type="password"]') !== null,
            hasPayment:
              form.querySelector(
                'input[autocomplete^="cc-"], input[name*="card" i], input[name*="cvv" i], input[name*="cvc" i]',
              ) !== null,
            label: clean(
              [
                form.getAttribute('id'),
                form.getAttribute('name'),
                form.getAttribute('aria-label'),
                form.getAttribute('action'),
                ...Array.from(form.querySelectorAll('button, input[type="submit"]')).map(
                  (button) => (button as HTMLInputElement).value || button.textContent || '',
                ),
              ]
                .filter(Boolean)
                .join(' '),
              200,
            ),
          }
        : null,
      optionCount: element instanceof HTMLSelectElement ? element.options.length : 0,
      baseUrl: document.baseURI,
    };
  };

  const enumerateInteractive = (limit: number): ElementDescriptor[] => {
    const result: ElementDescriptor[] = [];
    for (const element of Array.from(document.querySelectorAll(INTERACTIVE))) {
      if (result.length >= limit) break;
      const container = element.parentElement?.closest(CONTAINER);
      if (container && !(element instanceof HTMLInputElement)) continue;
      if (!isVisible(element)) continue;
      // Visually-hidden helpers (1px skip links, clipped labels) are not something a pointer can hit.
      const size = element.getBoundingClientRect();
      if (size.width < 4 || size.height < 4) continue;
      result.push(describeElement(element));
    }
    return result;
  };

  const describe = (selector: string): ElementDescriptor | null => {
    let element: Element | null = null;
    try {
      element = document.querySelector(selector);
    } catch {
      return null;
    }
    return element ? describeElement(element) : null;
  };

  // -------------------------------------------------------------------------
  // State snapshots and mutation counting
  // -------------------------------------------------------------------------

  const DIALOGS = '[role="dialog"], [role="alertdialog"], dialog[open], [aria-modal="true"]';

  const snapshot = (): PageSnapshot => {
    const text = (document.body?.innerText ?? '').slice(0, 50000);
    let formState = '';
    for (const field of Array.from(document.querySelectorAll('input, select, textarea')).slice(0, 500)) {
      const input = field as HTMLInputElement;
      formState += `${input.type === 'password' ? '' : input.value}|${input.checked ? 1 : 0};`;
    }
    return {
      url: location.href,
      title: document.title,
      nodeCount: document.getElementsByTagName('*').length,
      textHash: hash(text),
      textLength: text.length,
      formHash: hash(formState),
      dialogs: Array.from(document.querySelectorAll(DIALOGS)).filter(isVisible).length,
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY),
    };
  };

  let observer: MutationObserver | null = null;
  let counts: MutationCounts = { total: 0, added: 0, removed: 0, attributes: 0, text: 0 };

  const record = (records: MutationRecord[]): void => {
    for (const mutation of records) {
      counts.total++;
      if (mutation.type === 'childList') {
        counts.added += mutation.addedNodes.length;
        counts.removed += mutation.removedNodes.length;
      } else if (mutation.type === 'attributes') {
        counts.attributes++;
      } else {
        counts.text++;
      }
    }
  };

  const watch = (): void => {
    observer?.disconnect();
    counts = { total: 0, added: 0, removed: 0, attributes: 0, text: 0 };
    observer = new MutationObserver(record);
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
  };

  const unwatch = (): MutationCounts | null => {
    if (!observer) return null;
    record(observer.takeRecords());
    observer.disconnect();
    observer = null;
    return counts;
  };

  host.__vibeqa = { collectLinks, collectLayout, enumerateInteractive, describe, snapshot, watch, unwatch };
}
