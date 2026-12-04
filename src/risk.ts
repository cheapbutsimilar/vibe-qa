import { classifyHref, isRiskyPath } from './url.js';

/** What the in-page enumerator reports for every visible interactive element. */
export interface ElementDescriptor {
  selector: string;
  tag: string;
  role: string | null;
  /** `type` attribute for inputs and buttons (lower-cased, browser-resolved). */
  type: string | null;
  kind: 'link' | 'button' | 'tab' | 'disclosure' | 'input' | 'select' | 'textarea' | 'checkbox' | 'radio';
  /** Best human-readable name: visible text, aria-label, associated label, placeholder… */
  label: string;
  /** Other attributes that hint at what the control does (aria-label, title, name, id, value, class…). */
  hints: string[];
  html: string;
  href: string | null;
  target: string | null;
  download: boolean;
  disabled: boolean;
  readOnly: boolean;
  visible: boolean;
  /** `data-vibe-qa="skip"` on the element or an ancestor. */
  optOut: boolean;
  isSubmit: boolean;
  form: {
    method: string;
    action: string | null;
    hasPassword: boolean;
    hasPayment: boolean;
    label: string;
  } | null;
  optionCount: number;
  /** `document.baseURI` of the page, used to resolve `href`. */
  baseUrl: string;
}

export type RiskLevel = 'safe' | 'caution' | 'destructive' | 'external' | 'unsupported';

export interface RiskDecision {
  /** Whether vibe-qa will activate the control. */
  activate: boolean;
  action: 'click' | 'fill' | 'toggle' | 'select' | 'none';
  risk: RiskLevel;
  /** Machine-readable reason code. */
  code: string;
  /** Human-readable explanation, shown in the report for skipped controls. */
  reason: string;
  /** Value typed into text-like inputs. */
  value?: string;
}

/**
 * Words that make a control look destructive, financial, or session-ending.
 * Matched on word boundaries after camelCase / kebab-case / snake_case are split.
 */
const DESTRUCTIVE_WORDS: Array<[RegExp, string]> = [
  [/\b(delete|deletes|deleting|deletion)\b/, 'delete'],
  [/\b(remove|removes|removing|removal)\b/, 'remove'],
  [/\b(destroy|erase|wipe|purge|truncate|discard|trash)\b/, 'destroy'],
  [/\b(drop (table|database|db|collection|index))\b/, 'drop'],
  [/\b(clear|empty) (all|data|everything|history|cache|cart|storage|database|db)\b/, 'clear all'],
  [/\b(reset|factory reset|restore defaults?)\b/, 'reset'],
  [/\b(log ?out|sign ?out|log ?off|sign ?off)\b/, 'logout'],
  [/\b(pay|pays|paying|payment|pay now|checkout|check out|purchase|buy|buy now|order now|place order|donate)\b/, 'pay'],
  [/\b(subscribe|unsubscribe|upgrade|downgrade)\b/, 'subscription'],
  [/\b(transfer|withdraw|send money|refund|charge)\b/, 'money transfer'],
  [/\b(deactivate|terminate|revoke|uninstall|ban|kick)\b/, 'deactivate'],
  [/\b(close|cancel|disable|leave) (my )?(account|subscription|plan|membership|order|workspace|team)\b/, 'cancel account'],
];

/** Korean has no word boundaries, so these are substring matches. */
const DESTRUCTIVE_SUBSTRINGS: Array<[string, string]> = [
  ['삭제', 'delete'],
  ['제거', 'remove'],
  ['지우기', 'erase'],
  ['초기화', 'reset'],
  ['로그아웃', 'logout'],
  ['결제', 'pay'],
  ['구매', 'purchase'],
  ['주문하기', 'order'],
  ['탈퇴', 'close account'],
  ['해지', 'cancel subscription'],
  ['환불', 'refund'],
  ['송금', 'money transfer'],
  ['이체', 'money transfer'],
];

const DANGER_STYLE = /\b(danger|destructive)\b/;

const SENSITIVE_FIELD =
  /\b(card ?(number|no|num)?|cc ?(number|num|exp|csc)?|cvv|cvc|csc|iban|swift|routing|account ?number|ssn|social security|passport|otp|2fa|totp|pin)\b/;

/** Splits identifiers so `deleteAccount`, `btn-logout` and `sign_out` match on word boundaries. */
export function tokenize(text: string): string {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-./:#?=&+]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Returns the destructive keyword found in `text`, or `null`. */
export function findDestructiveWord(text: string | null | undefined): string | null {
  if (!text) return null;
  const tokens = tokenize(text);
  if (!tokens) return null;
  for (const [pattern, name] of DESTRUCTIVE_WORDS) {
    if (pattern.test(tokens)) return name;
  }
  for (const [needle, name] of DESTRUCTIVE_SUBSTRINGS) {
    if (text.includes(needle)) return name;
  }
  return null;
}

function describeControl(el: Pick<ElementDescriptor, 'label' | 'kind' | 'tag'>): string {
  return el.label ? `"${el.label}"` : `<${el.tag}>`;
}

function destructiveSignal(el: ElementDescriptor): string | null {
  const fromLabel = findDestructiveWord(el.label);
  if (fromLabel) return `label looks destructive ("${fromLabel}")`;
  for (const hint of el.hints) {
    const word = findDestructiveWord(hint);
    if (word) return `attribute "${hint.slice(0, 40)}" looks destructive ("${word}")`;
    if (DANGER_STYLE.test(tokenize(hint))) {
      return `styled as a dangerous action ("${hint.slice(0, 40)}")`;
    }
  }
  return null;
}

/** Benign value typed into an input of the given type. `null` means "do not fill". */
export function sampleValue(type: string | null): string | null {
  switch ((type ?? 'text').toLowerCase()) {
    case 'text':
    case 'search':
    case '':
      return 'vibe-qa test';
    case 'email':
      return 'qa@example.com';
    case 'url':
      return 'https://example.com';
    case 'tel':
      return '5550100';
    case 'number':
      return '1';
    case 'date':
      return '2025-01-15';
    case 'time':
      return '12:30';
    case 'datetime-local':
      return '2025-01-15T12:30';
    case 'month':
      return '2025-01';
    case 'week':
      return '2025-W03';
    default:
      return null;
  }
}

const skip = (risk: RiskLevel, code: string, reason: string): RiskDecision => ({
  activate: false,
  action: 'none',
  risk,
  code,
  reason,
});

/**
 * Heuristic risk classifier: decides whether vibe-qa may activate a control and how.
 *
 * The rules are deliberately conservative. Anything that looks like it deletes data,
 * moves money, ends the session, leaves the origin, or handles credentials is skipped
 * and listed in the report together with the reason.
 */
export function classifyElement(el: ElementDescriptor): RiskDecision {
  if (el.optOut) return skip('unsupported', 'opt-out', 'marked with data-vibe-qa="skip"');
  if (el.disabled) return skip('unsupported', 'disabled', 'control is disabled');

  const destructive = destructiveSignal(el);

  if (el.kind === 'link') {
    if (el.href === null) {
      // role="link" without an href behaves like a button.
      if (destructive) return skip('destructive', 'destructive-label', destructive);
      return { activate: true, action: 'click', risk: 'safe', code: 'link', reason: 'scripted link' };
    }
    const href = classifyHref(el.href, el.baseUrl);
    switch (href.kind) {
      case 'mailto':
      case 'tel':
      case 'other-scheme':
        return skip('external', 'non-http-link', `opens another application (${el.href.split(':')[0]}:)`);
      case 'external':
        return skip('external', 'external-link', `leaves the origin (${href.url})`);
      case 'invalid':
        return skip('unsupported', 'invalid-href', `href "${el.href}" is not a valid URL`);
      case 'asset':
        return skip('unsupported', 'download-link', 'links to a file download, not a page');
      default:
        break;
    }
    if (el.download) return skip('unsupported', 'download-link', 'has the download attribute');
    if (destructive) return skip('destructive', 'destructive-label', destructive);
    if (href.url && isRiskyPath(href.url)) {
      return skip('destructive', 'destructive-url', `link target looks destructive (${el.href})`);
    }
    return {
      activate: true,
      action: 'click',
      risk: 'safe',
      code: href.kind === 'javascript' ? 'scripted-link' : 'internal-link',
      reason: href.kind === 'anchor' ? 'same-page link' : 'same-origin link',
    };
  }

  if (el.kind === 'input' || el.kind === 'textarea') {
    const type = el.kind === 'textarea' ? 'text' : (el.type ?? 'text');
    if (type === 'password') return skip('caution', 'password-field', 'password fields are never filled');
    if (type === 'file') return skip('unsupported', 'file-upload', 'file uploads are not exercised');
    if (el.readOnly) return skip('unsupported', 'read-only', 'field is read-only');
    const sensitive = [el.label, ...el.hints].some((text) => SENSITIVE_FIELD.test(tokenize(text)));
    if (sensitive) return skip('caution', 'sensitive-field', 'looks like a payment or identity field');
    const value = sampleValue(type);
    if (value === null) return skip('unsupported', 'unsupported-input', `input type "${type}" is not exercised`);
    return { activate: true, action: 'fill', risk: 'safe', code: 'fill', reason: 'text entry', value };
  }

  if (el.kind === 'select') {
    if (el.optionCount < 2) return skip('unsupported', 'no-alternative-option', 'select has fewer than two options');
    return { activate: true, action: 'select', risk: 'safe', code: 'select', reason: 'choose another option' };
  }

  if (destructive) return skip('destructive', 'destructive-label', destructive);

  if (el.kind === 'checkbox' || el.kind === 'radio') {
    return { activate: true, action: 'toggle', risk: 'safe', code: 'toggle', reason: 'toggle state' };
  }

  if (el.type === 'reset' && el.form) {
    return skip('caution', 'form-reset', 'form reset buttons are not exercised');
  }

  if (el.isSubmit && el.form) {
    if (el.form.hasPassword) {
      return skip('caution', 'auth-form', 'submits a form with a password field');
    }
    if (el.form.hasPayment) {
      return skip('destructive', 'payment-form', 'submits a form with payment fields');
    }
    const formWord = findDestructiveWord(el.form.label) ?? findDestructiveWord(el.form.action);
    if (formWord) {
      return skip('destructive', 'destructive-form', `submits a form that looks destructive ("${formWord}")`);
    }
    const target = el.form.action ? ` ${el.form.action}` : '';
    return {
      activate: true,
      action: 'click',
      risk: 'caution',
      code: 'form-submit',
      reason: `submits a ${el.form.method.toUpperCase()} form${target}`,
    };
  }

  return {
    activate: true,
    action: 'click',
    risk: 'safe',
    code: el.kind,
    reason: `${el.kind} ${describeControl(el)}`,
  };
}

/** Identity of a control on a page, used to activate each control only once across viewports. */
export function elementKey(el: Pick<ElementDescriptor, 'kind' | 'selector' | 'label'>): string {
  return `${el.kind}|${el.selector}|${el.label}`;
}
