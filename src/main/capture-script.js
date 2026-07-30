'use strict';

/**
 * installMirrorCapture()
 *
 * This function is INJECTED into every page/frame of the LEADER browser
 * context (via Playwright addInitScript + a one-off evaluate on the current
 * page). It runs inside the page, so it must be fully self-contained and use
 * only browser globals — no Node references, no closures over outer scope.
 *
 * It listens (in the capture phase) for user actions and forwards a compact,
 * SEMANTIC description of each one to the controller through the Playwright
 * binding `window.__mirrorEmit`. The controller then replays them on the
 * follower using trusted input.
 */
function installMirrorCapture() {
  if (window.__mirrorCaptureInstalled) return;
  window.__mirrorCaptureInstalled = true;

  var historySequence = 0;
  var historyTokenSequence = 0;
  var historyDocumentToken = (function () {
    try {
      var bytes = new Uint32Array(2);
      crypto.getRandomValues(bytes);
      return bytes[0].toString(36) + bytes[1].toString(36);
    } catch (_) {
      return String(Date.now()) + '-' + String(Math.random()).slice(2);
    }
  })();

  function nextHistoryToken() {
    historyTokenSequence += 1;
    return historyDocumentToken + '-' + String(historyTokenSequence);
  }

  var pendingScroll = null;
  var pendingScrollTarget = null;
  var scrollTimer = null;

  function flushPendingScroll() {
    if (!pendingScroll) return;
    var payload = pendingScroll;
    pendingScroll = null;
    pendingScrollTarget = null;
    if (scrollTimer) {
      clearTimeout(scrollTimer);
      scrollTimer = null;
    }
    emit(payload);
  }

  var emit = function (payload) {
    try {
      if (typeof window.__mirrorEmit === 'function') {
        // Preserve a scroll's position before a later click/key/navigation.
        if (payload.kind !== 'scroll') flushPendingScroll();
        if (!payload.historyOrder) payload.historyOrder = ++historySequence;
        if (!payload.documentToken) payload.documentToken = historyDocumentToken;
        if (!payload.documentUrl) payload.documentUrl = location.href;
        window.__mirrorEmit(JSON.stringify(payload));
      }
    } catch (_) {
      /* binding not ready / detached frame — ignore */
    }
  };

  function attachSnapshot(payload) {
    try {
      if (typeof window.__mirrorSnapshotPage === 'function') {
        payload.snapshot = window.__mirrorSnapshotPage();
      }
    } catch (_) {}
    return payload;
  }

  function emitNav(recordedHref) {
    if (!window.__mirrorRecordingCapture) return;
    var d = {
      kind: 'nav',
      href: typeof recordedHref === 'string' ? recordedHref : location.href,
      ts: Date.now(),
    };
    try {
      attachSnapshot(d);
    } catch (_) {}
    emit(d);
  }

  function eventTime(ev) {
    try {
      if (ev && Number.isFinite(ev.timeStamp)) {
        if (ev.timeStamp > 1000000000000) return ev.timeStamp;
        return (performance.timeOrigin || (Date.now() - performance.now())) + ev.timeStamp;
      }
    } catch (_) {}
    return Date.now();
  }

  function isSensitiveChallenge(el) {
    try {
      var parsed = new URL(location.href);
      var host = parsed.hostname.toLowerCase();
      var path = parsed.pathname.toLowerCase();
      if (
        ((host === 'www.google.com' || host.slice(-11) === '.google.com') && path.indexOf('/recaptcha/') !== -1) ||
        host === 'www.recaptcha.net' || host.slice(-14) === '.recaptcha.net' ||
        host === 'hcaptcha.com' || host.slice(-13) === '.hcaptcha.com' ||
        host === 'challenges.cloudflare.com' ||
        path.indexOf('/cdn-cgi/challenge-platform/') !== -1
      ) {
        return true;
      }
      var node = el;
      while (node && node.nodeType === 1) {
        var hay = [
          node.id,
          node.className,
          node.getAttribute && node.getAttribute('name'),
          node.getAttribute && node.getAttribute('title'),
          node.getAttribute && node.getAttribute('aria-label'),
          node.getAttribute && node.getAttribute('src'),
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (
          hay.indexOf('recaptcha') !== -1 ||
          hay.indexOf('h-captcha') !== -1 ||
          hay.indexOf('turnstile') !== -1 ||
          hay.indexOf('cf-challenge') !== -1 ||
          hay.indexOf('cloudflare') !== -1 ||
          hay.indexOf('challenges.cloudflare.com') !== -1
        ) {
          return true;
        }
        node = node.parentElement;
      }
    } catch (_) {}
    return false;
  }

  var cssEsc =
    window.CSS && CSS.escape
      ? CSS.escape
      : function (s) {
          return String(s).replace(/[^a-zA-Z0-9_-]/g, function (c) {
            return '\\' + c;
          });
        };

  function quoteAttr(s) {
    return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function isUnique(sel) {
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch (_) {
      return false;
    }
  }

  // Try to find a short, stable, unique selector via id / data-* / name / aria.
  function attrSelector(el) {
    var tag = el.tagName.toLowerCase();
    if (el.id && isUnique('#' + cssEsc(el.id))) return '#' + cssEsc(el.id);
    var name = el.getAttribute && el.getAttribute('name');
    var value = el.getAttribute && el.getAttribute('value');
    var type = el.getAttribute && el.getAttribute('type');
    if (name && value && (type === 'radio' || type === 'checkbox')) {
      var choice = tag + '[name="' + quoteAttr(name) + '"][value="' + quoteAttr(value) + '"]';
      if (isUnique(choice)) return choice;
    }
    var attrs = [
      'data-testid', 'data-test', 'data-qa', 'data-cy', 'data-id', 'data-question-id',
      'data-answer-value', 'data-value', 'jsname', 'name', 'aria-label', 'aria-labelledby',
      'placeholder', 'title', 'alt'
    ];
    for (var i = 0; i < attrs.length; i++) {
      var a = attrs[i];
      var v = el.getAttribute && el.getAttribute(a);
      if (v) {
        var sel = tag + '[' + a + '="' + quoteAttr(v) + '"]';
        if (isUnique(sel)) return sel;
      }
    }
    return null;
  }

  // Fallback: a structural path using :nth-of-type, anchored at the nearest
  // ancestor that has a unique id (keeps selectors short and resilient).
  function nthPath(el) {
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      var part = node.tagName.toLowerCase();
      var parent = node.parentElement;
      if (parent) {
        var sameTag = Array.prototype.filter.call(parent.children, function (c) {
          return c.tagName === node.tagName;
        });
        if (sameTag.length > 1) {
          part += ':nth-of-type(' + (sameTag.indexOf(node) + 1) + ')';
        }
      }
      if (node.id && isUnique('#' + cssEsc(node.id))) {
        parts.unshift('#' + cssEsc(node.id));
        break;
      }
      parts.unshift(part);
      node = node.parentElement;
    }
    return parts.join(' > ');
  }

  function textSelector(el) {
    try {
      var tag = el.tagName.toLowerCase();
      var text = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
      if (!text || text.length > 60) return null;
      var candidates = Array.prototype.filter.call(document.querySelectorAll(tag), function (n) {
        return (n.innerText || n.textContent || '').trim().replace(/\s+/g, ' ') === text;
      });
      if (candidates.length === 1) return tag + ':text("' + quoteAttr(text) + '")';
    } catch (_) {}
    return null;
  }

  function selectorsFor(el) {
    var list = [];
    var a = attrSelector(el);
    if (a) list.push(a);
    var p = nthPath(el);
    if (p && list.indexOf(p) === -1) list.push(p);
    var tag = el && el.tagName ? el.tagName.toLowerCase() : '';
    var canUseText = !el.isContentEditable && tag !== 'input' && tag !== 'textarea' && tag !== 'select';
    var t = canUseText ? textSelector(el) : null;
    if (t && list.indexOf(t) === -1) list.push(t);
    return list;
  }

  function eventTarget(ev) {
    try {
      if (ev.composedPath) {
        var path = ev.composedPath();
        for (var i = 0; i < path.length; i++) {
          if (path[i] && path[i].nodeType === 1) return path[i];
        }
      }
    } catch (_) {}
    return ev.target;
  }

  function actionableTarget(el) {
    if (!el || el.nodeType !== 1) return el;
    try {
      var option = el.closest(OPTION_SELECTOR);
      if (option) return option;
      var custom = el.closest(CUSTOM_CONTROL_SELECTOR);
      if (custom) return custom;
      return el.closest(
        'button, a[href], label, summary, input[type="submit"], input[type="button"], ' +
        '[role="button"], [role="menuitem"], [role="tab"], [role="treeitem"]'
      ) || el;
    } catch (_) {
      return el;
    }
  }

  var CONTROL_SELECTOR = [
    'input', 'textarea', 'select', '[contenteditable="true"]', '[contenteditable="plaintext-only"]',
    '[role="combobox"]', '[role="listbox"]', '[role="checkbox"]', '[role="radio"]', '[role="switch"]',
    'mat-select', 'p-dropdown', 'p-select', 'ng-select', 'nz-select', 'ejs-dropdownlist',
    'kendo-dropdownlist', '.ant-select', '.select2-container', '.p-select', '.dx-selectbox', '.k-dropdownlist'
  ].join(', ');
  var CUSTOM_CONTROL_SELECTOR = [
    '[role="combobox"]', '[role="listbox"]', 'mat-select', 'p-dropdown', 'p-select', 'ng-select',
    'nz-select', 'ejs-dropdownlist', 'kendo-dropdownlist', '.ant-select', '.select2-container',
    '.p-select', '.dx-selectbox', '.k-dropdownlist'
  ].join(', ');
  var OPTION_SELECTOR = [
    '[role="option"]', 'mat-option', '.p-dropdown-item', '.p-select-option', '.ng-option',
    '.ant-select-item-option', '.select2-results__option', '.e-list-item', '.k-list-item', '[data-option-index]'
  ].join(', ');
  var QUESTION_SELECTOR = [
    '[role="listitem"]', '[data-question-id]', '[data-item-id]', 'fieldset', '.Qr7Oae',
    '.freebirdFormviewerComponentsQuestionBaseRoot'
  ].join(', ');

  function cleanText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
  }

  function questionContext(control) {
    var container = null;
    var label = '';
    var headingSelector =
      '[data-question-title], [role="heading"][aria-level], legend, .M7eMe, .freebirdFormviewerComponentsQuestionBaseTitle';
    try {
      var ancestor = control;
      while (ancestor && ancestor.nodeType === 1) {
        if (ancestor.matches && ancestor.matches(QUESTION_SELECTOR)) {
          var explicitKey = ancestor.getAttribute('data-question-id') || ancestor.getAttribute('data-item-id') || '';
          var heading = ancestor.querySelector && ancestor.querySelector(headingSelector);
          if (explicitKey || heading) {
            container = ancestor;
            label = cleanText(heading && (heading.innerText || heading.textContent));
            break;
          }
        }
        ancestor = ancestor.parentElement;
      }
    } catch (_) {}
    if (!container) {
      try { container = control && control.closest && control.closest(QUESTION_SELECTOR); } catch (_) {}
    }
    var key = '';
    if (container) {
      key = container.getAttribute('data-question-id') || container.getAttribute('data-item-id') || container.id || '';
      if (!key) {
        try {
          var containers = Array.prototype.slice.call(document.querySelectorAll(QUESTION_SELECTOR)).filter(function (candidate) {
            return !!(
              candidate.getAttribute('data-question-id') || candidate.getAttribute('data-item-id') ||
              (candidate.querySelector && candidate.querySelector(headingSelector))
            );
          });
          key = 'question-' + (containers.indexOf(container) + 1);
        } catch (_) {}
      }
    }
    return { container: container, label: label, key: key };
  }

  function controlHintBase(control) {
    var context = questionContext(control);
    var tag = control && control.tagName ? control.tagName.toLowerCase() : '';
    var role = cleanText(control && control.getAttribute && control.getAttribute('role')).toLowerCase();
    var type = cleanText(control && control.getAttribute && control.getAttribute('type')).toLowerCase();
    var ariaLabel = cleanText(control && control.getAttribute && control.getAttribute('aria-label'));
    var name = cleanText(control && control.getAttribute && control.getAttribute('name'));
    var valueToken = cleanText(
      control && control.getAttribute && (
        control.getAttribute('data-answer-value') || control.getAttribute('data-value') ||
        ((type === 'checkbox' || type === 'radio') && control.getAttribute('value'))
      )
    );
    var semantic = [context.key || context.label, role || tag, type, name, ariaLabel, valueToken].join('|');
    if (!semantic.replace(/\|/g, '')) semantic = selectorsFor(control)[0] || nthPath(control) || tag;
    return {
      semantic: semantic,
      tag: tag,
      role: role,
      type: type,
      name: name,
      id: control.id || '',
      ariaLabel: ariaLabel,
      labelledBy: cleanText(control.getAttribute && control.getAttribute('aria-labelledby')),
      valueToken: valueToken,
      questionLabel: context.label,
      questionKey: context.key,
    };
  }

  function controlHint(control) {
    var hint = controlHintBase(control);
    try {
      var peers = Array.prototype.slice.call(document.querySelectorAll(CONTROL_SELECTOR)).filter(function (candidate) {
        return controlHintBase(candidate).semantic === hint.semantic;
      });
      if (peers.length > 1) hint.semantic += '|ordinal:' + peers.indexOf(control);
    } catch (_) {}
    hint.selectors = selectorsFor(control);
    return hint;
  }

  function captureJournal() {
    var journal = window.__mirrorCaptureJournal;
    if (!journal || !Array.isArray(journal.controls)) {
      journal = { sequence: 0, controls: [] };
      window.__mirrorCaptureJournal = journal;
    }
    return journal;
  }

  function resetStaleJournalIfNeeded() {
    var journal = captureJournal();
    if ((Number(window.__mirrorTouchSequence) || 0) === 0 && journal.sequence > 0) {
      journal.sequence = 0;
      journal.controls = [];
    }
    return journal;
  }

  function rememberControl(control) {
    if (!control || control.nodeType !== 1) return null;
    var journal = resetStaleJournalIfNeeded();
    var hint = controlHint(control);
    var record = null;
    for (var i = 0; i < journal.controls.length; i++) {
      if (journal.controls[i].semantic === hint.semantic) {
        record = journal.controls[i];
        break;
      }
    }
    if (!record) {
      record = hint;
      record.order = ++journal.sequence;
      record.journalId = 'control-' + record.order;
      journal.controls.push(record);
    } else {
      Object.keys(hint).forEach(function (key) {
        if (!hint[key]) return;
        if (key === 'selectors') {
          record.selectors = Array.from(new Set([].concat(record.selectors || [], hint.selectors || [])));
          return;
        }
        record[key] = hint[key];
      });
    }
    window.__mirrorTouchSequence = Math.max(Number(window.__mirrorTouchSequence) || 0, record.order);
    control.setAttribute('data-mirror-journal-id', record.journalId);
    control.setAttribute('data-mirror-touch-order', String(record.order));
    control.setAttribute('data-mirror-touched', '1');
    return record;
  }

  function recordForControl(control) {
    if (!control || control.nodeType !== 1) return null;
    var journal = captureJournal();
    var journalId = control.getAttribute('data-mirror-journal-id');
    var hint = controlHint(control);
    for (var i = 0; i < journal.controls.length; i++) {
      if ((journalId && journal.controls[i].journalId === journalId) || journal.controls[i].semantic === hint.semantic) {
        return journal.controls[i];
      }
    }
    return null;
  }

  function controlMatchesRecord(control, record) {
    if (!control || !record) return false;
    var hint = controlHint(control);
    if (hint.semantic === record.semantic) return true;
    // Identical sibling controls must fail closed instead of resolving to the first sibling.
    if (String(record.semantic || '').indexOf('|ordinal:') !== -1) return false;
    if (
      record.name && hint.name === record.name && hint.role === record.role && hint.type === record.type &&
      (['radio', 'checkbox'].indexOf(record.type) === -1 || hint.valueToken === record.valueToken)
    ) return true;
    if (
      record.questionKey && hint.questionKey === record.questionKey && hint.role === record.role &&
      hint.valueToken === record.valueToken && (record.valueToken || record.ariaLabel)
    ) return true;
    if (
      record.questionLabel && hint.questionLabel === record.questionLabel && hint.role === record.role &&
      hint.ariaLabel === record.ariaLabel && record.ariaLabel
    ) return true;
    return false;
  }

  function resolveRecordedControl(record) {
    if (!record) return null;
    var candidates = [];
    try { candidates = Array.prototype.slice.call(document.querySelectorAll(CONTROL_SELECTOR)); } catch (_) {}
    for (var i = 0; i < candidates.length; i++) {
      if (controlMatchesRecord(candidates[i], record)) return candidates[i];
    }
    return null;
  }

  var lastCustomControl = null;
  var lastCustomRecord = null;

  function canonicalControl(el) {
    if (!el || el.nodeType !== 1) return el;
    try {
      var customHost = el.closest(CUSTOM_CONTROL_SELECTOR);
      if (customHost) return customHost;
      return el.closest(CONTROL_SELECTOR) || el;
    } catch (_) {
      return el;
    }
  }

  function resolveOptionControl(el) {
    if (!el || el.nodeType !== 1) return null;
    try {
      var option = el.matches(OPTION_SELECTOR) ? el : el.closest(OPTION_SELECTOR);
      if (!option) return null;
      var popup = option.closest(
        '[role="listbox"], .p-dropdown-panel, .p-select-overlay, .ng-dropdown-panel, ' +
        '.ant-select-dropdown, .select2-results, .dx-overlay-content, .k-list-container'
      );
      var popupId = popup && popup.id;
      if (popupId) {
        var owners = document.querySelectorAll(
          '[aria-controls="' + quoteAttr(popupId) + '"], [aria-owns="' + quoteAttr(popupId) + '"]'
        );
        for (var i = 0; i < owners.length; i++) {
          var owner = canonicalControl(owners[i]);
          if (owner && owner.matches(CUSTOM_CONTROL_SELECTOR)) return owner;
        }
      }
      var labelledBy = cleanText(popup && popup.getAttribute('aria-labelledby'));
      if (labelledBy) {
        var ids = labelledBy.split(' ');
        for (var j = 0; j < ids.length; j++) {
          var labelled = document.getElementById(ids[j]);
          var labelledControl = canonicalControl(labelled);
          if (labelledControl && labelledControl.matches(CUSTOM_CONTROL_SELECTOR)) return labelledControl;
          var customCandidates = document.querySelectorAll(CUSTOM_CONTROL_SELECTOR);
          for (var k = 0; k < customCandidates.length; k++) {
            var candidateLabels = cleanText(customCandidates[k].getAttribute('aria-labelledby')).split(' ');
            if (candidateLabels.indexOf(ids[j]) !== -1) return canonicalControl(customCandidates[k]);
          }
        }
      }
      if (option.id) {
        var activeOwner = document.querySelector(
          '[aria-activedescendant="' + quoteAttr(option.id) + '"]'
        );
        if (activeOwner) return canonicalControl(activeOwner);
      }
    } catch (_) {}
    return resolveRecordedControl(lastCustomRecord) || lastCustomControl;
  }

  function markTouched(el) {
    if (!el || el.nodeType !== 1) return;
    try {
      if (el.matches(OPTION_SELECTOR)) {
        var selectedControl = resolveOptionControl(el);
        if (selectedControl) {
          var selectedRecord = rememberControl(selectedControl);
          var selectedText = cleanText(
            el.getAttribute('data-answer-value') || el.getAttribute('data-value') || el.innerText || el.textContent
          );
          selectedControl.setAttribute('data-mirror-selected-text', selectedText);
          if (selectedRecord) selectedRecord.selectedText = selectedText;
          lastCustomControl = selectedControl;
          lastCustomRecord = selectedRecord;
        }
        return;
      }
      var control = canonicalControl(el);
      if (!control || !control.matches(CONTROL_SELECTOR)) return;
      var record = rememberControl(control);
      if (control.matches(CUSTOM_CONTROL_SELECTOR)) {
        lastCustomControl = control;
        lastCustomRecord = record;
      }
    } catch (_) {}
  }

  function markEventTouched(ev) {
    try {
      var path = ev.composedPath ? ev.composedPath() : [ev.target];
      var optionSeen = false;
      for (var i = 0; i < path.length; i++) {
        if (!path[i] || path[i].nodeType !== 1) continue;
        if (path[i].matches && path[i].matches(OPTION_SELECTOR)) optionSeen = true;
        if (optionSeen && path[i].getAttribute && path[i].getAttribute('role') === 'listbox') continue;
        markTouched(path[i]);
      }
    } catch (_) {
      markTouched(ev.target);
    }
  }

  function scrollTarget(raw) {
    var documentScroll = !raw || raw === window || raw === document ||
      raw === document.scrollingElement || raw === document.documentElement || raw === document.body;
    var el = documentScroll
      ? document.scrollingElement || document.documentElement || document.body
      : raw && raw.nodeType === 1 ? raw : null;
    if (!el) return { x: window.scrollX, y: window.scrollY, selectors: [] };
    var viewportWidth = documentScroll ? window.innerWidth : el.clientWidth;
    var viewportHeight = documentScroll ? window.innerHeight : el.clientHeight;
    var x = documentScroll ? el.scrollLeft || window.scrollX || 0 : el.scrollLeft || 0;
    var y = documentScroll ? el.scrollTop || window.scrollY || 0 : el.scrollTop || 0;
    var maxX = Math.max(0, el.scrollWidth - viewportWidth);
    var maxY = Math.max(0, el.scrollHeight - viewportHeight);
    return {
      scope: documentScroll ? 'document' : 'element',
      x: x,
      y: y,
      maxX: maxX,
      maxY: maxY,
      progressX: maxX ? x / maxX : 0,
      progressY: maxY ? y / maxY : 0,
      atRight: maxX > 0 && maxX - x <= 2,
      atBottom: maxY > 0 && maxY - y <= 2,
      viewportWidth: viewportWidth,
      viewportHeight: viewportHeight,
      // Window scroll belongs to the document/frame, not to a text-derived
      // selector for <html>. The frame metadata added by the main process is
      // the stable replay target.
      selectors: documentScroll ? [] : selectorsFor(el),
    };
  }

  function textValue(el) {
    if (!el || el.nodeType !== 1) return '';
    return el.isContentEditable ? el.innerText || '' : el.value != null ? el.value : '';
  }

  function textSelection(el) {
    try {
      if (el.isContentEditable) return null;
      if (typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
        return {
          start: el.selectionStart,
          end: el.selectionEnd,
          direction: el.selectionDirection || 'none',
        };
      }
    } catch (_) {}
    return null;
  }

  function submitTarget(el) {
    try {
      var node = el;
      while (node && node.nodeType === 1) {
        var tag = node.tagName.toLowerCase();
        var type = (node.getAttribute && node.getAttribute('type') || '').toLowerCase();
        if (tag === 'button') return type === 'submit' || (type === '' && !!node.closest('form'));
        if (tag === 'input') return type === 'submit' || type === 'image';
        node = node.parentElement;
      }
    } catch (_) {}
    return false;
  }

  function historyStateControl(raw) {
    if (!raw || raw.nodeType !== 1) return null;
    try {
      if (raw.matches(OPTION_SELECTOR) || raw.closest(OPTION_SELECTOR)) {
        return resolveOptionControl(raw);
      }
      var control = canonicalControl(raw);
      var role = cleanText(control && control.getAttribute && control.getAttribute('role')).toLowerCase();
      var type = cleanText(control && control.getAttribute && control.getAttribute('type')).toLowerCase();
      if (control && (
        role === 'checkbox' || role === 'radio' || role === 'switch' ||
        (control.matches && control.matches(CUSTOM_CONTROL_SELECTOR)) ||
        (control.tagName === 'INPUT' && (type === 'checkbox' || type === 'radio'))
      )) return control;

      var label = raw.closest && raw.closest('label');
      var nested = label && (
        label.control ||
        label.querySelector(
          '[role="checkbox"], [role="radio"], [role="switch"], input[type="checkbox"], input[type="radio"]'
        )
      );
      if (nested) {
        var nestedRole = cleanText(nested.getAttribute && nested.getAttribute('role')).toLowerCase();
        var nestedType = cleanText(nested.getAttribute && nested.getAttribute('type')).toLowerCase();
        if (
          nestedRole === 'checkbox' || nestedRole === 'radio' || nestedRole === 'switch' ||
          (nested.tagName === 'INPUT' && (nestedType === 'checkbox' || nestedType === 'radio'))
        ) return nested;
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  function scheduleStateCheckpoint(raw, sourceToken) {
    var initial = historyStateControl(raw);
    if (!initial) return;
    var record = recordForControl(initial) || lastCustomRecord;
    setTimeout(function () {
      if (!window.__mirrorRecordingCapture) return;
      var control = resolveRecordedControl(record) || initial;
      if (!control || !control.isConnected) return;
      var d = describe(control);
      d.kind = 'checkpoint';
      d.sourceToken = sourceToken;
      d.ts = Date.now();
      attachSnapshot(d);
      emit(d);
    }, 0);
  }

  // Viewport-relative fraction of the click point, for coordinate fallback
  // when the follower's DOM doesn't contain a matching element.
  function fracFor(el, ev) {
    try {
      var w = window.innerWidth || 1;
      var h = window.innerHeight || 1;
      if (ev && typeof ev.clientX === 'number') {
        return { x: ev.clientX / w, y: ev.clientY / h };
      }
      var r = el.getBoundingClientRect();
      return { x: (r.left + r.width / 2) / w, y: (r.top + r.height / 2) / h };
    } catch (_) {
      return null;
    }
  }

  function describe(el) {
    if (!el || el.nodeType !== 1) return {};
    var text = '';
    try {
      var sensitiveType = cleanText(el.getAttribute && el.getAttribute('type')).toLowerCase();
      if (sensitiveType !== 'password' && sensitiveType !== 'file') {
        text = (el.innerText || el.value || el.getAttribute('aria-label') || '').slice(0, 80);
      }
    } catch (_) {}
    return {
      selectors: selectorsFor(el),
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute ? el.getAttribute('type') : null,
      role: el.getAttribute ? el.getAttribute('role') : null,
      id: el.id || '',
      name: el.getAttribute ? el.getAttribute('name') || '' : '',
      ariaLabel: el.getAttribute ? el.getAttribute('aria-label') || '' : '',
      hasPopup: el.getAttribute ? el.getAttribute('aria-haspopup') || '' : '',
      href: el.getAttribute ? el.getAttribute('href') || '' : '',
      text: text,
    };
  }

  function describeIdentity(el) {
    var d = describe(el);
    var tag = cleanText(d.tag).toLowerCase();
    if (tag === 'input' || tag === 'textarea' || (el && el.isContentEditable)) d.text = '';
    d.documentFocus = !!(el && (el === document.body || el === document.documentElement));
    return d;
  }

  function visiblePopupCount() {
    try {
      var nodes = document.querySelectorAll(
        '[role="dialog"], [role="listbox"], [role="menu"], [role="tree"], [aria-modal="true"]'
      );
      var count = 0;
      for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        var style = getComputedStyle(node);
        var rect = node.getBoundingClientRect();
        if (
          !node.hidden && style.display !== 'none' && style.visibility !== 'hidden' &&
          Number(style.opacity || 1) !== 0 && rect.width > 0 && rect.height > 0
        ) count++;
      }
      return count;
    } catch (_) {
      return 0;
    }
  }

  function keyUiState(target) {
    var control = target && target.nodeType === 1 ? target : null;
    return {
      popupCount: visiblePopupCount(),
      expanded: control && control.getAttribute ? control.getAttribute('aria-expanded') || '' : '',
      activeDescendant: control && control.getAttribute ? control.getAttribute('aria-activedescendant') || '' : '',
    };
  }

  function scheduleKeyOutcome(target, sourceToken, beforeFocus, beforeUi) {
    if (!window.__mirrorRecordingCapture) return;
    var active = document.activeElement;
    var logicalActive = historyStateControl(active) || active;
    var logicalTarget = target && target.isConnected ? target : logicalActive;
    var d = describeIdentity(logicalTarget || logicalActive);
    d.kind = 'checkpoint';
    d.sourceToken = sourceToken;
    d.keyOutcome = {
      focusAfter: describeIdentity(logicalActive),
      focusChanged: active !== beforeFocus,
      uiBefore: beforeUi,
      uiAfter: keyUiState(logicalTarget),
    };
    d.ts = Date.now();
    try { attachSnapshot(d); } catch (_) {}
    emit(d);
  }

  var recentLabelChoice = null;
  var recentChoiceClick = null;
  var recentCommandKey = null;
  var pendingKeyOutcomes = [];

  function sameControl(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    var aRecord = recordForControl(a);
    var bRecord = recordForControl(b);
    return !!(aRecord && bRecord && aRecord.journalId === bRecord.journalId);
  }

  // ---- click (covers buttons, links, checkboxes via label, etc.) ----
  document.addEventListener(
    'click',
    function (ev) {
      if (!window.__mirrorRecordingCapture) return;
      var occurredAt = eventTime(ev);
      var raw = eventTarget(ev);
      markEventTouched(ev);
      var option = raw && raw.closest && raw.closest(OPTION_SELECTOR);
      var stateControl = option ? null : historyStateControl(raw);
      if (stateControl) rememberControl(stateControl);
      var el = stateControl || actionableTarget(raw);
      if (!el || el.nodeType !== 1) return;
      if (isSensitiveChallenge(el)) return;
      var elementType = cleanText(el.getAttribute && el.getAttribute('type')).toLowerCase();
      if (el.tagName === 'INPUT' && elementType === 'file') {
        var blockedFile = describe(el);
        blockedFile.kind = 'unsupported';
        blockedFile.reason = 'file-input';
        blockedFile.fileCount = el.files ? el.files.length : 0;
        blockedFile.ts = occurredAt;
        emit(blockedFile);
        return;
      }

      var rawLabel = raw && raw.closest && raw.closest('label');
      var stateType = cleanText(stateControl && stateControl.getAttribute && stateControl.getAttribute('type')).toLowerCase();
      var nativeChoice = !!(stateControl && stateControl.tagName === 'INPUT' &&
        (stateType === 'checkbox' || stateType === 'radio'));
      if (
        nativeChoice && recentLabelChoice &&
        occurredAt - recentLabelChoice.at < 250 &&
        sameControl(stateControl, recentLabelChoice.control)
      ) {
        recentLabelChoice = null;
        return;
      }
      if (
        Number(ev.detail) === 0 && recentCommandKey &&
        occurredAt - recentCommandKey.at < 250 &&
        (
          recentCommandKey.target === el ||
          (recentCommandKey.form && submitTarget(el) && el.form === recentCommandKey.form)
        )
      ) {
        recentCommandKey = null;
        return;
      }

      var d = describe(el);
      d.kind = 'click';
      d.isSubmit = submitTarget(el);
      d.frac = fracFor(el, ev);
      d.detail = Number(ev.detail) || 0;
      d.trusted = !!ev.isTrusted;
      d.historyToken = nextHistoryToken();
      d.ts = occurredAt;
      try {
        attachSnapshot(d);
      } catch (_) {}
      emit(d);
      if (nativeChoice) {
        recentChoiceClick = { control: stateControl, at: occurredAt };
        var choiceMarker = recentChoiceClick;
        setTimeout(function () {
          if (recentChoiceClick === choiceMarker) recentChoiceClick = null;
        }, 0);
        if (rawLabel && raw !== stateControl) {
          recentLabelChoice = { control: stateControl, at: occurredAt };
          var labelMarker = recentLabelChoice;
          setTimeout(function () {
            if (recentLabelChoice === labelMarker) recentLabelChoice = null;
          }, 0);
        }
      }
      scheduleStateCheckpoint(raw, d.historyToken);
    },
    true
  );

  // ---- input (covers typing, paste, drag-drop text, and autofill) ----
  // Only text-enterable fields. <select>, checkbox, radio, etc. also fire
  // 'input', but they are handled by the 'change' listener below.
  var NON_TEXT = {
    checkbox: 1, radio: 1, button: 1, submit: 1, reset: 1,
    file: 1, image: 1,
  };
  var lastTextValues = new WeakMap();
  var pendingTextOps = [];
  var pendingPastes = [];

  function textEntryTarget(el) {
    if (!el || el.nodeType !== 1 || el.type === 'password') return false;
    if (el.isContentEditable) return true;
    var tag = el.tagName.toLowerCase();
    if (tag === 'select') return false;
    return tag === 'textarea' || (tag === 'input' && !NON_TEXT[el.type]);
  }

  function pendingPasteFor(el) {
    for (var i = pendingPastes.length - 1; i >= 0; i--) {
      var pending = pendingPastes[i];
      if (!pending.consumed && pending.target === el && Date.now() - pending.at < 1000) return pending;
    }
    return null;
  }

  document.addEventListener(
    'focusin',
    function (ev) {
      if (!window.__mirrorRecordingCapture) return;
      var el = eventTarget(ev);
      if (el && el.nodeType === 1 && el.type !== 'password') {
        lastTextValues.set(el, textValue(el));
      }
    },
    true
  );
  document.addEventListener(
    'paste',
    function (ev) {
      if (!window.__mirrorRecordingCapture) return;
      var el = eventTarget(ev);
      if (!textEntryTarget(el) || isSensitiveChallenge(el)) return;
      markEventTouched(ev);
      var before = textValue(el);
      lastTextValues.set(el, before);
      var pending = {
        target: el,
        valueBefore: before,
        selectionBefore: textSelection(el),
        at: Date.now(),
        consumed: false,
      };
      pendingPastes.push(pending);
      if (pendingPastes.length > 20) pendingPastes.shift();
      setTimeout(function () {
        if (pending.consumed || !window.__mirrorRecordingCapture || !pending.target.isConnected) return;
        var after = textValue(pending.target);
        if (after === pending.valueBefore) return;
        pending.consumed = true;
        var d = describe(pending.target);
        d.kind = 'text-op';
        d.contentEditable = !!pending.target.isContentEditable;
        d.inputType = 'insertFromPaste';
        d.data = null;
        d.valueBefore = pending.valueBefore;
        d.selectionBefore = pending.selectionBefore;
        d.value = after;
        d.selection = textSelection(pending.target);
        d.touchOrder = Number(pending.target.getAttribute && pending.target.getAttribute('data-mirror-touch-order')) || 0;
        d.clipboardCapture = true;
        d.ts = Date.now();
        lastTextValues.set(pending.target, after);
        emit(d);
      }, 120);
    },
    true
  );
  document.addEventListener(
    'beforeinput',
    function (ev) {
      if (!window.__mirrorRecordingCapture) return;
      var el = eventTarget(ev);
      if (!el || el.nodeType !== 1) return;
      if (isSensitiveChallenge(el)) return;
      markEventTouched(ev);
      if (el.type === 'password') return;
      var isCE = !!el.isContentEditable;
      if (!isCE) {
        var tag0 = el.tagName.toLowerCase();
        if (tag0 === 'select') return;
        if (tag0 !== 'textarea' && NON_TEXT[el.type]) return;
      }
      var before = textValue(el);
      lastTextValues.set(el, before);
      pendingTextOps.push({
        target: el,
        inputType: ev.inputType || '',
        data: ev.data == null ? null : String(ev.data),
        valueBefore: before,
        selectionBefore: textSelection(el),
        ts: eventTime(ev),
      });
      if (pendingTextOps.length > 20) pendingTextOps.shift();
    },
    true
  );
  document.addEventListener(
    'input',
    function (ev) {
      if (!window.__mirrorRecordingCapture) return;
      var el = eventTarget(ev);
      if (!el || el.nodeType !== 1) return;
      if (isSensitiveChallenge(el)) return;
      markEventTouched(ev);
      if (el.type === 'password') {
        var blockedPassword = describe(el);
        blockedPassword.kind = 'unsupported';
        blockedPassword.reason = 'password-input';
        blockedPassword.isPassword = true;
        blockedPassword.ts = eventTime(ev);
        emit(blockedPassword);
        return;
      }
      var isCE = !!el.isContentEditable;
      if (!isCE) {
        var tag0 = el.tagName.toLowerCase();
        if (tag0 === 'select') return;
        if (tag0 !== 'textarea' && NON_TEXT[el.type]) return;
      }
      var occurredAt = eventTime(ev);
      var d = describe(el);
      d.kind = 'input';
      d.contentEditable = isCE;
      d.isPassword = el.type === 'password';
      d.touchOrder = Number(el.getAttribute && el.getAttribute('data-mirror-touch-order')) || 0;
      d.value = textValue(el);
      d.selection = textSelection(el);
      d.valueBefore = lastTextValues.has(el) ? lastTextValues.get(el) : null;
      var paste = pendingPasteFor(el);
      for (var i = pendingTextOps.length - 1; i >= 0; i--) {
        var op = pendingTextOps[i];
        if (op.target === el) {
          pendingTextOps.splice(i, 1);
          d.kind = 'text-op';
          d.inputType = op.inputType;
          d.data = op.data;
          d.valueBefore = op.valueBefore;
          d.selectionBefore = op.selectionBefore;
          break;
        }
      }
      if (paste) {
        paste.consumed = true;
        d.kind = 'text-op';
        d.inputType = 'insertFromPaste';
        d.data = null;
        d.valueBefore = paste.valueBefore;
        d.selectionBefore = paste.selectionBefore;
        d.clipboardCapture = true;
      }
      if (d.kind === 'input' && d.valueBefore != null) {
        d.kind = 'text-op';
        d.inputType = ev.inputType || 'insertReplacementText';
        d.data = ev.data == null ? null : String(ev.data);
      }
      lastTextValues.set(el, d.value);
      d.ts = occurredAt;
      emit(d);
    },
    true
  );

  // ---- change (select dropdowns, checkboxes, radios) ----
  document.addEventListener(
    'change',
    function (ev) {
      if (!window.__mirrorRecordingCapture) return;
      var el = eventTarget(ev);
      if (!el || el.nodeType !== 1) return;
      markEventTouched(ev);
      var occurredAt = eventTime(ev);
      var tag = el.tagName.toLowerCase();
      if (tag === 'select') {
        var d = describe(el);
        d.kind = 'select';
        d.value = el.value;
        d.ts = occurredAt;
        attachSnapshot(d);
        emit(d);
      } else if (el.type === 'checkbox' || el.type === 'radio') {
        if (
          recentChoiceClick && occurredAt - recentChoiceClick.at < 500 &&
          sameControl(el, recentChoiceClick.control)
        ) {
          recentChoiceClick = null;
          return;
        }
        var c = describe(el);
        c.kind = 'check';
        c.checked = !!el.checked;
        c.value = el.value;
        c.ts = occurredAt;
        attachSnapshot(c);
        emit(c);
      } else if (tag === 'input' && el.type === 'file') {
        var unsupported = describe(el);
        unsupported.kind = 'unsupported';
        unsupported.reason = 'file-input';
        unsupported.fileCount = el.files ? el.files.length : 0;
        unsupported.ts = occurredAt;
        emit(unsupported);
      }
    },
    true
  );

  // ---- form submission (also covers Enter-key submission) ----
  document.addEventListener(
    'submit',
    function (ev) {
      if (!window.__mirrorRecordingCapture) return;
      var form = eventTarget(ev);
      var el = ev.submitter || form;
      if (!el || el.nodeType !== 1 || isSensitiveChallenge(el)) return;
      var d = describe(el);
      d.kind = 'submit';
      d.isSubmit = true;
      d.ts = eventTime(ev);
      attachSnapshot(d);
      emit(d);
    },
    true
  );

  // ---- keydown: forward only navigation/command keys + shortcuts ----
  // (Plain character keys are already covered by the 'input' handler above,
  //  so forwarding them here too would double-type.)
  var SPECIAL = {
    Enter: 1, Tab: 1, Escape: 1, Backspace: 1, Delete: 1,
    ArrowUp: 1, ArrowDown: 1, ArrowLeft: 1, ArrowRight: 1,
    Home: 1, End: 1, PageUp: 1, PageDown: 1,
  };
  var LONE_MOD = { Control: 1, Shift: 1, Alt: 1, Meta: 1 };
  function clipboardShortcut(ev) {
    var key = String(ev && ev.key || '').toLowerCase();
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && (key === 'c' || key === 'x' || key === 'v' || key === 'insert')) {
      return true;
    }
    return !ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.shiftKey && (key === 'insert' || key === 'delete');
  }
  document.addEventListener(
    'keydown',
    function (ev) {
      if (!window.__mirrorRecordingCapture) return;
      if (LONE_MOD[ev.key]) return;
      if (clipboardShortcut(ev)) return;
      var hasMod = ev.ctrlKey || ev.metaKey || ev.altKey;
      if (!SPECIAL[ev.key] && !hasMod) return;
      var rawTarget = eventTarget(ev);
      var directControl = null;
      try { directControl = rawTarget && rawTarget.closest && rawTarget.closest(CONTROL_SELECTOR); } catch (_) {}
      var target = historyStateControl(rawTarget) || directControl || actionableTarget(rawTarget) || rawTarget;
      if (isSensitiveChallenge(target)) return;
      markEventTouched(ev);
      var tag = target && target.tagName ? target.tagName.toLowerCase() : '';
      var isEditable = !!(target && (target.isContentEditable || tag === 'input' || tag === 'textarea'));
      if (isEditable && !hasMod && (ev.key === 'Backspace' || ev.key === 'Delete')) return;
      var d = describe(target);
      d.kind = 'key';
      d.key = ev.key;
      d.ctrl = ev.ctrlKey;
      d.meta = ev.metaKey;
      d.alt = ev.altKey;
      d.shift = ev.shiftKey;
      d.keyMode = ev.key === 'Tab'
        ? 'focus-traversal'
        : ev.key === 'Escape'
          ? 'dismiss'
          : ev.key === 'Enter'
            ? 'activation'
            : hasMod
              ? 'shortcut'
              : 'control-navigation';
      d.ts = eventTime(ev);
      d.historyToken = nextHistoryToken();
      d.focusBefore = describeIdentity(document.activeElement || target);
      d.targetWasFocused = !!(
        target && document.activeElement &&
        (target === document.activeElement || (target.contains && target.contains(document.activeElement)))
      );
      d.uiBefore = keyUiState(target);
      if (ev.key === 'Enter') {
        recentCommandKey = {
          target: actionableTarget(target),
          form: target && target.form || (target && target.closest && target.closest('form')) || null,
          at: d.ts,
        };
      }
      emit(d);
      pendingKeyOutcomes.push({
        key: ev.key,
        target: target,
        sourceToken: d.historyToken,
        beforeFocus: document.activeElement,
        beforeUi: d.uiBefore,
      });
      if (pendingKeyOutcomes.length > 20) pendingKeyOutcomes.shift();
    },
    true
  );

  document.addEventListener(
    'keyup',
    function (ev) {
      if (!window.__mirrorRecordingCapture) return;
      for (var i = pendingKeyOutcomes.length - 1; i >= 0; i--) {
        var pending = pendingKeyOutcomes[i];
        if (pending.key !== ev.key) continue;
        pendingKeyOutcomes.splice(i, 1);
        scheduleKeyOutcome(
          pending.target,
          pending.sourceToken,
          pending.beforeFocus,
          pending.beforeUi
        );
        break;
      }
    },
    true
  );

  // ---- scroll (coalesced only while no later action has happened) ----
  function captureScrollEvent(ev) {
    if (!window.__mirrorRecordingCapture) return;
    var raw = eventTarget(ev);
    var rawTag = raw && raw.tagName ? raw.tagName.toLowerCase() : '';
    if (rawTag === 'input' || rawTag === 'textarea' || (raw && raw.isContentEditable)) {
      // Caret movement can auto-scroll a text control while the user types.
      // That position is not form state and must not split or block typing replay.
      return;
    }
    var s = scrollTarget(raw);
    var logicalTarget = s.scope === 'document' ? document : raw;
    if (pendingScroll && pendingScrollTarget && pendingScrollTarget !== logicalTarget) flushPendingScroll();
    s.kind = 'scroll';
    s.ts = eventTime(ev);
    pendingScroll = s;
    pendingScrollTarget = logicalTarget;
    if (scrollTimer) clearTimeout(scrollTimer);
    scrollTimer = setTimeout(flushPendingScroll, 120);
  }
  window.addEventListener('scroll', captureScrollEvent, true);
  document.addEventListener('scroll', captureScrollEvent, true);

  // ---- SPA navigation ----
  try {
    var pushState = history.pushState;
    var replaceState = history.replaceState;
    history.pushState = function () {
      var r = pushState.apply(this, arguments);
      emitNav(location.href);
      return r;
    };
    history.replaceState = function () {
      var r = replaceState.apply(this, arguments);
      emitNav(location.href);
      return r;
    };
    window.addEventListener('popstate', function () { emitNav(location.href); }, true);
    window.addEventListener('hashchange', function () { emitNav(location.href); }, true);
  } catch (_) {}
}

function capturePageSnapshot(options) {
  options = options || {};
  var cssEsc =
    window.CSS && CSS.escape
      ? CSS.escape
      : function (s) {
          return String(s).replace(/[^a-zA-Z0-9_-]/g, function (c) {
            return '\\' + c;
          });
        };

  function quoteAttr(s) {
    return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function isUnique(sel) {
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch (_) {
      return false;
    }
  }

  function attrSelector(el) {
    var tag = el.tagName.toLowerCase();
    if (el.id && isUnique('#' + cssEsc(el.id))) return '#' + cssEsc(el.id);
    var name = el.getAttribute && el.getAttribute('name');
    var value = el.getAttribute && el.getAttribute('value');
    var type = el.getAttribute && el.getAttribute('type');
    if (name && value && (type === 'radio' || type === 'checkbox')) {
      var choice = tag + '[name="' + quoteAttr(name) + '"][value="' + quoteAttr(value) + '"]';
      if (isUnique(choice)) return choice;
    }
    var attrs = [
      'data-testid', 'data-test', 'data-qa', 'data-cy', 'data-id', 'data-question-id',
      'data-answer-value', 'data-value', 'jsname', 'name', 'aria-label', 'aria-labelledby',
      'placeholder', 'title', 'alt'
    ];
    for (var i = 0; i < attrs.length; i++) {
      var a = attrs[i];
      var v = el.getAttribute && el.getAttribute(a);
      if (v) {
        var sel = tag + '[' + a + '="' + quoteAttr(v) + '"]';
        if (isUnique(sel)) return sel;
      }
    }
    return null;
  }

  function nthPath(el) {
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      var part = node.tagName.toLowerCase();
      var parent = node.parentElement;
      if (parent) {
        var sameTag = Array.prototype.filter.call(parent.children, function (c) {
          return c.tagName === node.tagName;
        });
        if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(node) + 1) + ')';
      }
      if (node.id && isUnique('#' + cssEsc(node.id))) {
        parts.unshift('#' + cssEsc(node.id));
        break;
      }
      parts.unshift(part);
      node = node.parentElement;
    }
    return parts.join(' > ');
  }

  function selectorsFor(el) {
    var list = [];
    var attr = attrSelector(el);
    if (attr) list.push(attr);
    var path = nthPath(el);
    if (path && list.indexOf(path) === -1) list.push(path);
    return list;
  }

  function cleanText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
  }

  var CONTROL_SELECTOR = [
    'input', 'textarea', 'select', '[contenteditable="true"]', '[contenteditable="plaintext-only"]',
    '[contenteditable=""]', '[role="combobox"]', '[role="listbox"]', '[role="checkbox"]',
    '[role="radio"]', '[role="switch"]', 'mat-select', 'p-dropdown', 'p-select', 'ng-select',
    'nz-select', 'ejs-dropdownlist', 'kendo-dropdownlist', '.ant-select', '.select2-container',
    '.p-select', '.dx-selectbox', '.k-dropdownlist'
  ].join(', ');
  var CUSTOM_CONTROL_SELECTOR = [
    '[role="combobox"]', '[role="listbox"]', 'mat-select', 'p-dropdown', 'p-select', 'ng-select',
    'nz-select', 'ejs-dropdownlist', 'kendo-dropdownlist', '.ant-select', '.select2-container',
    '.p-select', '.dx-selectbox', '.k-dropdownlist'
  ].join(', ');
  var QUESTION_SELECTOR = [
    '[role="listitem"]', '[data-question-id]', '[data-item-id]', 'fieldset', '.Qr7Oae',
    '.freebirdFormviewerComponentsQuestionBaseRoot'
  ].join(', ');
  var TRANSIENT_SELECTOR = [
    '[role="dialog"]', '.cdk-overlay-pane', '.dropdown-menu', '.p-dropdown-panel', '.p-select-overlay',
    '.ng-dropdown-panel', '.ant-select-dropdown', '.select2-dropdown'
  ].join(', ');

  function labelText(node) {
    if (!node) return '';
    try {
      var clone = node.cloneNode(true);
      clone.querySelectorAll(
        'input, textarea, select, option, button, [role="combobox"], [role="listbox"], [role="option"], ' +
        '[role="checkbox"], [role="radio"], [role="switch"]'
      ).forEach(function (control) { control.remove(); });
      return cleanText(clone.innerText || clone.textContent || '');
    } catch (_) {
      return cleanText(node.innerText || node.textContent || '');
    }
  }

  function questionContext(el) {
    var container = null;
    var label = '';
    var headingSelector =
      '[data-question-title], [role="heading"][aria-level], legend, .M7eMe, .freebirdFormviewerComponentsQuestionBaseTitle';
    try {
      var ancestor = el;
      while (ancestor && ancestor.nodeType === 1) {
        if (ancestor.matches && ancestor.matches(QUESTION_SELECTOR)) {
          var explicitKey = ancestor.getAttribute('data-question-id') || ancestor.getAttribute('data-item-id') || '';
          var heading = ancestor.querySelector && ancestor.querySelector(headingSelector);
          if (explicitKey || heading) {
            container = ancestor;
            label = cleanText(heading && (heading.innerText || heading.textContent));
            break;
          }
        }
        ancestor = ancestor.parentElement;
      }
    } catch (_) {}
    if (!container) {
      try { container = el && el.closest && el.closest(QUESTION_SELECTOR); } catch (_) {}
    }
    var key = '';
    if (container) {
      key = container.getAttribute('data-question-id') || container.getAttribute('data-item-id') || container.id || '';
      if (!key) {
        try {
          var containers = Array.prototype.slice.call(document.querySelectorAll(QUESTION_SELECTOR)).filter(function (candidate) {
            return !!(
              candidate.getAttribute('data-question-id') || candidate.getAttribute('data-item-id') ||
              (candidate.querySelector && candidate.querySelector(headingSelector))
            );
          });
          key = 'question-' + (containers.indexOf(container) + 1);
        } catch (_) {}
      }
    }
    var strong = !!(container && container.matches && container.matches(
      '[role="listitem"], [data-question-id], [data-item-id], .Qr7Oae, .freebirdFormviewerComponentsQuestionBaseRoot'
    ));
    return { container: container, label: label, key: key, strong: strong };
  }

  function explicitLabelFor(el) {
    try {
      var labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
      if (labelledBy) {
        var labelledText = labelledBy.split(/\s+/).map(function (id) {
          var node = document.getElementById(id);
          return node ? cleanText(node.innerText || node.textContent || '') : '';
        }).filter(Boolean).join(' ');
        if (labelledText) return labelledText.slice(0, 120);
      }
      if (el.id) {
        var byFor = document.querySelector('label[for="' + quoteAttr(el.id) + '"]');
        if (byFor) return labelText(byFor);
      }
      var wrapped = el.closest && el.closest('label');
      if (wrapped) return labelText(wrapped);
      var ariaLabel = el.getAttribute && el.getAttribute('aria-label');
      if (ariaLabel) return cleanText(ariaLabel);
      var aria = el.getAttribute && (el.getAttribute('placeholder') || el.getAttribute('title'));
      if (aria) return cleanText(aria);
      var node = el.parentElement;
      var depth = 0;
      while (node && depth < 3) {
        var candidate = cleanText(node.querySelector && node.querySelector('label, legend, .label, [class*="label"]')?.innerText || '');
        if (candidate) return candidate.slice(0, 120);
        node = node.parentElement;
        depth++;
      }
    } catch (_) {}
    return '';
  }

  function labelInfoFor(el) {
    var context = questionContext(el);
    var controlLabel = explicitLabelFor(el);
    var tag = el.tagName.toLowerCase();
    var role = cleanText(el.getAttribute && el.getAttribute('role')).toLowerCase();
    var choice = role === 'checkbox' || role === 'radio' || role === 'switch';
    var custom = role === 'combobox' || role === 'listbox' || (el.matches && el.matches(CUSTOM_CONTROL_SELECTOR));
    var label = controlLabel || context.label;
    if (context.strong && context.label) {
      if (choice && controlLabel && controlLabel !== context.label) label = context.label + ': ' + controlLabel;
      else if (tag === 'input' || tag === 'textarea' || tag === 'select' || custom) label = context.label;
    }
    return {
      label: cleanText(label).slice(0, 240),
      controlLabel: cleanText(controlLabel).slice(0, 160),
      questionLabel: cleanText(context.label).slice(0, 160),
      questionKey: cleanText(context.key).slice(0, 160),
    };
  }

  function snapshotHintBase(el, labelInfo) {
    var tag = el.tagName.toLowerCase();
    var role = cleanText(el.getAttribute && el.getAttribute('role')).toLowerCase();
    var type = cleanText(el.getAttribute && el.getAttribute('type')).toLowerCase();
    var name = cleanText(el.getAttribute && el.getAttribute('name'));
    var ariaLabel = cleanText(el.getAttribute && el.getAttribute('aria-label'));
    var valueToken = cleanText(
      el.getAttribute && (
        el.getAttribute('data-answer-value') || el.getAttribute('data-value') ||
        ((type === 'checkbox' || type === 'radio') && el.getAttribute('value'))
      )
    );
    return {
      semantic: [labelInfo.questionKey || labelInfo.questionLabel, role || tag, type, name, ariaLabel, valueToken].join('|'),
      tag: tag,
      role: role,
      type: type,
      name: name,
      id: el.id || '',
      ariaLabel: ariaLabel,
      labelledBy: cleanText(el.getAttribute && el.getAttribute('aria-labelledby')),
      valueToken: valueToken,
      questionLabel: labelInfo.questionLabel,
      questionKey: labelInfo.questionKey,
    };
  }

  function snapshotHint(el, labelInfo) {
    var hint = snapshotHintBase(el, labelInfo);
    try {
      var peers = Array.prototype.slice.call(document.querySelectorAll(CONTROL_SELECTOR)).filter(function (candidate) {
        return snapshotHintBase(candidate, labelInfoFor(candidate)).semantic === hint.semantic;
      });
      if (peers.length > 1) hint.semantic += '|ordinal:' + peers.indexOf(el);
    } catch (_) {}
    return hint;
  }

  function journalRecordFor(el, labelInfo) {
    var journal = window.__mirrorCaptureJournal;
    if (!journal || !Array.isArray(journal.controls)) return null;
    var journalId = el.getAttribute && el.getAttribute('data-mirror-journal-id');
    var hint = snapshotHint(el, labelInfo);
    for (var i = 0; i < journal.controls.length; i++) {
      var record = journal.controls[i];
      if (journalId && record.journalId === journalId) return record;
      if (record.semantic === hint.semantic) return record;
      if (String(record.semantic || '').indexOf('|ordinal:') !== -1) continue;
      if (
        record.name && record.name === hint.name && record.role === hint.role && record.type === hint.type &&
        (['radio', 'checkbox'].indexOf(record.type) === -1 || record.valueToken === hint.valueToken)
      ) return record;
      if (
        record.questionKey && record.questionKey === hint.questionKey && record.role === hint.role &&
        record.valueToken === hint.valueToken && (record.valueToken || record.ariaLabel)
      ) return record;
      if (
        record.questionLabel && record.questionLabel === hint.questionLabel && record.role === hint.role &&
        record.ariaLabel === hint.ariaLabel && record.ariaLabel
      ) return record;
    }
    return null;
  }

  function simpleHash(input) {
    var h = 5381;
    var s = String(input || '');
    for (var i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
    return (h >>> 0).toString(36);
  }

  function fieldValue(el, tag, type, journalRecord) {
    var role = (el.getAttribute && el.getAttribute('role') || '').toLowerCase();
    if (
      role === 'combobox' || role === 'listbox' ||
      /^(mat-select|p-dropdown|p-select|ng-select|nz-select|ejs-dropdownlist|kendo-dropdownlist)$/.test(tag) ||
      (el.matches && el.matches('.ant-select, .select2-container, .p-select, .dx-selectbox, .k-dropdownlist'))
    ) {
      var input = tag === 'input' ? el : el.querySelector && el.querySelector('input:not([type="hidden"])');
      var valueNode = el.querySelector && el.querySelector(
        '[role="option"][aria-selected="true"], .mat-mdc-select-min-line, .mat-select-value-text, ' +
        '.p-dropdown-label, .p-select-label, .ng-value-label, .ant-select-selection-item, ' +
        '.select2-selection__rendered, .dx-texteditor-input, .k-input-value-text, [data-selected-value]'
      );
      var customValue =
        el.getAttribute('aria-valuetext') ||
        (input && input.value) ||
        (valueNode && (valueNode.innerText || valueNode.textContent)) ||
        el.getAttribute('data-value') ||
        (journalRecord && journalRecord.selectedText) ||
        el.getAttribute('data-mirror-selected-text') ||
        el.textContent || '';
      return { kind: 'custom-select', value: cleanText(customValue) };
    }
    if (role === 'checkbox' || role === 'switch') {
      return {
        kind: 'checked',
        checked: journalRecord && typeof journalRecord.checked === 'boolean'
          ? journalRecord.checked
          : el.getAttribute('aria-checked') === 'true',
        value: cleanText(
          el.getAttribute('data-answer-value') || el.getAttribute('data-value') ||
          el.getAttribute('aria-label') || el.textContent || 'on'
        ),
      };
    }
    if (role === 'radio') {
      return {
        kind: 'radio',
        checked: journalRecord && typeof journalRecord.checked === 'boolean'
          ? journalRecord.checked
          : el.getAttribute('aria-checked') === 'true',
        value: cleanText(
          el.getAttribute('data-answer-value') || el.getAttribute('data-value') ||
          el.getAttribute('aria-label') || el.textContent || 'on'
        ),
        group: cleanText(
          el.getAttribute('name') ||
          (el.closest('[role="radiogroup"]') && el.closest('[role="radiogroup"]').getAttribute('aria-label')) || ''
        ),
      };
    }
    if (tag === 'select') {
      var values = Array.prototype.map.call(el.selectedOptions || [], function (o) { return o.value; });
      var labels = Array.prototype.map.call(el.selectedOptions || [], function (o) { return cleanText(o.label || o.textContent || ''); });
      return {
        kind: 'select',
        multiple: !!el.multiple,
        value: el.multiple ? values : el.value,
        label: el.multiple ? labels : (labels[0] || ''),
      };
    }
    if (tag === 'textarea') return { kind: 'text', value: el.value || '' };
    if (el.isContentEditable) return { kind: 'text', contentEditable: true, value: el.innerText || '' };
    if (tag === 'input') {
      if (type === 'checkbox') return { kind: 'checked', checked: !!el.checked, value: el.value || 'on' };
      if (type === 'radio') return { kind: 'radio', checked: !!el.checked, value: el.value || 'on', group: el.name || '' };
      if (type === 'password') return { kind: 'password', unsupported: true };
      if (type === 'file') return { kind: 'file', unsupported: true, fileCount: el.files ? el.files.length : 0 };
      return { kind: 'text', value: el.value || '' };
    }
    return { kind: 'text', value: el.textContent || '' };
  }

  function optionMeta(el, tag) {
    if (tag !== 'select') return null;
    return Array.prototype.map.call(el.options || [], function (o) {
      return { value: o.value, label: cleanText(o.label || o.textContent || ''), disabled: !!o.disabled };
    });
  }

  var controls = Array.prototype.slice.call(document.querySelectorAll(CONTROL_SELECTOR)).filter(function (el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = el.tagName.toLowerCase();
    var type = (el.getAttribute('type') || '').toLowerCase();
    var role = (el.getAttribute('role') || '').toLowerCase();
    if (tag === 'input' && ['hidden', 'button', 'submit', 'reset', 'image'].indexOf(type) !== -1) return false;
    var style = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
    if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
    var transientParent = el.closest && el.closest(TRANSIENT_SELECTOR);
    if (transientParent && transientParent !== el) return false;
    if (
      role === 'listbox' && el.querySelector('[role="option"]') &&
      !el.hasAttribute('aria-expanded') && !el.hasAttribute('aria-valuetext') &&
      !el.hasAttribute('tabindex')
    ) return false;
    var customParent = el.parentElement && el.parentElement.closest && el.parentElement.closest(CUSTOM_CONTROL_SELECTOR);
    if (customParent && customParent !== el) return false;
    return true;
  });

  if (!options.includeAll) {
    controls = controls.filter(function (el) {
      var labelInfo = labelInfoFor(el);
      return (
        (el.getAttribute && el.getAttribute('data-mirror-touched') === '1') ||
        !!journalRecordFor(el, labelInfo)
      );
    });
  }

  var fields = controls.map(function (el, index) {
    var tag = el.tagName.toLowerCase();
    var role = (el.getAttribute('role') || '').toLowerCase();
    var type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : tag;
    if (role === 'checkbox' || role === 'switch') type = 'checkbox';
    else if (role === 'radio') type = 'radio';
    else if (role === 'combobox' || role === 'listbox' || (el.matches && el.matches(CUSTOM_CONTROL_SELECTOR))) {
      type = 'custom-select';
    }
    var labelInfo = labelInfoFor(el);
    var label = labelInfo.label;
    var journalRecord = journalRecordFor(el, labelInfo);
    var name = el.getAttribute('name') || '';
    var domId = el.id || '';
    var selectors = selectorsFor(el);
    if (journalRecord && journalRecord.selectors) {
      selectors = Array.from(new Set([].concat(journalRecord.selectors, selectors)));
    }
    var stableDescriptor = [
      labelInfo.questionKey, labelInfo.questionLabel, tag, type, role, name, domId,
      labelInfo.controlLabel, el.getAttribute('data-answer-value') || el.getAttribute('data-value') || '',
      selectors[0] || ''
    ].join(':');
    var descriptor = stableDescriptor.replace(/:/g, '') ? stableDescriptor : [tag, type, index].join(':');
    return {
      fieldKey: simpleHash(descriptor),
      index: index,
      tag: tag,
      type: type,
      id: domId,
      name: name,
      label: label,
      selectors: selectors,
      value: fieldValue(el, tag, type, journalRecord),
      required: !!el.required,
      disabled: !!el.disabled,
      metadata: {
        autocomplete: el.getAttribute('autocomplete') || '',
        min: el.getAttribute('min') || '',
        max: el.getAttribute('max') || '',
        pattern: el.getAttribute('pattern') || '',
        readOnly: !!el.readOnly,
        role: role,
        ariaHasPopup: el.getAttribute('aria-haspopup') || '',
        ariaChecked: el.getAttribute('aria-checked') || '',
        touched: el.getAttribute('data-mirror-touched') === '1' || !!journalRecord,
        touchOrder: Number(journalRecord && journalRecord.order) || Number(el.getAttribute('data-mirror-touch-order')) || 0,
        transient: !!(el.closest && el.closest(TRANSIENT_SELECTOR)),
        questionLabel: labelInfo.questionLabel,
        questionKey: labelInfo.questionKey,
        controlLabel: labelInfo.controlLabel,
        semanticKey: simpleHash(stableDescriptor),
        options: optionMeta(el, tag),
      },
    };
  });

  var signatureSource = fields.map(function (f) {
    return [f.tag, f.type, f.name, f.id, f.label, f.selectors && f.selectors[0]].join(':');
  }).join('|');
  var formSignature = simpleHash(signatureSource);
  var url;
  try { url = new URL(location.href); } catch (_) { url = null; }
  var pathKey = url ? url.host + url.pathname : location.href;
  var templateName = document.title || (url && url.pathname) || 'Unknown form';

  return {
    url: location.href,
    title: document.title || '',
    capturedAt: Date.now(),
    formSignature: formSignature,
    templateKey: simpleHash(pathKey + ':' + formSignature),
    templateName: templateName,
    fieldCount: fields.length,
    fields: fields,
  };
}

module.exports = installMirrorCapture;
module.exports.capturePageSnapshot = capturePageSnapshot;
