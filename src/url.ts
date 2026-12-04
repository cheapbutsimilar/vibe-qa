import { createHash } from 'node:crypto';

const TRACKING_PARAM = /^(utm_[a-z0-9_]+|fbclid|gclid|dclid|msclkid|mc_eid|mc_cid|igshid|ref_src)$/i;

/** File extensions that are downloads/assets rather than pages worth crawling. */
const ASSET_EXTENSION =
  /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|pdf|zip|gz|tgz|tar|rar|7z|dmg|exe|msi|apk|mp3|mp4|m4a|wav|ogg|webm|mov|avi|css|js|mjs|map|json|xml|rss|atom|txt|csv|xlsx?|docx?|pptx?|woff2?|ttf|otf|eot|wasm)$/i;

/** URL path segments that commonly trigger a destructive or session-ending action on GET. */
const RISKY_PATH_SEGMENT =
  /^(log[-_]?out|sign[-_]?out|log[-_]?off|delete|destroy|remove|unsubscribe|deactivate|purge|wipe|reset)$/i;

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Canonical form of a URL used to dedupe pages while crawling.
 *
 * - resolves relative URLs against `base`
 * - returns `null` for anything that is not http(s)
 * - drops credentials, fragments (except hash-router routes such as `#/users`)
 *   and tracking parameters, sorts the remaining query parameters
 * - collapses duplicate slashes, `/index.html` and trailing slashes
 */
export function normalizeUrl(input: string, base?: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim(), base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;

  url.username = '';
  url.password = '';
  if (!/^#!?\/./.test(url.hash)) url.hash = '';

  const params = [...url.searchParams.entries()].filter(([key]) => !TRACKING_PARAM.test(key));
  params.sort(([ak, av], [bk, bv]) => compare(ak, bk) || compare(av, bv));
  url.search = '';
  for (const [key, value] of params) url.searchParams.append(key, value);

  let path = url.pathname.replace(/\/{2,}/g, '/').replace(/\/index\.html?$/i, '/');
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  url.pathname = path;

  return url.toString();
}

/** Turns what a user types on the command line into an absolute URL. */
export function toTargetUrl(input: string): string {
  let raw = input.trim();
  if (!raw) throw new Error('URL is empty');
  if (/^\d{2,5}$/.test(raw)) raw = `http://localhost:${raw}`;
  else if (/^:\d{2,5}(\/|$)/.test(raw)) raw = `http://localhost${raw}`;
  else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `http://${raw}`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Not a valid URL: ${input}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Only http(s) URLs are supported: ${input}`);
  }
  return url.toString();
}

export function isSameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

export type HrefKind =
  | 'internal'
  | 'anchor'
  | 'external'
  | 'mailto'
  | 'tel'
  | 'javascript'
  | 'other-scheme'
  | 'asset'
  | 'invalid';

export interface HrefClassification {
  kind: HrefKind;
  /** Normalized absolute URL for `internal`, `anchor`, `external` and `asset`. */
  url?: string;
}

/**
 * Classifies a raw `href` attribute found on `pageUrl`.
 * `internal` is the only kind the crawler follows.
 */
export function classifyHref(rawHref: string | null | undefined, pageUrl: string): HrefClassification {
  const href = (rawHref ?? '').trim();
  if (!href) return { kind: 'invalid' };
  const lower = href.toLowerCase();
  if (lower.startsWith('mailto:')) return { kind: 'mailto' };
  if (lower.startsWith('tel:') || lower.startsWith('sms:')) return { kind: 'tel' };
  if (lower.startsWith('javascript:')) return { kind: 'javascript' };

  let resolved: URL;
  try {
    resolved = new URL(href, pageUrl);
  } catch {
    return { kind: 'invalid' };
  }
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return { kind: 'other-scheme' };

  const normalized = normalizeUrl(resolved.toString());
  if (!normalized) return { kind: 'invalid' };
  if (!isSameOrigin(normalized, pageUrl)) return { kind: 'external', url: normalized };
  if (normalized === normalizeUrl(pageUrl)) return { kind: 'anchor', url: normalized };
  if (ASSET_EXTENSION.test(resolved.pathname)) return { kind: 'asset', url: normalized };
  return { kind: 'internal', url: normalized };
}

/** True when merely requesting this URL looks like it would log out or delete something. */
export function isRiskyPath(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const hashPath = /^#!?\//.test(parsed.hash) ? parsed.hash.replace(/^#!?/, '') : '';
  return `${parsed.pathname}${hashPath}`
    .split('/')
    .filter(Boolean)
    .some((segment) => RISKY_PATH_SEGMENT.test(segment));
}

/** Origin-independent identity of a page: path + query (+ hash route). Stable across ports. */
export function pathKey(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}${parsed.hash}` || '/';
  } catch {
    return url;
  }
}

export function shortHash(input: string, length = 8): string {
  return createHash('sha1').update(input).digest('hex').slice(0, length);
}

/** Deterministic, filesystem-safe name for a page, used for screenshots and baselines. */
export function pageSlug(url: string): string {
  const key = pathKey(url);
  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {
    /* fall through */
  }
  const rawPath = parsed ? parsed.pathname : key;
  const segments = rawPath.split('/').filter(Boolean);
  const plain = segments.length === 0 ? 'index' : segments.join('-');
  let slug = plain.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[._]+/, '');
  if (!slug) slug = 'page';
  const lossy = slug !== plain || segments.some((s) => s.includes('-')) || slug.length > 60;
  const hasExtras = parsed ? parsed.search !== '' || parsed.hash !== '' : false;
  if (slug.length > 60) slug = slug.slice(0, 60);
  return lossy || hasExtras ? `${slug}-${shortHash(key, 6)}` : slug;
}

/** Replaces the origin of same-origin URLs inside free text, so ids do not depend on the port. */
export function stripOrigin(text: string, origin: string): string {
  return origin ? text.split(origin).join('') : text;
}
