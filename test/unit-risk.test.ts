import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyElement,
  elementKey,
  findDestructiveWord,
  sampleValue,
  tokenize,
  type ElementDescriptor,
} from '../src/risk.js';

const el = (overrides: Partial<ElementDescriptor> = {}): ElementDescriptor => ({
  selector: '#control',
  tag: 'button',
  role: null,
  type: 'button',
  kind: 'button',
  label: 'Save draft',
  hints: [],
  html: '<button id="control">',
  href: null,
  target: null,
  download: false,
  disabled: false,
  readOnly: false,
  visible: true,
  optOut: false,
  isSubmit: false,
  form: null,
  optionCount: 0,
  baseUrl: 'http://localhost:3000/settings',
  ...overrides,
});

const link = (href: string, label = 'Link', overrides: Partial<ElementDescriptor> = {}): ElementDescriptor =>
  el({ tag: 'a', type: null, kind: 'link', href, label, ...overrides });

const form = (overrides: Partial<NonNullable<ElementDescriptor['form']>> = {}) => ({
  method: 'post',
  action: '/api/items',
  hasPassword: false,
  hasPayment: false,
  label: 'new-item Create',
  ...overrides,
});

test('tokenize splits identifiers into words', () => {
  assert.equal(tokenize('deleteAccount'), 'delete account');
  assert.equal(tokenize('btn-logout'), 'btn logout');
  assert.equal(tokenize('sign_out.now'), 'sign out now');
  assert.equal(tokenize('/api/users/3/remove?x=1'), 'api users 3 remove x 1');
});

test('findDestructiveWord recognises destructive, financial and session-ending labels', () => {
  for (const label of [
    'Delete',
    'Delete account',
    'Remove item',
    'Log out',
    'Logout',
    'Sign out',
    'Pay now',
    'Pay $20',
    'Checkout',
    'Buy now',
    'Place order',
    'Unsubscribe',
    'Deactivate account',
    'Cancel subscription',
    'Reset',
    'Clear all',
    'Wipe database',
    'deleteUser',
    'btn-sign-out',
    '삭제',
    '계정 삭제하기',
    '로그아웃',
    '결제하기',
    '회원 탈퇴',
  ]) {
    assert.notEqual(findDestructiveWord(label), null, `expected "${label}" to look destructive`);
  }
});

test('findDestructiveWord does not fire on harmless labels', () => {
  for (const label of [
    'Save',
    'Open menu',
    'Next',
    'Add to list',
    'Display options',
    'Payload viewer',
    'Repay calculator docs',
    'Removed items archive',
    'Undeletable',
    'Clear search',
    'Buyer guide',
    'Cancel',
    'Close',
    'Submit',
    'Send message',
    '저장',
    '다음',
    '',
  ]) {
    assert.equal(findDestructiveWord(label), null, `expected "${label}" to be harmless`);
  }
  assert.equal(findDestructiveWord(null), null);
});

test('plain buttons, tabs and disclosures are clicked', () => {
  for (const kind of ['button', 'tab', 'disclosure'] as const) {
    const decision = classifyElement(el({ kind, label: 'Show more' }));
    assert.equal(decision.activate, true);
    assert.equal(decision.action, 'click');
    assert.equal(decision.risk, 'safe');
  }
});

test('destructive-looking buttons are skipped with a reason', () => {
  for (const label of ['Delete', 'Remove', 'Logout', 'Pay']) {
    const decision = classifyElement(el({ label }));
    assert.equal(decision.activate, false, label);
    assert.equal(decision.risk, 'destructive');
    assert.equal(decision.code, 'destructive-label');
    assert.match(decision.reason, /destructive/);
  }
});

test('destructive intent hidden in attributes is still caught', () => {
  assert.equal(classifyElement(el({ label: '×', hints: ['Remove row'] })).activate, false);
  assert.equal(classifyElement(el({ label: '', hints: ['btn-delete-user'] })).activate, false);
  assert.equal(classifyElement(el({ label: 'Continue', hints: ['btn btn-danger'] })).activate, false);
  assert.equal(classifyElement(el({ label: 'Continue', hints: ['btn btn-primary'] })).activate, true);
});

test('disabled and opted-out controls are skipped before anything else', () => {
  assert.equal(classifyElement(el({ disabled: true })).code, 'disabled');
  assert.equal(classifyElement(el({ optOut: true })).code, 'opt-out');
  assert.equal(classifyElement(el({ optOut: true, label: 'Delete' })).code, 'opt-out');
});

test('links: same-origin links are clicked, everything else is skipped', () => {
  assert.equal(classifyElement(link('/pricing')).activate, true);
  assert.equal(classifyElement(link('#faq')).activate, true);
  assert.equal(classifyElement(link('javascript:void(0)', 'Open')).activate, true);

  const external = classifyElement(link('https://twitter.com/x'));
  assert.equal(external.activate, false);
  assert.equal(external.risk, 'external');
  assert.equal(external.code, 'external-link');

  assert.equal(classifyElement(link('http://localhost:9999/')).code, 'external-link');
  assert.equal(classifyElement(link('mailto:a@b.c')).code, 'non-http-link');
  assert.equal(classifyElement(link('tel:+15550100')).code, 'non-http-link');
  assert.equal(classifyElement(link('/files/report.pdf')).code, 'download-link');
  assert.equal(classifyElement(link('/export', 'Export', { download: true })).code, 'download-link');
});

test('links: destructive labels and destructive targets are skipped', () => {
  assert.equal(classifyElement(link('/account', 'Log out')).code, 'destructive-label');
  assert.equal(classifyElement(link('/logout', 'Bye')).code, 'destructive-url');
  assert.equal(classifyElement(link('/posts/7/delete', 'x')).code, 'destructive-url');
  assert.equal(classifyElement(link('/posts/7', 'Read post')).activate, true);
});

test('form submits: safe forms are submitted with caution, risky ones are not', () => {
  const submit = (formOverrides = {}, overrides: Partial<ElementDescriptor> = {}) =>
    classifyElement(el({ type: 'submit', isSubmit: true, label: 'Create', form: form(formOverrides), ...overrides }));

  const ok = submit();
  assert.equal(ok.activate, true);
  assert.equal(ok.risk, 'caution');
  assert.equal(ok.code, 'form-submit');
  assert.match(ok.reason, /POST form \/api\/items/);

  assert.equal(submit({ hasPassword: true }).code, 'auth-form');
  assert.equal(submit({ hasPayment: true }).code, 'payment-form');
  assert.equal(submit({ label: 'delete-account-form Confirm' }).code, 'destructive-form');
  assert.equal(submit({ action: '/account/delete' }).code, 'destructive-form');
  assert.equal(submit({}, { label: 'Delete' }).code, 'destructive-label');
  assert.equal(submit({ method: 'get', action: '/search', label: 'Search' }).activate, true);
});

test('form reset buttons are not exercised', () => {
  const decision = classifyElement(el({ type: 'reset', label: 'Start over', form: form() }));
  assert.equal(decision.activate, false);
  assert.equal(decision.code, 'form-reset');
});

test('inputs: text-like fields are filled, sensitive ones are skipped', () => {
  const input = (type: string, overrides: Partial<ElementDescriptor> = {}) =>
    classifyElement(el({ tag: 'input', kind: 'input', type, label: 'Field', ...overrides }));

  const text = input('text');
  assert.equal(text.activate, true);
  assert.equal(text.action, 'fill');
  assert.equal(text.value, 'vibe-qa test');
  assert.equal(input('email').value, 'qa@example.com');
  assert.equal(input('number').value, '1');
  assert.equal(input('date').value, '2025-01-15');

  assert.equal(input('password').code, 'password-field');
  assert.equal(input('file').code, 'file-upload');
  assert.equal(input('range').code, 'unsupported-input');
  assert.equal(input('text', { readOnly: true }).code, 'read-only');
  assert.equal(input('text', { label: 'Card number' }).code, 'sensitive-field');
  assert.equal(input('text', { hints: ['cvv'] }).code, 'sensitive-field');
  assert.equal(input('text', { label: 'Delete reason' }).activate, true, 'typing into a field is harmless');

  const area = classifyElement(el({ tag: 'textarea', kind: 'textarea', type: null, label: 'Notes' }));
  assert.equal(area.action, 'fill');
});

test('checkboxes, radios and selects', () => {
  assert.equal(classifyElement(el({ tag: 'input', kind: 'checkbox', type: 'checkbox', label: 'Dark mode' })).action, 'toggle');
  assert.equal(classifyElement(el({ tag: 'input', kind: 'radio', type: 'radio', label: 'Monthly' })).action, 'toggle');
  assert.equal(
    classifyElement(el({ tag: 'input', kind: 'checkbox', type: 'checkbox', label: 'Delete my data' })).activate,
    false,
  );
  assert.equal(classifyElement(el({ tag: 'select', kind: 'select', type: null, optionCount: 3 })).action, 'select');
  assert.equal(classifyElement(el({ tag: 'select', kind: 'select', type: null, optionCount: 1 })).code, 'no-alternative-option');
});

test('sampleValue only produces values for types that can be typed', () => {
  assert.equal(sampleValue(null), 'vibe-qa test');
  assert.equal(sampleValue('search'), 'vibe-qa test');
  assert.equal(sampleValue('URL'), 'https://example.com');
  assert.equal(sampleValue('color'), null);
  assert.equal(sampleValue('checkbox'), null);
});

test('elementKey identifies a control by kind, selector and label', () => {
  assert.equal(elementKey(el()), 'button|#control|Save draft');
  assert.notEqual(elementKey(el()), elementKey(el({ label: 'Save' })));
});
