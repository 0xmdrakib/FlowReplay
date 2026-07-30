'use strict';

/**
 * Translates a captured leader event into trusted Playwright input on the
 * follower page. Targets are resolved from selectors and recorded semantics;
 * history replay never falls back to screen coordinates.
 */

const ACTION_TIMEOUT = 3500;
const FIELD_READY_TIMEOUT = 12000;
const FIELD_VERIFY_TIMEOUT = 1800;
const HISTORY_STABILITY_POLL_MS = 50;

// Replay transitions and captured fields are ordinary objects owned by the
// engine. Weak collections let us correlate them without serializing runtime
// state into the durable entry records.
const transitionStateByPage = new WeakMap();
const stalePostTransitionFields = new WeakSet();
const lastReplayTargetByPage = new WeakMap();

function sleep(ms) {
  return new Promise((resolveWait) => setTimeout(resolveWait, ms));
}

function cleanText(value) {
  return String(value == null ? '' : value).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

function ownerPage(target) {
  return target && typeof target.frameElement === 'function' && typeof target.page === 'function'
    ? target.page()
    : target;
}

function diffEdit(before, after) {
  before = String(before == null ? '' : before);
  after = String(after == null ? '' : after);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd--;
    afterEnd--;
  }
  return {
    start,
    deleteCount: beforeEnd - start,
    insertText: after.slice(start, afterEnd),
  };
}

function mapEditToCurrent(edit, before, current, selectionBefore) {
  before = String(before == null ? '' : before);
  current = String(current == null ? '' : current);
  const sourceTailStart = edit.start + edit.deleteCount;
  const selectionAtEnd = selectionBefore && selectionBefore.start === before.length && selectionBefore.end === before.length;
  const insertedAtEnd = sourceTailStart === before.length || selectionAtEnd;
  const insertedAtStart = edit.start === 0;
  if (insertedAtEnd) {
    return {
      ...edit,
      start: Math.max(0, current.length - edit.deleteCount),
      deleteCount: Math.min(edit.deleteCount, current.length),
    };
  }
  if (insertedAtStart) {
    return {
      ...edit,
      start: 0,
      deleteCount: Math.min(edit.deleteCount, current.length),
    };
  }
  return {
    ...edit,
    start: Math.min(edit.start, current.length),
    deleteCount: Math.min(edit.deleteCount, Math.max(0, current.length - edit.start)),
  };
}

async function applyTextOperation(target, loc, ev) {
  const page = ownerPage(target);
  const keyboard = page.keyboard;
  const value = ev.value != null ? String(ev.value) : '';
  const before = ev.valueBefore != null ? String(ev.valueBefore) : '';
  const edit = diffEdit(before, value);

  await loc.focus().catch(() => {});

  if (ev.contentEditable) {
    if (ev.inputType === 'deleteContentBackward') {
      await keyboard.press('Backspace').catch(() => {});
    } else if (ev.inputType === 'deleteContentForward') {
      await keyboard.press('Delete').catch(() => {});
    } else {
      await keyboard.insertText(ev.data || edit.insertText || '').catch(() => {});
    }
    return { ok: true, how: 'contenteditable-op' };
  }

  const sequence = Array.isArray(ev.textSequence) ? ev.textSequence : [];
  if (sequence.length > 1) {
    const handle = await loc.elementHandle({ timeout: ACTION_TIMEOUT }).catch(() => null);
    if (!handle) return { ok: false, reason: 'not-found' };
    const applied = await handle.evaluate((el, operations) => {
      if (typeof el.value !== 'string') return false;
      el.focus();
      var proto = Object.getPrototypeOf(el);
      var descriptor = proto && Object.getOwnPropertyDescriptor(proto, 'value');
      var setValue = descriptor && descriptor.set
        ? function (next) { descriptor.set.call(el, next); }
        : function (next) { el.value = next; };
      function difference(source, destination) {
        source = String(source == null ? '' : source);
        destination = String(destination == null ? '' : destination);
        var start = 0;
        while (start < source.length && start < destination.length && source[start] === destination[start]) start++;
        var sourceEnd = source.length;
        var destinationEnd = destination.length;
        while (sourceEnd > start && destinationEnd > start && source[sourceEnd - 1] === destination[destinationEnd - 1]) {
          sourceEnd--;
          destinationEnd--;
        }
        return { start: start, deleteCount: sourceEnd - start, insertText: destination.slice(start, destinationEnd) };
      }
      for (var index = 0; index < operations.length; index++) {
        if (!el.isConnected) return false;
        var operation = operations[index] || {};
        var sourceBefore = String(operation.valueBefore == null ? '' : operation.valueBefore);
        var sourceAfter = String(operation.value == null ? '' : operation.value);
        var current = String(el.value == null ? '' : el.value);
        var delta = difference(sourceBefore, sourceAfter);
        var selection = operation.selectionBefore;
        var sourceTail = delta.start + delta.deleteCount;
        var atEnd = sourceTail === sourceBefore.length || (
          selection && selection.start === sourceBefore.length && selection.end === sourceBefore.length
        );
        var start = atEnd ? Math.max(0, current.length - delta.deleteCount) : Math.min(delta.start, current.length);
        var end = Math.min(current.length, Math.max(start, start + delta.deleteCount));
        var next = current.slice(0, start) + delta.insertText + current.slice(end);
        setValue(next);
        var caret = start + delta.insertText.length;
        if (typeof el.setSelectionRange === 'function') {
          try { el.setSelectionRange(caret, caret); } catch (_) {}
        }
        var inputType = operation.inputType || 'insertText';
        var data = operation.data == null ? (delta.insertText || null) : operation.data;
        try {
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: inputType, data: data }));
        } catch (_) {
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return true;
    }, sequence).catch(() => false);
    await handle.dispose().catch(() => {});
    if (applied) return { ok: true, how: 'batched-text-sequence' };
  }

  const handle = await loc.elementHandle({ timeout: ACTION_TIMEOUT }).catch(() => null);
  if (!handle) return { ok: false, reason: 'not-found' };
  const applied = await handle.evaluate(
    (el, p) => {
      if (typeof el.value !== 'string') return false;
      var current = el.value;
      var edit = p.edit;
      var start = Math.min(Math.max(edit.start, 0), current.length);
      var end = Math.min(Math.max(start + edit.deleteCount, start), current.length);
      el.value = current.slice(0, start) + edit.insertText + current.slice(end);
      var caret = start + edit.insertText.length;
      if (typeof el.setSelectionRange === 'function') {
        try { el.setSelectionRange(caret, caret); } catch (_) {}
      }
      el.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        inputType: p.inputType || 'insertText',
        data: edit.insertText || null,
      }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    },
    {
      edit: mapEditToCurrent(
        edit,
        before,
        await loc.evaluate((el) => (typeof el.value === 'string' ? el.value : '')).catch(() => ''),
        ev.selectionBefore
      ),
      inputType: ev.inputType,
    }
  ).catch(() => false);
  await handle.dispose().catch(() => {});

  if (applied) return { ok: true, how: 'delta' };

  if (ev.data) {
    await keyboard.insertText(ev.data).catch(() => {});
    return { ok: true, how: 'keyboard-data' };
  }
  return { ok: false, reason: 'not-applied' };
}

function expectedRoles(field) {
  field = field || {};
  const expected = field.value || {};
  const role = cleanText(field.metadata && field.metadata.role).toLowerCase();
  if (role) return role === 'checkbox' || role === 'switch' ? [role, role === 'switch' ? 'checkbox' : 'switch'] : [role];
  if (expected.kind === 'checked') return ['checkbox', 'switch'];
  if (expected.kind === 'radio') return ['radio'];
  if (expected.kind === 'custom-select') return ['combobox', 'listbox'];
  if (expected.kind === 'select') return expected.multiple ? ['listbox'] : ['combobox', 'listbox'];
  if (String(field.type || '').toLowerCase() === 'number') return ['spinbutton'];
  if (['input', 'textarea'].includes(String(field.tag || '').toLowerCase())) return ['textbox'];
  return [];
}

async function candidateInfo(loc) {
  return loc.evaluate((el) => {
    function text(node) {
      return String(node && (node.innerText || node.textContent) || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    }
    var tag = String(el.tagName || '').toLowerCase();
    var type = String(el.getAttribute('type') || '').toLowerCase();
    var explicitRole = String(el.getAttribute('role') || '').toLowerCase();
    var role = explicitRole;
    if (!role) {
      if (tag === 'button') role = 'button';
      else if (tag === 'a' && el.hasAttribute('href')) role = 'link';
      else if (tag === 'textarea') role = 'textbox';
      else if (tag === 'select') role = el.multiple ? 'listbox' : 'combobox';
      else if (tag === 'input' && type === 'checkbox') role = 'checkbox';
      else if (tag === 'input' && type === 'radio') role = 'radio';
      else if (tag === 'input' && type === 'range') role = 'slider';
      else if (tag === 'input' && type === 'number') role = 'spinbutton';
      else if (tag === 'input' && ['button', 'submit', 'reset', 'image'].includes(type)) role = 'button';
      else if (tag === 'input' && type !== 'hidden') role = 'textbox';
    }
    var labelledBy = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(function (id) {
      return text(el.ownerDocument.getElementById(id));
    }).filter(Boolean).join(' ');
    var labels = el.labels ? Array.prototype.map.call(el.labels, text).filter(Boolean).join(' ') : '';
    var byFor = '';
    if (!labels && el.id) {
      try { byFor = text(el.ownerDocument.querySelector('label[for="' + CSS.escape(el.id) + '"]')); } catch (_) {}
    }
    var wrapped = '';
    try { wrapped = text(el.closest('label')); } catch (_) {}
    return {
      tag: tag,
      type: type,
      role: role,
      explicitRole: explicitRole,
      name: String(el.getAttribute('name') || ''),
      id: String(el.id || ''),
      href: String(el.getAttribute('href') || ''),
      className: typeof el.className === 'string' ? el.className : '',
      label: String(el.getAttribute('aria-label') || labelledBy || labels || byFor || wrapped || el.getAttribute('placeholder') || el.getAttribute('title') || ''),
      text: text(el),
      semanticValue: String(el.getAttribute('data-value') || el.getAttribute('aria-valuetext') || el.getAttribute('value') || el.getAttribute('aria-label') || ''),
      disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
      readOnly: !!el.readOnly || el.getAttribute('aria-readonly') === 'true',
      contentEditable: !!el.isContentEditable,
    };
  }).catch(() => null);
}

function actionRolesCompatible(expected, actual) {
  if (!expected || !actual) return true;
  if (expected === actual) return true;
  return (expected === 'checkbox' && actual === 'switch') || (expected === 'switch' && actual === 'checkbox');
}
function candidateScore(info, field) {
  if (!info) return -Infinity;
  field = field || {};
  if (field.action) {
    let score = 1;
    const expectedTag = String(field.tag || '').toLowerCase();
    const expectedType = String(field.type || '').toLowerCase();
    const expectedRole = String(field.metadata && field.metadata.role || '').toLowerCase();
    const expectedName = String(field.name || '');
    const expectedLabel = cleanText(field.label).toLowerCase();
    const actualLabels = [info.label, info.text, info.semanticValue]
      .map((value) => cleanText(value).toLowerCase())
      .filter(Boolean);

    if (expectedRole && !actionRolesCompatible(expectedRole, info.role)) return -Infinity;
    if (expectedRole && actionRolesCompatible(expectedRole, info.role)) score += 100;
    if (expectedTag) {
      if (expectedTag === info.tag) score += 35;
      else if (!expectedRole || !actionRolesCompatible(expectedRole, info.role)) return -Infinity;
    }
    if (expectedType && info.type) {
      if (expectedType !== info.type) return -Infinity;
      score += 30;
    }
    if (expectedName && info.name) {
      if (expectedName !== info.name) return -Infinity;
      score += 120;
    }
    if (expectedLabel) {
      if (!actualLabels.length) return -Infinity;
      const exact = actualLabels.includes(expectedLabel);
      const contained = actualLabels.some((value) => value.includes(expectedLabel) || expectedLabel.includes(value));
      if (!exact && !contained) return -Infinity;
      score += exact ? 100 : 40;
    }
    if (field.href && info.href && String(field.href) === info.href) score += 50;
    return score;
  }
  const hasFieldContract = !!(
    field.value && field.value.kind || field.tag || field.type || field.name || field.label ||
    field.id || field.dom_id
  );
  // Raw events and transition actions often carry only selectors/frame data.
  // Selector resolution must not force those actionable elements through the
  // form-field type contract below.
  if (!hasFieldContract) return 1;
  const expected = field.value || {};
  const expectedTag = String(field.tag || '').toLowerCase();
  const expectedType = String(field.type || '').toLowerCase();
  const roles = expectedRoles(field);
  const actualRole = info.role;
  const actualType = info.type;
  const customTag = /^(mat-select|p-dropdown|ng-select|nz-select)$/.test(info.tag);
  let score = 1;

  if (expected.kind === 'checked') {
    if (!((info.tag === 'input' && actualType === 'checkbox') || ['checkbox', 'switch'].includes(actualRole))) return -Infinity;
  } else if (expected.kind === 'radio') {
    if (!((info.tag === 'input' && actualType === 'radio') || actualRole === 'radio')) return -Infinity;
  } else if (expected.kind === 'select' && info.tag !== 'select' && !['combobox', 'listbox'].includes(actualRole)) {
    return -Infinity;
  } else if (expected.kind === 'custom-select' && !customTag && !['combobox', 'listbox'].includes(actualRole) &&
      !(info.tag === 'select' || /(^|\s)(ant-select|select2-container)(\s|$)/.test(info.className || ''))) {
    return -Infinity;
  } else if (!['checked', 'radio', 'select', 'custom-select', 'file'].includes(expected.kind)) {
    const isTextControl = ['input', 'textarea'].includes(info.tag) || info.contentEditable || ['textbox', 'spinbutton'].includes(actualRole);
    if (!isTextControl) return -Infinity;
    if (expectedTag === 'textarea' && info.tag !== 'textarea') return -Infinity;
  }

  const expectedName = String(field.name || '');
  if (expectedName && info.name && expectedName !== info.name) return -Infinity;
  if (expectedName && expectedName === info.name) score += 120;

  if (expectedTag && expectedTag === info.tag) score += 25;
  if (expectedType && expectedType === (actualType || info.tag)) score += 25;
  if (roles.includes(actualRole)) score += 75;

  const expectedId = String(field.dom_id || field.id || '');
  if (expectedId && expectedId === info.id) score += 90;

  const expectedLabel = cleanText(field.label).toLowerCase();
  const actualLabel = cleanText(info.label).toLowerCase();
  if (expectedLabel && actualLabel) {
    if (expectedLabel === actualLabel) score += 80;
    else if (actualLabel.includes(expectedLabel) || expectedLabel.includes(actualLabel)) score += 30;
    else if (!expectedName && !roles.length) return -Infinity;
  }

  const expectedChoice = expected && expected.value != null ? cleanText(expected.value) : '';
  const actualChoice = cleanText(info.semanticValue);
  if (['checked', 'radio'].includes(expected.kind) && expectedChoice && expectedChoice !== 'on' && actualChoice) {
    if (expectedChoice.toLowerCase() === actualChoice.toLowerCase()) score += 100;
    else return -Infinity;
  }
  return score;
}

// Ambiguous semantic matches fail closed. A positional/direct selector that
// resolves to one compatible element remains deterministic.
async function firstVisible(locator, field) {
  const count = Math.min(await locator.count(), 30);
  let best = null;
  let bestScore = -Infinity;
  let tied = false;
  for (let i = 0; i < count; i++) {
    const candidate = locator.nth(i);
    if (!await candidate.isVisible().catch(() => false)) continue;
    const score = candidateScore(await candidateInfo(candidate), field);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
      tied = false;
    } else if (score === bestScore && score > -Infinity) {
      tied = true;
    }
  }
  return best && !tied ? best : null;
}

function attrValue(value) {
  return String(value == null ? '' : value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function fallbackSelectors(field) {
  if (!field) return [];
  const tag = field.tag || (field.type ? 'input' : '');
  const selectors = [];
  if (field.dom_id || field.id) selectors.push(`[id="${attrValue(field.dom_id || field.id)}"]`);
  if (field.name) {
    let selector = `${tag || ''}[name="${attrValue(field.name)}"]`;
    if (field.type && tag === 'input') selector += `[type="${attrValue(field.type)}"]`;
    const choiceValue = field.value && field.value.value;
    if (choiceValue != null && ['radio', 'checkbox'].includes(field.type)) selector += `[value="${attrValue(choiceValue)}"]`;
    selectors.push(selector);
  }
  const ariaLabel = field.ariaLabel || field.aria_label || '';
  if (ariaLabel) selectors.push(`${tag || ''}[aria-label="${attrValue(ariaLabel)}"]`);
  return selectors;
}
async function resolveInRoot(root, selectors, field, maxAttempts = 5) {
  const candidates = [...(selectors || []), ...fallbackSelectors(field)];
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    for (const sel of [...new Set(candidates)]) {
    try {
      const match = await firstVisible(root.locator(sel), field);
      if (match) return match;
    } catch (_) {
      /* malformed selector — try the next candidate */
    }
    }
    if (attempt < maxAttempts - 1) await sleep(120);
  }
  return null;
}

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizedPath(value) {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname.replace(/\/+$/, '') || '/'}`;
  } catch (_) {
    return String(value || '');
  }
}

function runtimeFramePath(frame) {
  const parts = [];
  let current = frame;
  while (current) {
    let parent = null;
    try { parent = current.parentFrame(); } catch (_) {}
    if (!parent) break;
    let index = -1;
    try { index = parent.childFrames().indexOf(current); } catch (_) {}
    parts.unshift(index);
    current = parent;
  }
  return parts.join('.');
}

function isAuxiliaryFrame(value) {
  try {
    const url = new URL(String(value || ''));
    const host = url.hostname.toLowerCase();
    const path = url.pathname.toLowerCase();
    return (
      ((host === 'www.google.com' || host.endsWith('.google.com')) && path.includes('/recaptcha/')) ||
      host === 'www.recaptcha.net' || host.endsWith('.recaptcha.net') ||
      host === 'hcaptcha.com' || host.endsWith('.hcaptcha.com') ||
      host === 'challenges.cloudflare.com' ||
      path.includes('/cdn-cgi/challenge-platform/')
    );
  } catch (_) {
    return false;
  }
}

function candidateRoots(page, field) {
  if (!page || typeof page.frames !== 'function') return [page];
  const frames = page.frames().filter((frame) => !isAuxiliaryFrame(frame.url()));
  const expected = field && field.metadata && field.metadata.frame;
  if (!expected) return frames;
  const mainFrame = page.mainFrame();
  const score = (frame) => {
    let value = 0;
    const isMain = frame === mainFrame;
    if (!!expected.main === isMain) value += 100;
    if (expected.path && expected.path === (isMain ? 'main' : runtimeFramePath(frame))) value += 80;
    if (expected.name && expected.name === frame.name()) value += 70;
    if (expected.url && normalizedPath(expected.url) === normalizedPath(frame.url())) value += 60;
    try {
      if (expected.url && new URL(expected.url).origin === new URL(frame.url()).origin) value += 25;
    } catch (_) {}
    return value;
  };
  return frames.slice().sort((a, b) => score(b) - score(a));
}

function scrollFrameRoot(page, descriptor) {
  if (!page || typeof page.frames !== 'function' || typeof page.mainFrame !== 'function') return page;
  const expected = descriptor && descriptor.metadata && descriptor.metadata.frame;
  const mainFrame = page.mainFrame();
  if (!expected || expected.main !== false) return mainFrame;
  const frames = page.frames().filter((frame) => frame !== mainFrame && !isAuxiliaryFrame(frame.url()));
  const ranked = frames.map((frame) => {
    const runtimeName = frame.name();
    const runtimeUrl = frame.url();
    if (expected.name && runtimeName && expected.name !== runtimeName) return { frame, score: -Infinity };
    if (expected.url && runtimeUrl && normalizedPath(runtimeUrl) !== normalizedPath(expected.url)) return { frame, score: -Infinity };
    let score = 0;
    if (expected.path && runtimeFramePath(frame) === expected.path) score += 40;
    if (expected.name && runtimeName === expected.name) score += 100;
    if (expected.url && normalizedPath(runtimeUrl) === normalizedPath(expected.url)) score += 80;
    return { frame, score };
  }).filter((item) => item.score > -Infinity).sort((a, b) => b.score - a.score);
  if (ranked.length && ranked[0].score > 0 && (ranked.length === 1 || ranked[0].score > ranked[1].score)) return ranked[0].frame;
  return !expected.path && !expected.name && !expected.url && frames.length === 1 ? frames[0] : null;
}

function questionText(field) {
  const metadata = field && field.metadata || {};
  return cleanText(
    metadata.questionText || metadata.question || metadata.groupLabel || metadata.legend ||
    field && (field.questionText || field.question || field.group_label) || ''
  );
}

function questionScopes(root, field) {
  const question = questionText(field);
  if (!question || typeof root.getByText !== 'function') return [];
  const questionNode = root.getByText(question, { exact: true });
  return [
    questionNode.locator('xpath=ancestor::*[@role="listitem"][1]'),
    questionNode.locator('xpath=ancestor::fieldset[1]'),
    questionNode.locator('xpath=ancestor::*[@data-question-id][1]'),
    questionNode.locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " Qr7Oae ")][1]'),
  ];
}

function appendSemanticLocators(locators, scope, field, scoped) {
  const label = cleanText(field.label);
  const roles = expectedRoles(field);
  if (label && typeof scope.getByLabel === 'function') {
    locators.push(scope.getByLabel(label, { exact: true }));
    locators.push(scope.getByLabel(new RegExp(`^\\s*${escapeRegExp(label)}\\s*\\*?\\s*$`, 'i')));
  }
  if (typeof scope.getByRole === 'function') {
    for (const role of roles) {
      if (label) {
        locators.push(scope.getByRole(role, { name: label, exact: true }));
        locators.push(scope.getByRole(role, { name: new RegExp(`^\\s*${escapeRegExp(label)}\\s*$`, 'i') }));
      }
      if (scoped) locators.push(scope.getByRole(role));
    }
  }
  if (label && typeof scope.getByPlaceholder === 'function') {
    locators.push(scope.getByPlaceholder(label, { exact: true }));
  }
  if (field.action && label && typeof scope.getByText === 'function') {
    locators.push(scope.getByText(label, { exact: true }));
  }
}

function semanticLocators(root, field) {
  if (!root || !field) return [];
  const locators = [];
  for (const scope of questionScopes(root, field)) appendSemanticLocators(locators, scope, field, true);
  appendSemanticLocators(locators, root, field, false);
  return locators;
}

async function resolveTarget(page, selectors, field, maxAttempts = 5) {
  return resolveTargetInRoots(candidateRoots(page, field), selectors, field, maxAttempts);
}

async function resolveTargetInRoots(roots, selectors, field, maxAttempts = 5) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    for (const root of roots) {
      const direct = await resolveInRoot(root, selectors, field, 1);
      if (direct) return { loc: direct, root };
      for (const locator of semanticLocators(root, field)) {
        const semantic = await firstVisible(locator, field).catch(() => null);
        if (semantic) return { loc: semantic, root };
      }
    }
    if (attempt < maxAttempts - 1) await sleep(140);
  }
  return null;
}

async function resolve(page, selectors, field, maxAttempts) {
  const match = await resolveTarget(page, selectors, field, maxAttempts);
  return match && match.loc;
}

function inferredEventRole(ev) {
  const explicit = cleanText(ev && ev.role).toLowerCase();
  if (explicit) return explicit;
  const tag = String(ev && ev.tag || '').toLowerCase();
  const type = String(ev && ev.type || '').toLowerCase();
  if (tag === 'button') return 'button';
  if (tag === 'a' && ev && ev.href) return 'link';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'select') return ev && ev.multiple ? 'listbox' : 'combobox';
  if (tag === 'input' && type === 'checkbox') return 'checkbox';
  if (tag === 'input' && type === 'radio') return 'radio';
  if (tag === 'input' && type === 'range') return 'slider';
  if (tag === 'input' && type === 'number') return 'spinbutton';
  if (tag === 'input' && ['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
  if (tag === 'input' && type !== 'hidden') return 'textbox';
  if (ev && ev.kind === 'click') return 'button';
  return '';
}

function eventFieldValue(ev) {
  if (!ev) return null;
  if (ev.kind === 'input' || ev.kind === 'text-op') {
    return { kind: 'text', value: ev.value == null ? '' : String(ev.value), contentEditable: !!ev.contentEditable };
  }
  if (ev.kind === 'select') {
    return {
      kind: 'select',
      value: ev.value,
      label: ev.label || '',
      multiple: !!ev.multiple || Array.isArray(ev.value),
    };
  }
  if (ev.kind === 'check') {
    const radio = String(ev.type || '').toLowerCase() === 'radio' || inferredEventRole(ev) === 'radio';
    return {
      kind: radio ? 'radio' : 'checked',
      checked: !!ev.checked,
      value: ev.value == null ? 'on' : String(ev.value),
      group: radio ? String(ev.name || '') : undefined,
    };
  }
  return null;
}

function historyEventDescriptor(ev, action) {
  ev = ev || {};
  const capturedField = ev.checkpointField || ev.field;
  const recordedField = recordedFieldMatchesEvent(capturedField, ev, action) ? capturedField : null;
  if (recordedField) {
    return {
      ...recordedField,
      tag: recordedField.tag || ev.tag || '',
      type: recordedField.type || ev.type || '',
      name: recordedField.name || ev.name || '',
      id: recordedField.id || ev.id || '',
      dom_id: recordedField.dom_id || recordedField.id || ev.id || '',
      ariaLabel: recordedField.ariaLabel || recordedField.aria_label || ev.ariaLabel || '',
      label: recordedField.label || ev.ariaLabel || '',
      href: ev.href || '',
      metadata: {
        ...(recordedField.metadata || {}),
        role: recordedField.metadata && recordedField.metadata.role || inferredEventRole(ev),
        frame: ev.frame || (recordedField.metadata && recordedField.metadata.frame),
      },
    };
  }

  const value = eventFieldValue(ev);
  const tag = String(ev.tag || '').toLowerCase();
  const formControl = !!value || ['input', 'textarea', 'select'].includes(tag) ||
    ['textbox', 'spinbutton', 'combobox', 'listbox', 'checkbox', 'radio', 'switch'].includes(inferredEventRole(ev));
  return {
    action: !!action && !formControl,
    tag: tag,
    type: ev.type || '',
    name: ev.name || '',
    id: ev.id || '',
    dom_id: ev.id || '',
    ariaLabel: ev.ariaLabel || '',
    label: ev.ariaLabel || (!formControl ? ev.text || '' : ''),
    href: ev.href || '',
    value: value || undefined,
    metadata: { role: inferredEventRole(ev), frame: ev.frame },
  };
}

function recordedFieldMatchesEvent(field, ev, action) {
  if (!field) return false;
  const eventRole = inferredEventRole(ev);
  const fieldRole = String(field.metadata && field.metadata.role || '').toLowerCase();
  const commandRoles = new Set(['button', 'link', 'menuitem', 'tab']);
  if (action && commandRoles.has(eventRole)) return false;
  if (eventRole && fieldRole && !actionRolesCompatible(eventRole, fieldRole)) return false;
  const eventSelectors = new Set(ev.selectors || []);
  const selectorMatch = (field.selectors || []).some((selector) => eventSelectors.has(selector));
  const nameMatch = !!(ev.name && field.name && ev.name === field.name);
  const idMatch = !!(ev.id && (field.id || field.dom_id) && ev.id === (field.id || field.dom_id));
  const eventLabel = cleanText(ev.ariaLabel).toLowerCase();
  const fieldLabels = [field.label, field.ariaLabel, field.aria_label,
    field.metadata && field.metadata.controlLabel, field.metadata && field.metadata.questionLabel]
    .map((value) => cleanText(value).toLowerCase())
    .filter(Boolean);
  const labelMatch = !!(eventLabel && fieldLabels.includes(eventLabel));
  if (ev.kind === 'click') return selectorMatch || nameMatch || idMatch || (!!eventRole && eventRole === fieldRole && labelMatch);
  return true;
}

function historyReplayError(kind, reason) {
  return new Error(`history ${kind} replay failed: ${reason}`);
}

function isStructuralClick(event) {
  if (!event || event.kind !== 'click' || event.isSubmit || event.hasPopup) return false;
  const tag = String(event.tag || '').toLowerCase();
  const role = cleanText(event.role).toLowerCase();
  return ['div', 'span', 'li', 'p', 'section', 'article'].includes(tag) &&
    (!role || role === 'none' || role === 'presentation');
}

async function clickHitState(loc) {
  return loc.evaluate((element) => {
    if (!element || !element.isConnected) return { eligible: false, blocked: false };
    var style = getComputedStyle(element);
    var rect = element.getBoundingClientRect();
    var eligible = style.display !== 'none' && style.visibility !== 'hidden' &&
      Number(style.opacity || 1) !== 0 && rect.width > 0 && rect.height > 0;
    if (!eligible) return { eligible: false, blocked: false };
    var x = Math.min(Math.max(rect.left + rect.width / 2, 0), Math.max(0, innerWidth - 1));
    var y = Math.min(Math.max(rect.top + rect.height / 2, 0), Math.max(0, innerHeight - 1));
    var hit = element.ownerDocument.elementFromPoint(x, y);
    return {
      eligible: true,
      blocked: !!(hit && hit !== element && !element.contains(hit)),
    };
  }).catch(() => ({ eligible: false, blocked: false }));
}

async function activateStructuralClick(loc) {
  return loc.evaluate((element) => {
    if (!element || !element.isConnected || typeof element.click !== 'function') return false;
    var style = getComputedStyle(element);
    var rect = element.getBoundingClientRect();
    if (style.display === 'none' || style.visibility === 'hidden' ||
        Number(style.opacity || 1) === 0 || rect.width <= 0 || rect.height <= 0) return false;
    element.click();
    return true;
  }).catch(() => false);
}

function clickFailureReason(error) {
  const message = String(error && error.message || error).toLowerCase();
  if (message.includes('intercepts pointer events')) return 'target is covered by another element';
  if (message.includes('not visible')) return 'target is not visible';
  if (message.includes('not stable')) return 'target did not become stable';
  if (message.includes('not enabled') || message.includes('disabled')) return 'target is disabled';
  if (message.includes('outside of the viewport')) return 'target is outside the viewport';
  if (message.includes('detached')) return 'target was replaced while clicking';
  if (message.includes('timeout')) return `target did not become clickable within ${ACTION_TIMEOUT}ms`;
  return 'target could not be clicked';
}

async function verifyHistoryEventValue(loc, descriptor, kind) {
  const expected = descriptor && descriptor.value;
  if (!expected) return null;
  const deadline = Date.now() + 600;
  let stablePasses = 0;
  let actual = null;
  while (Date.now() < deadline) {
    actual = await readRecordedField(loc, expected);
    if (compareFieldValue(expected, actual)) {
      stablePasses++;
      if (stablePasses >= 3) return actual;
    } else {
      stablePasses = 0;
    }
    await sleep(HISTORY_STABILITY_POLL_MS);
  }
  throw historyReplayError(kind, 'target state did not remain stable');
}

function replayAttempts(settings, fallback) {
  const configured = Number(settings && settings.resolveAttempts);
  return Number.isFinite(configured) && configured > 0 ? Math.min(Math.floor(configured), 60) : fallback;
}

function rememberReplayTarget(page, locator, descriptor) {
  if (page && locator) lastReplayTargetByPage.set(page, { locator, descriptor });
}

function resetReplayContinuity(page) {
  if (page) lastReplayTargetByPage.delete(page);
}

function strongIdentityScore(info, descriptor) {
  if (!info || !descriptor) return -Infinity;
  const expectedRole = inferredEventRole(descriptor);
  const expectedTag = String(descriptor.tag || '').toLowerCase();
  const expectedType = String(descriptor.type || '').toLowerCase();
  if (expectedRole && info.role && !actionRolesCompatible(expectedRole, info.role)) return -Infinity;
  if (expectedTag && info.tag && expectedTag !== info.tag &&
      !(expectedRole && actionRolesCompatible(expectedRole, info.role))) return -Infinity;
  if (expectedType && info.type && expectedType !== info.type) return -Infinity;

  let score = 0;
  const expectedName = cleanText(descriptor.name).toLowerCase();
  const expectedId = cleanText(descriptor.dom_id || descriptor.id).toLowerCase();
  const expectedLabel = cleanText(descriptor.ariaLabel || descriptor.label).toLowerCase();
  const expectedText = cleanText(descriptor.text).toLowerCase();
  const actualLabel = cleanText(info.label).toLowerCase();
  const actualText = cleanText(info.text).toLowerCase();
  if (expectedName && info.name) {
    if (expectedName !== cleanText(info.name).toLowerCase()) return -Infinity;
    score += 140;
  }
  if (expectedLabel && actualLabel) {
    if (expectedLabel === actualLabel) score += 140;
    else if (actualLabel.includes(expectedLabel) || expectedLabel.includes(actualLabel)) score += 70;
    else return -Infinity;
  }
  if (expectedId && info.id && expectedId === cleanText(info.id).toLowerCase()) score += 90;
  if (expectedText && actualText && expectedText === actualText) score += 100;
  if (descriptor.href && info.href && normalizedPath(descriptor.href) === normalizedPath(info.href)) score += 100;
  if (expectedRole && actionRolesCompatible(expectedRole, info.role)) score += 30;
  if (expectedTag && expectedTag === info.tag) score += 15;
  return score >= 80 ? score : -Infinity;
}

function sameFrameContract(left, right) {
  const a = left && left.metadata && left.metadata.frame;
  const b = right && right.metadata && right.metadata.frame;
  if (!a || !b || !!a.main !== !!b.main) return false;
  if (a.main) return true;
  let matched = false;
  if (a.path && b.path) {
    if (a.path !== b.path) return false;
    matched = true;
  }
  if (a.name && b.name) {
    if (a.name !== b.name) return false;
    matched = true;
  }
  if (a.url && b.url) {
    if (normalizedPath(a.url) !== normalizedPath(b.url)) return false;
    matched = true;
  }
  return matched;
}

function strictKeyRoots(page, descriptor) {
  if (!page || typeof page.mainFrame !== 'function') return [page];
  const expected = descriptor && descriptor.metadata && descriptor.metadata.frame;
  if (!expected || expected.main !== false) return [page.mainFrame()];
  const root = scrollFrameRoot(page, descriptor);
  return root ? [root] : [];
}

async function focusedKeyTarget(roots, descriptor) {
  for (const root of roots) {
    const focused = await firstVisible(root.locator(':focus'), descriptor).catch(() => null);
    if (!focused) continue;
    if (strongIdentityScore(await candidateInfo(focused), descriptor) > -Infinity) return focused;
  }
  return null;
}

async function compatibleKeyTarget(page, descriptor, attempts) {
  const roots = strictKeyRoots(page, descriptor);
  if (!roots.length) return { loc: null, roots };
  const direct = await resolveTargetInRoots(roots, descriptor.selectors, descriptor, attempts);
  if (direct) return { loc: direct.loc, roots };

  const remembered = lastReplayTargetByPage.get(page);
  if (remembered && sameFrameContract(remembered.descriptor, descriptor) &&
      await remembered.locator.isVisible().catch(() => false)) {
    const score = strongIdentityScore(await candidateInfo(remembered.locator), descriptor);
    if (score > -Infinity) return { loc: remembered.locator, roots };
  }

  return { loc: await focusedKeyTarget(roots, descriptor), roots };
}

function isFocusNavigationKey(ev) {
  return ev && (ev.keyMode === 'focus-traversal' || ev.keyMode === 'focus-navigation' || ev.key === 'Tab');
}

async function popupCount(roots) {
  let count = 0;
  for (const root of roots) {
    count += await root.evaluate(() => {
      const nodes = document.querySelectorAll(
        '[role="dialog"], [role="listbox"], [role="menu"], [role="tree"], [aria-modal="true"]'
      );
      let visible = 0;
      for (const node of nodes) {
        const style = getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        if (!node.hidden && style.display !== 'none' && style.visibility !== 'hidden' &&
            Number(style.opacity || 1) !== 0 && rect.width > 0 && rect.height > 0) visible++;
      }
      return visible;
    }).catch(() => 0);
  }
  return count;
}

function keyOutcomeDescriptor(identity, event) {
  if (!identity) return null;
  return {
    ...identity,
    action: true,
    label: identity.ariaLabel || identity.label || '',
    metadata: { role: inferredEventRole(identity), frame: event.frame },
  };
}

async function verifyKeyOutcome(page, event, roots) {
  const outcome = event && event.keyOutcome;
  if (!outcome) return;
  const focusAfter = keyOutcomeDescriptor(outcome.focusAfter, event);
  if (event.key === 'Tab' && focusAfter) {
    const deadline = Date.now() + 1600;
    while (Date.now() < deadline) {
      if (focusAfter.documentFocus) {
        const documentFocused = await roots[0].evaluate(() => {
          const active = document.activeElement;
          return active === document.body || active === document.documentElement;
        }).catch(() => false);
        if (documentFocused) return;
      } else if (await focusedKeyTarget(roots, focusAfter)) {
        return;
      }
      await sleep(60);
    }
    throw historyReplayError('key', 'recorded focus outcome did not occur');
  }

  const beforeUi = outcome.uiBefore || event.uiBefore || {};
  const afterUi = outcome.uiAfter || {};
  const beforePopups = Number(beforeUi.popupCount);
  const afterPopups = Number(afterUi.popupCount);
  if (Number.isFinite(beforePopups) && Number.isFinite(afterPopups) && beforePopups > afterPopups) {
    const deadline = Date.now() + 1600;
    while (Date.now() < deadline) {
      if (await popupCount(roots) <= afterPopups) return;
      await sleep(60);
    }
    throw historyReplayError('key', 'recorded popup dismissal did not occur');
  }
}

async function replayEvent(page, ev, settings) {
  settings = settings || {};
  const actionAttempts = replayAttempts(settings, 30);
  const fieldAttempts = replayAttempts(settings, 30);

  if (ev.kind === 'key' && isClipboardShortcutEvent(ev)) {
    return { ok: true, how: 'clipboard-value-is-recorded-on-destination-field' };
  }

  switch (ev.kind) {
    case 'click': {
      const descriptor = historyEventDescriptor(ev, true);
      const loc = await resolve(page, ev.selectors, descriptor, actionAttempts);
      if (!loc) return { ok: false, reason: 'not-found' };
      await loc.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
      const structural = isStructuralClick(ev);
      const hitState = structural ? await clickHitState(loc) : { eligible: false, blocked: false };
      if (structural && hitState.eligible && hitState.blocked) {
        if (!await activateStructuralClick(loc)) {
          throw historyReplayError('click', 'covered structural target could not be activated');
        }
        rememberReplayTarget(page, loc, descriptor);
        return { ok: true, how: 'covered-structural-target' };
      }
      try {
        await loc.click({ timeout: ACTION_TIMEOUT });
      } catch (error) {
        if (!structural || !await activateStructuralClick(loc)) {
          throw historyReplayError('click', clickFailureReason(error));
        }
        rememberReplayTarget(page, loc, descriptor);
        return { ok: true, how: 'structural-dom-activation' };
      }
      rememberReplayTarget(page, loc, descriptor);
      return { ok: true, how: 'semantic-target' };
    }

    case 'input': {
      if (ev.isPassword && settings.skipPassword) return { ok: false, reason: 'skip-password' };
      if (!settings.syncFullFieldValues) return { ok: false, reason: 'full-value-sync-disabled' };
      const descriptor = historyEventDescriptor(ev, false);
      const loc = await resolve(page, ev.selectors, descriptor, fieldAttempts);
      if (!loc) return { ok: false, reason: 'not-found' };
      await setTextField(loc, descriptor.value.value, !!descriptor.value.contentEditable);
      const current = await resolve(page, descriptor.selectors, descriptor, fieldAttempts) || loc;
      await verifyHistoryEventValue(current, descriptor, 'input');
      rememberReplayTarget(page, current, descriptor);
      return { ok: true, how: 'exact-value', verified: true };
    }

    case 'text-op': {
      if (ev.isPassword && settings.skipPassword) return { ok: false, reason: 'skip-password' };
      const descriptor = historyEventDescriptor(ev, false);
      const loc = await resolve(page, ev.selectors, descriptor, fieldAttempts);
      if (!loc) return { ok: false, reason: 'not-found' };
      const result = await applyTextOperation(page, loc, ev);
      if (!result.ok) throw historyReplayError('text-op', result.reason || 'operation was not applied');
      let current = await resolve(page, descriptor.selectors, descriptor, fieldAttempts) || loc;
      try {
        await verifyHistoryEventValue(current, descriptor, 'text-op');
      } catch (error) {
        if (!settings.syncFullFieldValues) throw error;
        current = await resolve(page, descriptor.selectors, descriptor, fieldAttempts);
        if (!current) throw error;
        await setTextField(current, descriptor.value.value, !!descriptor.value.contentEditable);
        current = await resolve(page, descriptor.selectors, descriptor, fieldAttempts) || current;
        await verifyHistoryEventValue(current, descriptor, 'text-op');
        rememberReplayTarget(page, current, descriptor);
        return { ok: true, how: 'exact-value-repair', verified: true };
      }
      rememberReplayTarget(page, current, descriptor);
      return { ...result, verified: true };
    }

    case 'select': {
      const descriptor = historyEventDescriptor(ev, false);
      const loc = await resolve(page, ev.selectors, descriptor, fieldAttempts);
      if (!loc) return { ok: false, reason: 'not-found' };
      const info = await candidateInfo(loc);
      if (!info || info.tag !== 'select') throw historyReplayError('select', 'resolved target is not a native select');
      await setNativeSelect(loc, descriptor.value);
      await verifyHistoryEventValue(loc, descriptor, 'select');
      rememberReplayTarget(page, loc, descriptor);
      return { ok: true, how: 'exact-option', verified: true };
    }

    case 'check': {
      const descriptor = historyEventDescriptor(ev, false);
      const loc = await resolve(page, ev.selectors, descriptor, fieldAttempts);
      if (!loc) return { ok: false, reason: 'not-found' };
      const expected = descriptor.value;
      const info = await candidateInfo(loc);
      const nativeCheckbox = info && info.tag === 'input' && info.type === 'checkbox';
      const nativeRadio = info && info.tag === 'input' && info.type === 'radio';
      if (nativeCheckbox) {
        await loc.setChecked(!!expected.checked, { timeout: ACTION_TIMEOUT });
      } else if (nativeRadio) {
        if (expected.checked) await loc.setChecked(true, { timeout: ACTION_TIMEOUT });
      } else if (['checkbox', 'switch', 'radio'].includes(info && info.role)) {
        await setAriaChecked(loc, expected);
      } else {
        throw historyReplayError('check', 'resolved target is not a checkable control');
      }
      await verifyHistoryEventValue(loc, descriptor, 'check');
      rememberReplayTarget(page, loc, descriptor);
      return { ok: true, how: 'exact-checked-state', verified: true };
    }

    case 'key': {
      if (!ev.key) throw historyReplayError('key', 'recorded key is empty');
      const descriptor = historyEventDescriptor(ev, true);
      descriptor.selectors = (ev.selectors || []).slice();
      const focusNavigation = isFocusNavigationKey(ev);
      const dismiss = ev.keyMode === 'dismiss' || ev.key === 'Escape';
      const match = await compatibleKeyTarget(
        page,
        descriptor,
        focusNavigation || dismiss ? Math.min(actionAttempts, 6) : actionAttempts
      );
      const loc = match.loc;
      let verifiedGlobalDismiss = false;
      if (!loc && dismiss) {
        const beforeUi = ev.keyOutcome && ev.keyOutcome.uiBefore || ev.uiBefore || {};
        const afterUi = ev.keyOutcome && ev.keyOutcome.uiAfter || {};
        const beforePopups = Number(beforeUi.popupCount);
        const afterPopups = Number(afterUi.popupCount);
        verifiedGlobalDismiss = Number.isFinite(beforePopups) && Number.isFinite(afterPopups) &&
          beforePopups > afterPopups && await popupCount(match.roots) > afterPopups;
      }
      if (!loc && !verifiedGlobalDismiss) return { ok: false, reason: 'not-found' };
      if (loc) {
        const alreadyFocused = await loc.evaluate((element) => {
          const active = element.ownerDocument.activeElement;
          return active === element || (element.contains && element.contains(active));
        }).catch(() => false);
        if (!alreadyFocused) await loc.focus({ timeout: ACTION_TIMEOUT });
      }
      const mods = [];
      if (ev.ctrl) mods.push('Control');
      if (ev.meta) mods.push('Meta');
      if (ev.alt) mods.push('Alt');
      if (ev.shift) mods.push('Shift');
      const combo = mods.concat([ev.key]).join('+');
      await ownerPage(page).keyboard.press(combo);
      await verifyKeyOutcome(page, ev, match.roots);
      if (loc) rememberReplayTarget(page, loc, descriptor);
      return { ok: true, how: loc ? 'verified-focused-key' : 'verified-global-dismiss-key' };
    }

    case 'scroll': {
      const descriptor = historyEventDescriptor(ev, false);
      const x = Number(ev.x) || 0;
      const y = Number(ev.y) || 0;
      const selectors = (ev.selectors || []).filter(Boolean);
      if (selectors.length) {
        const loc = await resolve(page, selectors, descriptor, replayAttempts(settings, 10));
        if (loc) {
          try {
            let actual = null;
            for (let attempt = 0; attempt < 3; attempt++) {
              actual = await loc.evaluate(async (el, position) => {
                function target(value, max, recordedMax, progress, edge) {
                  if (edge) return max;
                  var layoutChanged = Number.isFinite(recordedMax) && recordedMax > 0 &&
                    Math.abs(max - recordedMax) > Math.max(80, recordedMax * 0.2);
                  if (layoutChanged && Number.isFinite(progress)) return Math.min(Math.max(progress, 0), 1) * max;
                  return Math.min(Math.max(value, 0), max);
                }
                var maxX = Math.max(0, el.scrollWidth - el.clientWidth);
                var maxY = Math.max(0, el.scrollHeight - el.clientHeight);
                var expectedX = target(position.x, maxX, position.maxX, position.progressX, position.atRight);
                var expectedY = target(position.y, maxY, position.maxY, position.progressY, position.atBottom);
                el.scrollLeft = expectedX;
                el.scrollTop = expectedY;
                await new Promise(function (resolve) {
                  requestAnimationFrame(function () { requestAnimationFrame(resolve); });
                });
                return {
                  x: el.scrollLeft,
                  y: el.scrollTop,
                  expectedX: expectedX,
                  expectedY: expectedY,
                  clamped: expectedX !== position.x || expectedY !== position.y,
                };
              }, {
                x, y,
                maxX: Number(ev.maxX), maxY: Number(ev.maxY),
                progressX: Number(ev.progressX), progressY: Number(ev.progressY),
                atRight: !!ev.atRight, atBottom: !!ev.atBottom,
              });
              if (Math.abs(actual.x - actual.expectedX) <= 2 && Math.abs(actual.y - actual.expectedY) <= 2) break;
              await sleep(60);
            }
            return {
              ok: true,
              how: 'element-position-best-effort',
              clamped: actual.clamped || Math.abs(actual.x - actual.expectedX) > 2 || Math.abs(actual.y - actual.expectedY) > 2,
            };
          } catch (_) {
            return { ok: true, skipped: true, reason: 'recorded scroll element became unavailable' };
          }
        }
        if (ev.scope === 'element') return { ok: true, skipped: true, reason: 'recorded scroll element is unavailable' };
      }

      const root = scrollFrameRoot(page, descriptor);
      if (!root) return { ok: true, skipped: true, reason: 'recorded scroll frame is unavailable' };
      let actual = null;
      let stableRangePasses = 0;
      let previousRange = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          actual = await root.evaluate(async (position) => {
          function target(value, max, recordedMax, progress, edge) {
            if (edge) return max;
            var layoutChanged = Number.isFinite(recordedMax) && recordedMax > 0 &&
              Math.abs(max - recordedMax) > Math.max(80, recordedMax * 0.2);
            if (layoutChanged && Number.isFinite(progress)) return Math.min(Math.max(progress, 0), 1) * max;
            return Math.min(Math.max(value, 0), max);
          }
          var scroller = document.scrollingElement || document.documentElement || document.body;
          var maxX = Math.max(0, (scroller ? scroller.scrollWidth : 0) - window.innerWidth);
          var maxY = Math.max(0, (scroller ? scroller.scrollHeight : 0) - window.innerHeight);
          var expectedX = target(position.x, maxX, position.maxX, position.progressX, position.atRight);
          var expectedY = target(position.y, maxY, position.maxY, position.progressY, position.atBottom);
          var previousBehavior = scroller && scroller.style ? scroller.style.scrollBehavior : '';
          if (scroller && scroller.style) scroller.style.scrollBehavior = 'auto';
          window.scrollTo(expectedX, expectedY);
          await new Promise(function (resolve) {
            requestAnimationFrame(function () { requestAnimationFrame(resolve); });
          });
          var result = {
            x: window.scrollX,
            y: window.scrollY,
            expectedX: expectedX,
            expectedY: expectedY,
            maxX: maxX,
            maxY: maxY,
            clamped: expectedX !== position.x || expectedY !== position.y,
          };
          if (scroller && scroller.style) scroller.style.scrollBehavior = previousBehavior;
          return result;
          }, {
            x, y,
            maxX: Number(ev.maxX), maxY: Number(ev.maxY),
            progressX: Number(ev.progressX), progressY: Number(ev.progressY),
            atRight: !!ev.atRight, atBottom: !!ev.atBottom,
          });
        } catch (_) {
          return { ok: true, skipped: true, reason: 'recorded scroll frame became unavailable' };
        }
        const range = `${actual.maxX}:${actual.maxY}`;
        stableRangePasses = range === previousRange ? stableRangePasses + 1 : 1;
        previousRange = range;
        const settled = Math.abs(actual.x - actual.expectedX) <= 2 && Math.abs(actual.y - actual.expectedY) <= 2;
        const rangeStable = !ev.atRight && !ev.atBottom || stableRangePasses >= 2;
        if (settled && rangeStable) break;
        await sleep(80);
      }
      return {
        ok: true,
        how: 'document-position-best-effort',
        clamped: actual.clamped || Math.abs(actual.x - actual.expectedX) > 2 || Math.abs(actual.y - actual.expectedY) > 2,
      };
    }

    default:
      return { ok: false, reason: 'unknown' };
  }
}
function normalizeValue(value) {
  if (Array.isArray(value)) return value.map((v) => String(v)).sort();
  if (value == null) return '';
  return String(value);
}

function valuesEqual(a, b) {
  const A = normalizeValue(a);
  const B = normalizeValue(b);
  if (Array.isArray(A) || Array.isArray(B)) return JSON.stringify(A) === JSON.stringify(B);
  return A === B;
}

async function readRecordedField(loc, expected) {
  return loc.evaluate((el, p) => {
    var tag = el.tagName.toLowerCase();
    var type = (el.getAttribute('type') || '').toLowerCase();
    var role = (el.getAttribute('role') || '').toLowerCase();
    if (tag === 'input' && type === 'checkbox') {
      return { kind: 'checked', checked: !!el.checked, value: el.value || 'on' };
    }
    if (tag === 'input' && type === 'radio') {
      return { kind: 'radio', checked: !!el.checked, value: el.value || 'on', group: el.name || '' };
    }
    if (role === 'checkbox' || role === 'switch' || (p.kind === 'checked' && tag !== 'input')) {
      return {
        kind: 'checked',
        checked: el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-pressed') === 'true',
        value: el.getAttribute('data-answer-value') || el.getAttribute('data-value') || el.getAttribute('aria-label') || 'on',
        role: role || 'checkbox',
      };
    }
    if (role === 'radio' || (p.kind === 'radio' && tag !== 'input')) {
      return {
        kind: 'radio',
        checked: el.getAttribute('aria-checked') === 'true',
        value: el.getAttribute('data-answer-value') || el.getAttribute('data-value') || el.getAttribute('aria-label') || 'on',
        group: el.getAttribute('name') || '',
      };
    }
    if (
      p.kind === 'custom-select' || role === 'combobox' || role === 'listbox' ||
      /^(mat-select|p-dropdown|ng-select|nz-select)$/.test(tag) ||
      (el.matches && el.matches('.ant-select, .select2-container'))
    ) {
      var input = tag === 'input' ? el : el.querySelector && el.querySelector('input:not([type="hidden"])');
      var active = el.getAttribute('aria-activedescendant');
      var activeNode = active && el.ownerDocument.getElementById(active);
      var selectedNode = activeNode || el.querySelector && el.querySelector(
        '[role="option"][aria-selected="true"], [data-value][aria-selected="true"], .is-selected, .selected'
      );
      var valueNode = el.querySelector && el.querySelector(
        '.mat-mdc-select-min-line, .mat-select-value-text, .p-dropdown-label, .ng-value-label, .ant-select-selection-item, .select2-selection__rendered, [data-selected-value], .MocG8c.LMgvRb'
      );
      var value = el.getAttribute('aria-valuetext') || el.getAttribute('data-selected-value') ||
        el.getAttribute('data-value') ||
        (selectedNode && (selectedNode.getAttribute('data-value') || selectedNode.getAttribute('aria-label') || selectedNode.innerText || selectedNode.textContent)) ||
        (input && input.value) || (valueNode && (valueNode.innerText || valueNode.textContent)) || el.textContent || '';
      return { kind: 'custom-select', value: String(value).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim() };
    }
    if (tag === 'select') {
      var values = Array.prototype.map.call(el.selectedOptions || [], function (o) { return o.value; });
      var labels = Array.prototype.map.call(el.selectedOptions || [], function (o) {
        return String(o.label || o.textContent || '').replace(/\s+/g, ' ').trim();
      });
      return {
        kind: 'select',
        value: el.multiple ? values : el.value,
        label: el.multiple ? labels : (labels[0] || ''),
        multiple: !!el.multiple,
      };
    }
    if (tag === 'textarea') return { kind: 'text', value: el.value || '' };
    if (el.isContentEditable) return { kind: 'text', value: el.innerText || '', contentEditable: true };
    if (tag === 'input') {
      if (type === 'file') {
        return {
          kind: 'file',
          files: Array.prototype.map.call(el.files || [], function (f) { return { name: f.name, size: f.size, type: f.type }; }),
          unsupported: true,
        };
      }
      return { kind: 'text', value: el.value || '' };
    }
    return { kind: p.kind || 'text', value: el.textContent || '' };
  }, expected || {});
}

function compareFieldValue(expected, actual) {
  expected = expected || {};
  actual = actual || {};
  if (expected.kind === 'checked') return !!expected.checked === !!actual.checked;
  if (expected.kind === 'radio') return !!expected.checked === !!actual.checked;
  if (expected.kind === 'select') {
    return valuesEqual(expected.value, actual.value) || (!!expected.label && valuesEqual(expected.label, actual.label));
  }
  if (expected.kind === 'custom-select') {
    const wanted = [expected.value, expected.label].filter((value) => value != null && cleanText(value));
    const observed = [actual.value, actual.label].filter((value) => value != null && cleanText(value));
    return wanted.some((value) => observed.some((candidate) => cleanText(value) === cleanText(candidate)));
  }
  if (expected.kind === 'file') {
    const expectedFiles = expected.files || [];
    const actualFiles = actual.files || [];
    if (!expectedFiles.length) return !actualFiles.length;
    return JSON.stringify(expectedFiles.map((f) => f.name || f).sort()) === JSON.stringify(actualFiles.map((f) => f.name || f).sort());
  }
  return valuesEqual(expected.value, actual.value);
}

async function setTextField(loc, value, contentEditable) {
  const handle = await loc.elementHandle({ timeout: ACTION_TIMEOUT }).catch(() => null);
  if (!handle) throw new Error('text target not found');
  if (contentEditable) {
    await handle.evaluate((el, text) => {
      el.focus();
      el.innerText = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
    await handle.dispose().catch(() => {});
    return;
  }
  const filled = await loc.fill(value, { timeout: ACTION_TIMEOUT }).then(() => true).catch(() => false);
  if (filled) {
    await handle.dispose().catch(() => {});
    return;
  }
  await handle.evaluate((el, text) => {
    var proto = Object.getPrototypeOf(el);
    var desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, text);
    else el.value = text;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: text }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
  await handle.dispose().catch(() => {});
}

function isClipboardShortcutEvent(event) {
  const key = String(event && event.key || '').toLowerCase();
  if ((event && (event.ctrl || event.meta)) && !event.alt && ['c', 'x', 'v', 'insert'].includes(key)) return true;
  return !!event && !event.ctrl && !event.meta && !event.alt && !!event.shift && ['insert', 'delete'].includes(key);
}

async function isWritableControl(loc) {
  return loc.evaluate((el) => {
    if (!el.isConnected) return false;
    if (el.disabled || el.readOnly) return false;
    if (el.getAttribute('aria-disabled') === 'true' || el.getAttribute('aria-readonly') === 'true') return false;
    return true;
  }).catch(() => false);
}

async function waitForReadyTarget(page, field, timeout = FIELD_READY_TIMEOUT) {
  const immutable = !!field.disabled || !!(field.metadata && field.metadata.readOnly);
  const deadline = Date.now() + timeout;
  let lastMatch = null;
  while (Date.now() < deadline) {
    const match = await resolveTarget(page, field.selectors, field, 1);
    if (match) {
      lastMatch = match;
      if (immutable || await isWritableControl(match.loc)) return match;
    }
    await sleep(120);
  }
  return immutable ? lastMatch : null;
}

async function setAriaChecked(loc, expected) {
  const desired = !!expected.checked;
  const before = await readRecordedField(loc, expected);
  if (!!before.checked === desired) return;
  if (expected.kind === 'radio' && !desired) return;
  await loc.click({ timeout: ACTION_TIMEOUT });
  const deadline = Date.now() + FIELD_VERIFY_TIMEOUT;
  while (Date.now() < deadline) {
    const current = await readRecordedField(loc, expected).catch(() => null);
    if (current && !!current.checked === desired) return;
    await sleep(80);
  }
  throw new Error('ARIA choice did not reach the recorded state');
}

async function setNativeSelect(loc, expected) {
  const wantedValues = Array.isArray(expected.value)
    ? expected.value.map(String)
    : [String(expected.value == null ? '' : expected.value)];
  const wantedLabels = (Array.isArray(expected.label) ? expected.label : [expected.label])
    .filter((label) => label != null)
    .map(cleanText);
  const deadline = Date.now() + FIELD_READY_TIMEOUT;
  while (Date.now() < deadline) {
    const options = await loc.locator('option').evaluateAll((nodes) => nodes.map((option) => ({
      value: String(option.value),
      label: String(option.label || option.textContent || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim(),
      disabled: !!option.disabled,
    }))).catch(() => []);
    if (wantedValues.every((value) => options.some((option) => !option.disabled && option.value === value))) {
      await loc.selectOption(expected.value, { timeout: ACTION_TIMEOUT });
      return;
    }
    if (wantedLabels.length && wantedLabels.every((label) => options.some((option) => !option.disabled && option.label === label))) {
      const labels = Array.isArray(expected.label)
        ? expected.label.map((label) => ({ label }))
        : { label: expected.label };
      await loc.selectOption(labels, { timeout: ACTION_TIMEOUT });
      return;
    }
    await sleep(120);
  }
  throw new Error('recorded dropdown option was not found');
}

async function waitForFieldValue(page, field, timeout = FIELD_VERIFY_TIMEOUT, stablePasses = 2) {
  const deadline = Date.now() + timeout;
  let stable = 0;
  let lastActual = null;
  while (Date.now() < deadline) {
    const match = await resolveTarget(page, field.selectors, field, 1);
    if (match) {
      lastActual = await readRecordedField(match.loc, field.value || {}).catch(() => null);
      if (lastActual && compareFieldValue(field.value || {}, lastActual)) {
        stable++;
        if (stable >= stablePasses) return { match, actual: lastActual };
      } else {
        stable = 0;
      }
    } else {
      stable = 0;
    }
    await sleep(120);
  }
  const error = new Error(
    `field mismatch: ${field.label || field.name || field.field_key || field.id}; expected ${valuePreview(field.value)}, got ${valuePreview(lastActual)}`
  );
  error.actual = lastActual;
  throw error;
}

async function applyRecordedField(page, field) {
  if (stalePostTransitionFields.has(field)) return { ok: true, skipped: true, reason: 'stale-post-transition-field' };
  const expected = field.value || {};
  const immutable = !!field.disabled || !!(field.metadata && field.metadata.readOnly);
  if (expected.kind === 'file' && (expected.files || []).length) {
    throw new Error(`file input cannot be replayed without a local path: ${field.label || field.name || field.id}`);
  }
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const match = await waitForReadyTarget(page, field, attempt === 0 ? FIELD_READY_TIMEOUT : 3000);
    if (!match) {
      lastError = new Error(`field not found or not enabled: ${field.label || field.name || field.field_key || field.id}`);
      continue;
    }
    const { loc, root } = match;
    await loc.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
    try {
      if (immutable) {
        const current = await readRecordedField(loc, expected);
        if (!compareFieldValue(expected, current)) {
          throw new Error(`read-only field differs: ${field.label || field.name || field.field_key || field.id}`);
        }
        return { ok: true, actual: current, immutable: true };
      }

      const info = await candidateInfo(loc);
      const nativeCheck = info && info.tag === 'input' && info.type === 'checkbox';
      const nativeRadio = info && info.tag === 'input' && info.type === 'radio';
      if (expected.kind === 'checked') {
        if (nativeCheck) await loc.setChecked(!!expected.checked, { timeout: ACTION_TIMEOUT });
        else await setAriaChecked(loc, expected);
      } else if (expected.kind === 'radio') {
        if (nativeRadio) {
          if (expected.checked) await loc.setChecked(true, { timeout: ACTION_TIMEOUT });
        } else {
          await setAriaChecked(loc, expected);
        }
      } else if (expected.kind === 'select') {
        if (info && info.tag === 'select') await setNativeSelect(loc, expected);
        else await setCustomSelect(page, root, loc, expected, field);
      } else if (expected.kind === 'custom-select') {
        if (info && info.tag === 'select') await setNativeSelect(loc, expected);
        else await setCustomSelect(page, root, loc, expected, field);
      } else if (expected.kind !== 'file') {
        await setTextField(loc, expected.value == null ? '' : String(expected.value), !!expected.contentEditable);
      }

      const verified = await waitForFieldValue(page, field);
      return { ok: true, actual: verified.actual };
    } catch (error) {
      lastError = error;
      if (attempt < 2) await sleep(180);
    }
  }
  throw lastError || new Error(`field could not be applied: ${field.label || field.name || field.field_key || field.id}`);
}

function customSelectionValues(expected, field) {
  const metadata = field && field.metadata || {};
  const values = [
    expected && expected.value,
    expected && expected.label,
    metadata.selectedText,
    metadata.selectedLabel,
    metadata.choiceLabel,
  ].flatMap((value) => Array.isArray(value) ? value : [value]);
  return [...new Set(values.map(cleanText).filter(Boolean))];
}

async function optionInfo(option) {
  return option.evaluate((el) => ({
    text: String(el.innerText || el.textContent || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim(),
    ariaLabel: el.getAttribute('aria-label') || '',
    dataValue: el.getAttribute('data-value') || el.getAttribute('data-answer-value') || '',
    title: el.getAttribute('title') || '',
    value: el.getAttribute('value') || '',
    disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
  })).catch(() => null);
}

function optionMatches(info, wantedValues) {
  if (!info || info.disabled) return false;
  const candidates = [info.text, info.ariaLabel, info.dataValue, info.title, info.value].map(cleanText).filter(Boolean);
  return wantedValues.some((wanted) => candidates.some((candidate) => candidate === wanted));
}

async function scrollOpenOptionPanels(root) {
  const panels = root.locator(
    '[role="listbox"], .cdk-virtual-scroll-viewport, .p-dropdown-items-wrapper, .ng-dropdown-panel-items, .ant-select-dropdown, .select2-results__options, .OA0qNb'
  );
  const count = Math.min(await panels.count().catch(() => 0), 12);
  for (let i = 0; i < count; i++) {
    const panel = panels.nth(i);
    if (!await panel.isVisible().catch(() => false)) continue;
    await panel.evaluate((el) => {
      if (el.scrollHeight > el.clientHeight) el.scrollTop = Math.min(el.scrollHeight, el.scrollTop + Math.max(80, el.clientHeight * 0.8));
    }).catch(() => {});
  }
}

async function filterCustomOptions(loc, roots, wanted) {
  let input = null;
  const info = await candidateInfo(loc);
  if (info && info.tag === 'input') input = loc;
  if (!input) {
    const nested = loc.locator('input:not([type="hidden"])');
    input = await firstVisible(nested, { tag: 'input', type: 'text', value: { kind: 'text' } }).catch(() => null);
  }
  if (!input) {
    for (const root of roots) {
      const popupInput = root.locator(
        '[role="listbox"] input:not([type="hidden"]), .cdk-overlay-pane input:not([type="hidden"]), .p-dropdown-panel input:not([type="hidden"]), .ng-dropdown-panel input:not([type="hidden"]), .ant-select-dropdown input:not([type="hidden"])'
      );
      input = await firstVisible(popupInput, { tag: 'input', type: 'text', value: { kind: 'text' } }).catch(() => null);
      if (input) break;
    }
  }
  if (input && await isWritableControl(input)) {
    await input.fill(wanted, { timeout: ACTION_TIMEOUT }).catch(() => {});
  }
}

async function setCustomSelect(page, root, loc, expected, field) {
  const wantedValues = customSelectionValues(expected, field);
  const current = await readRecordedField(loc, expected).catch(() => null);
  if (current && compareFieldValue(expected, current)) return;
  if (!wantedValues.length) throw new Error('recorded dropdown selection is empty but the target is not');

  await loc.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
  await loc.click({ timeout: ACTION_TIMEOUT });

  const roots = [];
  for (const candidate of [root, ...candidateRoots(page, field)]) {
    if (candidate && !roots.includes(candidate)) roots.push(candidate);
  }
  const controlledId = await loc.getAttribute('aria-controls').catch(() => null) ||
    await loc.getAttribute('aria-owns').catch(() => null);
  const optionSelector = [
    '[role="option"]',
    '[role="menuitemradio"]',
    '[role="menuitemcheckbox"]',
    'mat-option',
    '.p-dropdown-item',
    '.ng-option',
    'nz-option-item',
    '.ant-select-item-option',
    '.select2-results__option',
    '[role="listbox"] [data-value]',
    '.OA0qNb [data-value]',
  ].join(', ');
  const deadline = Date.now() + Math.min(FIELD_READY_TIMEOUT, 10000);
  let filtered = false;
  while (Date.now() < deadline) {
    for (const optionRoot of roots) {
      const optionGroups = [];
      if (controlledId) optionGroups.push(optionRoot.locator(`[id="${attrValue(controlledId)}"]`).locator(optionSelector));
      optionGroups.push(optionRoot.locator(optionSelector));
      for (const options of optionGroups) {
        const count = Math.min(await options.count().catch(() => 0), 160);
        for (let i = 0; i < count; i++) {
          const option = options.nth(i);
          if (!await option.isVisible().catch(() => false)) continue;
          if (optionMatches(await optionInfo(option), wantedValues)) {
            await option.click({ timeout: ACTION_TIMEOUT });
            return;
          }
        }
      }
    }

    if (!filtered && Date.now() > deadline - 8500) {
      filtered = true;
      await filterCustomOptions(loc, roots, wantedValues[0]);
    }
    for (const optionRoot of roots) await scrollOpenOptionPanels(optionRoot);
    await sleep(100);
  }
  throw new Error('recorded dropdown option was not found');
}

async function hasRecordedField(page, field) {
  const match = await resolveTarget(page, field && field.selectors, field, 3);
  if (match) return true;
  const transition = transitionStateByPage.get(page);
  const expectedFrame = field && field.metadata && field.metadata.frame;
  if (
    transition && transition.expectedUrl && expectedFrame && expectedFrame.main && expectedFrame.url &&
    normalizedPath(transition.beforeUrl) === normalizedPath(expectedFrame.url) &&
    normalizedPath(transition.beforeUrl) !== normalizedPath(transition.afterUrl) &&
    normalizedPath(transition.expectedUrl) === normalizedPath(transition.afterUrl)
  ) {
    // Older recordings could attach the pre-submit snapshot to the response
    // URL. Treat only that provably stale snapshot as completed; ordinary
    // same-origin path/query differences still require a real field match.
    stalePostTransitionFields.add(field);
    return true;
  }
  return false;
}

async function verifyRecordedField(page, field) {
  if (stalePostTransitionFields.has(field)) return true;
  await waitForFieldValue(page, field, FIELD_VERIFY_TIMEOUT, 2);
  return true;
}

function valuePreview(value) {
  value = value || {};
  if (value.kind === 'checked' || value.kind === 'radio') return value.checked ? '<checked>' : '<unchecked>';
  if (value.kind === 'file') return `<${(value.files || []).length} file(s)>`;
  const raw = value.value;
  if (Array.isArray(raw)) return `<${raw.length} selected>`;
  const text = String(raw == null ? '' : raw);
  return text ? `<${text.length} character(s)>` : '<empty>';
}

function actionDescriptor(action) {
  const tag = String(action && action.tag || '').toLowerCase();
  const type = String(action && action.type || '').toLowerCase();
  const inferredRole = action && action.role || (tag === 'a' ? 'link' :
    (tag === 'button' || (tag === 'input' && ['button', 'submit', 'image'].includes(type)) ||
      action && action.kind === 'click' ? 'button' : ''));
  return {
    action: true,
    tag,
    type,
    name: action && action.name || '',
    id: action && action.id || '',
    label: action && (action.ariaLabel || action.text) || '',
    metadata: { frame: action && action.frame, role: inferredRole },
  };
}

async function rememberTransition(page, action, beforeUrl) {
  const expectedUrl = action && action.expectedUrl || '';
  if (expectedUrl) {
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && normalizedPath(page.url()) !== normalizedPath(expectedUrl)) await sleep(60);
  }
  transitionStateByPage.set(page, {
    beforeUrl,
    afterUrl: page.url(),
    expectedUrl,
    at: Date.now(),
  });
}

async function replayTransition(page, action) {
  if (!action) return { ok: true, skipped: true };
  if (action.kind === 'sequence' && Array.isArray(action.actions)) {
    for (const child of action.actions) {
      await replayTransition(page, child);
      await new Promise((resolveWait) => setTimeout(resolveWait, 250));
    }
    return { ok: true, how: 'sequence', count: action.actions.length };
  }
  if (action.kind === 'click') {
    const beforeUrl = page.url();
    const match = await resolveTarget(page, action.selectors, actionDescriptor(action), 20);
    if (!match) throw new Error(`transition target not found: ${action.text || action.tag || 'click'}`);
    const loc = match.loc;
    await loc.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
    await loc.click({ timeout: ACTION_TIMEOUT });
    await rememberTransition(page, action, beforeUrl);
    return { ok: true, how: 'click' };
  }
  if (action.kind === 'submit') {
    const beforeUrl = page.url();
    const match = await resolveTarget(page, action.selectors, actionDescriptor(action), 20);
    if (!match) throw new Error('recorded form submit target was not found');
    await match.loc.evaluate((form) => {
      if (typeof form.requestSubmit === 'function') form.requestSubmit();
      else if (typeof form.submit === 'function') form.submit();
      else throw new Error('element is not a form');
    });
    await rememberTransition(page, action, beforeUrl);
    return { ok: true, how: 'submit' };
  }
  if (action.kind === 'key') {
    const beforeUrl = page.url();
    const result = await replayEvent(page, action, { resolveAttempts: 20, syncFullFieldValues: true });
    if (!result || result.ok === false) throw new Error(`recorded key target was not found: ${action.key || 'unknown'}`);
    await rememberTransition(page, action, beforeUrl);
    return result;
  }
  return { ok: true, skipped: true };
}

module.exports = {
  replayEvent,
  resetReplayContinuity,
  applyRecordedField,
  verifyRecordedField,
  replayTransition,
  hasRecordedField,
  __historyReplayTest: {
    candidateScore,
    historyEventDescriptor,
  },
};
