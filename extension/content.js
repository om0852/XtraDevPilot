// Listen for intercepted console logs
window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  if (event.data && event.data.type === 'DEVPILOT_PAGE_EVENT' && event.data.event && typeof event.data.event === 'object') {
    try { chrome.runtime.sendMessage({ type: 'PAGE_EVENT', event: event.data.event }); } catch (e) { }
    return;
  }
  if (event.data && event.data.type === 'DEVPILOT_CONSOLE_LOG') {
    chrome.runtime.sendMessage({
      type: 'CONSOLE_LOG',
      data: { level: event.data.level, text: event.data.text, timestamp: event.data.timestamp }
    });
  }
});

// The dialog policy for this tab (agent tabs answer dialogs without showing them).
function postDialogPolicy(policy) {
  try { window.postMessage({ type: 'DEVPILOT_DIALOG_POLICY', policy: policy || null }, '*'); } catch (e) { }
}
try {
  chrome.runtime.sendMessage({ type: 'GET_DIALOG_POLICY' }, (r) => { void chrome.runtime.lastError; if (r && r.policy) postDialogPolicy(r.policy); });
} catch (e) { }

// --- Helper Functions for Resilient DOM Interaction ---

function normalizeSelector(selector) {
  if (!selector) return selector;
  selector = selector.trim();
  
  // If selector is an ID that contains dots, brackets, colons, or slashes
  if (selector.startsWith('#')) {
    const id = selector.slice(1);
    if (id.includes('[') || id.includes('.') || id.includes(':') || id.includes('/') || id.includes('$')) {
      return `[id="${CSS.escape ? CSS.escape(id) : id.replace(/"/g, '\\"')}"]`;
    }
    return selector;
  }

  // If selector is already an attribute selector with '=' (e.g. input[type="text"]), keep it unchanged
  if (selector.includes('=')) {
    return selector;
  }

  // If selector starts with standard CSS prefixes or contains descendant combinators
  if (selector.startsWith('.') || selector.startsWith('[') || selector.startsWith('#') || selector.includes(' ') || selector.includes('>')) {
    return selector;
  }

  // If bare identifier containing dots or array brackets (e.g. "cntryFields.legalFirstName" or "experienceData[0].title")
  if (selector.includes('.') || /\[\d+\]/.test(selector)) {
    return `[id="${CSS.escape ? CSS.escape(selector) : selector.replace(/"/g, '\\"')}"]`;
  }

  return selector;
}

// --- Selector engine ---------------------------------------------------------
// Plain CSS works as before. Extra syntax, usable by every selector-based tool:
//   text=Save            visible text / aria-label / title / placeholder (exact first, then contains)
//   text*=Sav            contains match
//   iframe#pay >>> .btn  pierce same-origin iframes (chainable)
//   <selector> >> nth=2  pick the Nth match (0-based, negative counts from the end)
const XDP_INTERACTIVE = 'a[href],button,input,select,textarea,summary,label,option,[role="button"],[role="link"],[role="menuitem"],[role="tab"],[role="option"],[role="checkbox"],[role="radio"],[role="switch"],[role="treeitem"],[onclick],[tabindex]:not([tabindex="-1"])';

function normText(t) {
  return String(t == null ? '' : t).replace(/\s+/g, ' ').trim().toLowerCase();
}

function isRendered(el) {
  if (!el || !el.getBoundingClientRect) return false;
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return false;
  const cs = (el.ownerDocument.defaultView || window).getComputedStyle(el);
  return cs.visibility !== 'hidden' && cs.display !== 'none' && parseFloat(cs.opacity || '1') > 0.02;
}

function findAllByText(spec, root = document) {
  const containsOnly = /^text\*=/.test(spec);
  const want = normText(spec.replace(/^text\*?=/, '').replace(/^(["'])([\s\S]*)\1$/, '$2'));
  if (!want) return [];
  const doc = root.nodeType === 9 ? root : root.ownerDocument;
  const base = root.nodeType === 9 ? (root.body || root.documentElement) : root;
  if (!base) return [];
  const cache = new Map();
  // Visible text only: textContent also holds inline <script>/<style> source, which made
  // <body> "contain" words that only appear in a script and get clicked.
  const SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/;
  const visibleText = (el) => {
    if (!el.querySelector || !el.querySelector('script,style,noscript,template')) return el.textContent;
    let out = '';
    const w = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) { if (n.parentElement && !n.parentElement.closest('script,style,noscript,template')) out += n.nodeValue; }
    return out;
  };
  const textOf = (el) => {
    if (!cache.has(el)) cache.set(el, normText(visibleText(el)));
    return cache.get(el);
  };
  const exact = new Set();
  const partial = new Set();
  const add = (el, isExact) => {
    // Prefer the clickable ancestor (button > span "Save") when it carries the same label.
    const ia = el.closest(XDP_INTERACTIVE);
    const target = ia && (ia === el || textOf(ia) === textOf(el) || textOf(ia).length <= want.length + 12) ? ia : el;
    if (!isRendered(target)) return;
    (isExact ? exact : partial).add(target);
  };
  const owners = new Set();
  // The document plus every open shadow root under it (text in web components).
  const scopes = [base];
  for (let i = 0; i < scopes.length && i < 200; i++) {
    for (const el of scopes[i].querySelectorAll('*')) if (el.shadowRoot && el.shadowRoot.mode === 'open') scopes.push(el.shadowRoot);
  }
  for (const scope of scopes) {
    const walker = doc.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (!node.nodeValue || !node.nodeValue.trim()) continue;
      const parent = node.parentElement;
      if (!parent || SKIP.test(parent.tagName)) continue;
      owners.add(parent);
    }
  }
  const checked = new Set();
  for (const owner of owners) {
    let el = owner;
    for (let depth = 0; el && depth < 4 && el !== doc.documentElement; depth++, el = el.parentElement) {
      if (checked.has(el)) break;
      checked.add(el);
      const t = textOf(el);
      if (t === want) { add(el, true); break; }
      if (t.includes(want)) { add(el, false); break; }
      if (t.length > want.length * 4 + 200) break;
    }
  }
  const attrSel = '[aria-label],[title],[placeholder],[alt],input[type="button"],input[type="submit"],input[type="reset"]';
  for (const el of base.querySelectorAll(attrSel)) {
    const vals = [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('placeholder'), el.getAttribute('alt'),
      /^(button|submit|reset)$/i.test(el.type || '') ? el.value : null];
    for (const v of vals) {
      const t = normText(v);
      if (!t) continue;
      if (t === want) { add(el, true); break; }
      if (t.includes(want)) add(el, false);
    }
  }
  const interactiveFirst = (a, b) => (a.matches(XDP_INTERACTIVE) ? 0 : 1) - (b.matches(XDP_INTERACTIVE) ? 0 : 1);
  const docOrder = (a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
  const exactList = [...exact].sort((a, b) => interactiveFirst(a, b) || docOrder(a, b));
  const partialList = [...partial].filter((e) => !exact.has(e))
    .sort((a, b) => interactiveFirst(a, b) || (textOf(a).length - textOf(b).length) || docOrder(a, b));
  if (containsOnly) return [...exactList, ...partialList];
  return exactList.length ? exactList.concat(partialList) : partialList;
}

// Walk a ">>>" chain into same-origin iframes. Returns null if a hop is missing or cross-origin.
function resolveFrameChain(selector, root) {
  const parts = selector.split('>>>').map((x) => x.trim()).filter(Boolean);
  let ctx = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const frameEl = findElement(parts[i], ctx);
    if (!frameEl) return null;
    let doc = null;
    try { doc = frameEl.contentDocument; } catch (e) { doc = null; }
    if (!doc) return null;
    ctx = doc;
  }
  return { ctx, last: parts[parts.length - 1] };
}

function findAllElements(selector, root = document) {
  const s = String(selector).trim();
  if (s.includes('>>>')) {
    const r = resolveFrameChain(s, root);
    return r ? findAllElements(r.last, r.ctx) : [];
  }
  if (/^text\*?=/.test(s)) return findAllByText(s, root);
  try {
    const list = root.querySelectorAll(s);
    if (list.length) return [...list];
  } catch (e) {}
  const one = findElementCss(s, root);
  return one ? [one] : [];
}

function findElement(selector, root = document) {
  if (!selector) return null;
  const s = String(selector).trim();
  const nth = /^([\s\S]*?)\s*>>\s*nth=(-?\d+)\s*$/.exec(s);
  if (nth) {
    const all = findAllElements(nth[1], root);
    const i = parseInt(nth[2], 10);
    return all[i < 0 ? all.length + i : i] || null;
  }
  if (s.includes('>>>')) {
    const r = resolveFrameChain(s, root);
    return r ? findElement(r.last, r.ctx) : null;
  }
  if (/^text\*?=/.test(s)) return labelTarget(findAllByText(s, root)[0] || null);
  return findElementCss(s, root);
}

// A <label> found by its text stands for the control it labels (clicking a label
// focuses its field), so typing "into" a label reaches the input.
function labelTarget(el) {
  if (el && el.tagName === 'LABEL' && el.control) return el.control;
  return el;
}

// Box of an element in TOP-level viewport coordinates, adding same-origin iframe offsets.
function topLevelRect(el) {
  const r = el.getBoundingClientRect();
  let left = r.left;
  let top = r.top;
  let win = el.ownerDocument && el.ownerDocument.defaultView;
  while (win && win !== window) {
    let fe = null;
    try { fe = win.frameElement; } catch (e) { fe = null; }
    if (!fe) break;
    const fr = fe.getBoundingClientRect();
    const cs = fe.ownerDocument.defaultView.getComputedStyle(fe);
    left += fr.left + fe.clientLeft + (parseFloat(cs.paddingLeft) || 0);
    top += fr.top + fe.clientTop + (parseFloat(cs.paddingTop) || 0);
    win = fe.ownerDocument.defaultView;
  }
  return { left, top, width: r.width, height: r.height };
}

function scrollIntoViewDeep(el) {
  try { el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' }); } catch (e) {}
  let win = el.ownerDocument && el.ownerDocument.defaultView;
  while (win && win !== window) {
    let fe = null;
    try { fe = win.frameElement; } catch (e) { fe = null; }
    if (!fe) break;
    try { fe.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' }); } catch (e) {}
    win = fe.ownerDocument.defaultView;
  }
}

// Would a real click at the element's centre land on it (or its parts / its iframe)?
function isSameTarget(el, hit) {
  if (!hit) return true;
  if (hit === el || el.contains(hit) || hit.contains(el)) return true;
  const root = el.getRootNode && el.getRootNode();
  if (root && root.host === hit) return true;
  let win = el.ownerDocument && el.ownerDocument.defaultView;
  while (win && win !== window) {
    let fe = null;
    try { fe = win.frameElement; } catch (e) { fe = null; }
    if (!fe) break;
    if (fe === hit) return true;
    win = fe.ownerDocument.defaultView;
  }
  return false;
}

// "Element not found" message that also says when the selector is not valid CSS (the
// lookup is lenient: an invalid CSS string may still be an element id, so it doesn't throw).
function notFoundMsg(selector) {
  const sel = String(selector == null ? '' : selector);
  let invalid = false;
  if (sel && !/^text\*?=/.test(sel) && !sel.includes('>>')) {
    try { document.createDocumentFragment().querySelector(sel); } catch (e) {
      invalid = true;
      try { document.createDocumentFragment().querySelector(normalizeSelector(sel)); invalid = false; } catch (e2) {}
    }
  }
  return `Element not found: ${sel}${invalid ? ' (not a valid CSS selector: check brackets and quotes, or use text=Label)' : ''}`;
}

function findElementCss(selector, root = document) {
  if (!selector) return null;

  // 1. Try direct selector
  try {
    const el = root.querySelector(selector);
    if (el) return el;
  } catch (e) {}

  // 2. Try normalized selector
  const normalized = normalizeSelector(selector);
  if (normalized !== selector) {
    try {
      const el = root.querySelector(normalized);
      if (el) return el;
    } catch (e) {}
  }

  // 3. Try exact ID lookup directly on document
  const cleanId = selector.replace(/^#/, '');
  const byId = (root.ownerDocument || root).getElementById ? (root.ownerDocument || root).getElementById(cleanId) : document.getElementById(cleanId);
  if (byId) return byId;

  // 4. Try attribute selectors for ID or name
  try {
    const byAttr = root.querySelector(`[id="${cleanId}"], [name="${cleanId}"]`);
    if (byAttr) return byAttr;
  } catch (e) {}

  // 5. Try data-automation-id or data-ph-at-id (Workday & Phenom People identifiers)
  try {
    const byData = root.querySelector(`[data-automation-id="${cleanId}"], [data-ph-at-id="${cleanId}"]`);
    if (byData) return byData;
  } catch (e) {}

  // 6. Resilient Tailwind / special-character class handler (e.g. span.ml-[10px] or button.group-hover:opacity-100)
  if (selector.includes('.') && (selector.includes('[') || selector.includes(':') || selector.includes('/'))) {
    const parts = selector.split('.');
    const tag = parts[0] || '';
    const classes = parts.slice(1);
    try {
      const attrSelector = tag + classes.map(c => `[class*="${c}"]`).join('');
      const byClasses = root.querySelector(attrSelector);
      if (byClasses) return byClasses;
    } catch (e) {}
  }

  // 7. Open shadow roots (web components): the plain selector inside each shadow tree.
  //    Only reached when nothing matched above, so normal pages pay nothing.
  const inShadow = queryOpenShadowRoots(root, selector);
  if (inShadow) return inShadow;

  return null;
}

// Depth-first search of open shadow roots below `root` for a CSS selector.
function queryOpenShadowRoots(root, selector, depth = 0) {
  if (depth > 8) return null;
  const base = root.nodeType === 9 ? root.documentElement : root;
  if (!base) return null;
  const walker = (base.ownerDocument || document).createTreeWalker(base, NodeFilter.SHOW_ELEMENT);
  let n = base;
  while (n) {
    const sr = n.shadowRoot;
    if (sr) {
      try { const hit = sr.querySelector(selector); if (hit) return hit; } catch (e) { return null; }
      const deeper = queryOpenShadowRoots(sr, selector, depth + 1);
      if (deeper) return deeper;
    }
    n = walker.nextNode();
  }
  return null;
}

// Fields filled by fill_credential (trust pack 6.2/6.5): their values never come back out.
const filledSecrets = new WeakSet();
const SECRET_MASK = '••••••••';
const isFilledSecret = (el) => !!el && filledSecrets.has(el);
let filledCount = 0;
// outerHTML with any filled-secret field's value attribute replaced by dots (pages such as React
// copy the value into the attribute). Works on a clone, never on the live page.
function secretSafeHTML(node) {
  if (!filledCount || !node) return node ? node.outerHTML : '';
  const clone = node.isConnected ? node.cloneNode(true) : node;
  const fix = (el) => {
    if (el.hasAttribute && el.hasAttribute('value')) el.setAttribute('value', SECRET_MASK);
    if (el.tagName === 'TEXTAREA') el.textContent = SECRET_MASK;
  };
  if (clone.matches && clone.matches('[data-xdp-secret]')) fix(clone);
  clone.querySelectorAll('[data-xdp-secret]').forEach(fix);
  return clone.outerHTML;
}

function setNativeValue(element, value) {
  if (!element) return;
  const isTextArea = element instanceof HTMLTextAreaElement;
  const isInput = element instanceof HTMLInputElement;
  const isSelect = element instanceof HTMLSelectElement;
  const isContentEditable = element.isContentEditable || element.getAttribute('contenteditable') === 'true' || element.getAttribute('role') === 'textbox';

  element.focus();

  // Trigger beforeinput (essential for modern React/Vue/Lexical/DraftJS frameworks)
  try {
    element.dispatchEvent(new InputEvent('beforeinput', {
      bubbles: true,
      cancelable: true,
      composed: true,
      inputType: 'insertText',
      data: String(value)
    }));
  } catch (e) {}

  if (isInput || isTextArea) {
    const proto = isTextArea ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) {
      descriptor.set.call(element, value);
    } else {
      element.value = value;
    }
  } else if (isSelect) {
    let matched = false;
    for (let i = 0; i < element.options.length; i++) {
      const opt = element.options[i];
      if (opt.value === value || opt.text.trim().toLowerCase() === String(value).trim().toLowerCase()) {
        element.selectedIndex = i;
        element.value = opt.value;
        opt.selected = true;
        matched = true;
        break;
      }
    }
    if (!matched) {
      element.value = value;
    }
  } else if (isContentEditable) {
    // Rich-text & contenteditable handlers (Claude/ChatGPT prompt boxes, Notion, Canvas text)
    let applied = false;
    try {
      const sel = window.getSelection();
      if (sel) {
        sel.selectAllChildren(element);
        applied = document.execCommand('insertText', false, String(value));
      }
    } catch (e) {}
    if (!applied) {
      element.textContent = value;
    }
  } else {
    element.textContent = value;
  }

  element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  element.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  element.dispatchEvent(new Event('blur', { bubbles: true, composed: true }));
}

async function waitForElement(selector, timeoutMs = 3000, state = 'visible', root = document) {
  const startTime = Date.now();
  return new Promise((resolve) => {
    const check = () => {
      const el = findElement(selector, root);
      const isAttached = !!el;
      let isVisible = false;
      if (isAttached) {
        const cs = (el.ownerDocument.defaultView || window).getComputedStyle(el);
        isVisible = cs.display !== 'none' && cs.visibility !== 'hidden' && el.getClientRects().length > 0;
      }

      if (state === 'attached' && isAttached) return resolve(el);
      if (state === 'visible' && isVisible) return resolve(el);
      if (state === 'detached' && !isAttached) return resolve(true);
      // "hidden" = gone or not rendered (e.g. waiting for a spinner / stop button to disappear)
      if (state === 'hidden' && !isVisible) return resolve(true);

      if (Date.now() - startTime >= timeoutMs) {
        return resolve(null);
      }
      setTimeout(check, 100);
    };
    check();
  });
}

// --- MCP Visual Badge & Accessibility Tree Helpers ---

let isAutomationStopped = false;

function ensureMcpBadge() {
  let badge = document.getElementById('xtradevpilot-mcp-badge');
  if (badge) return badge;

  badge = document.createElement('div');
  badge.id = 'xtradevpilot-mcp-badge';
  badge.style.cssText = `
    position: fixed;
    top: 14px;
    right: 14px;
    z-index: 2147483647;
    background: #000000;
    color: #ffffff;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    font-size: 12px;
    font-weight: 500;
    padding: 6px 8px 6px 12px;
    border-radius: 6px;
    border: 1px solid #27272a;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
    display: flex;
    align-items: center;
    gap: 10px;
    user-select: none;
    pointer-events: auto;
    transition: opacity 0.2s ease, transform 0.2s ease;
  `;

  badge.innerHTML = `
    <div style="display: flex; align-items: center; gap: 7px;">
      <span id="xtradevpilot-badge-dot" style="width: 7px; height: 7px; background: #ffffff; border-radius: 50%; display: inline-block;"></span>
      <span id="xtradevpilot-badge-text" style="color: #ffffff; letter-spacing: -0.2px; font-weight: 500;">Xtra DevPilot</span>
    </div>
    <button id="xtradevpilot-stop-btn" type="button" title="Stop browser automation" style="
      background: #ffffff;
      color: #000000;
      border: 1px solid #ffffff;
      border-radius: 4px;
      padding: 2px 8px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-family: inherit;
      line-height: 1.4;
      transition: background 0.15s ease;
    ">
      <span style="display:inline-block; width:5px; height:5px; background:#000000; border-radius:1px;"></span>
      Stop
    </button>
  `;

  if (!document.getElementById('xtradevpilot-badge-style')) {
    const style = document.createElement('style');
    style.id = 'xtradevpilot-badge-style';
    style.textContent = `
      #xtradevpilot-stop-btn:hover {
        background: #e4e4e7 !important;
        border-color: #e4e4e7 !important;
      }
      .xtradevpilot-interaction-ring {
        outline: 2px solid #000000 !important;
        outline-offset: 2px !important;
        box-shadow: none !important;
      }
    `;
    document.head.appendChild(style);
  }

  document.body.appendChild(badge);

  const stopBtn = badge.querySelector('#xtradevpilot-stop-btn');
  const badgeText = badge.querySelector('#xtradevpilot-badge-text');
  const badgeDot = badge.querySelector('#xtradevpilot-badge-dot');

  if (stopBtn) {
    stopBtn.onclick = (e) => {
      e.stopPropagation();
      e.preventDefault();
      isAutomationStopped = true;
      window.__XTRADEVPILOT_STOPPED__ = true;
      if (badgeText) badgeText.textContent = 'Stopped';
      if (badgeDot) badgeDot.style.background = '#71717a';
      stopBtn.textContent = 'Dismiss';
      stopBtn.onclick = () => {
        badge.remove();
      };
      try {
        chrome.runtime.sendMessage({ type: 'AUTOMATION_STOPPED' });
      } catch (err) {}
    };
  }

  return badge;
}

function flashInteractionHighlight(element) {
  if (!element || !element.classList) return;
  ensureMcpBadge();
  element.classList.add('xtradevpilot-interaction-ring');
  setTimeout(() => {
    try { element.classList.remove('xtradevpilot-interaction-ring'); } catch(e){}
  }, 800);
}

// Depth used to stop at 5 levels, which on real pages (Hacker News, Wikipedia) cut off
// nearly all content. Now: up to 40 levels, wrappers collapsed, and a node budget so a
// huge page stays bounded (the root then carries truncated:true).
const AX_MAX_DEPTH = 40;
const AX_NODE_BUDGET = 2500;
let axBudget = AX_NODE_BUDGET;
let axTruncated = false;
function buildAccessibilityTreeRoot(element = document.body) {
  axBudget = AX_NODE_BUDGET;
  axTruncated = false;
  const tree = buildAccessibilityTree(element, 0);
  if (tree && axTruncated) tree.truncated = true;
  return tree;
}

function buildAccessibilityTree(element = document.body, depth = 0) {
  if (!element || depth > AX_MAX_DEPTH) return null;
  if (axBudget <= 0) { axTruncated = true; return null; }
  const tag = element.tagName ? element.tagName.toLowerCase() : '';
  if (['script', 'style', 'svg', 'noscript', 'iframe'].includes(tag)) return null;

  const role = element.getAttribute('role') || tag;
  const id = element.id ? `#${element.id}` : '';
  const isInteractive = ['button', 'input', 'select', 'textarea', 'a', 'label', 'summary', 'option'].includes(tag) || element.hasAttribute('onclick') || element.hasAttribute('role');
  // Interactive elements are named by their whole text; containers only by their OWN
  // text, so the same words are not repeated at every ancestor (that made the tree
  // larger than the raw HTML on table-heavy pages).
  let ownText = '';
  if (!isInteractive) {
    for (const n of element.childNodes) if (n.nodeType === 3) ownText += n.nodeValue;
    ownText = ownText.replace(/\s+/g, ' ').trim().slice(0, 60);
  }
  const label = element.getAttribute('aria-label') || element.getAttribute('placeholder') || element.title ||
    (isInteractive ? (element.innerText ? element.innerText.replace(/\s+/g, ' ').slice(0, 40).trim() : '') : ownText);

  let children = [];
  if (element.children) {
    for (const child of Array.from(element.children)) {
      const childTree = buildAccessibilityTree(child, depth + 1);
      if (childTree) children.push(childTree);
    }
  }

  if (!isInteractive && children.length === 0 && !label) return null;
  // Hidden elements are not part of what a user (or agent) can act on.
  if (!isInteractive && element.getAttribute && element.getAttribute('aria-hidden') === 'true') return null;
  // A plain wrapper (no role, id, label or text of its own) around one node adds nothing.
  if (!isInteractive && !label && !id && !element.hasAttribute('role') && children.length === 1 && depth > 0) return children[0];

  axBudget--;
  return {
    node: `${tag}${id}`,
    role,
    label: label || undefined,
    value: isFilledSecret(element) ? SECRET_MASK : (element.value || undefined),
    children: children.length > 0 ? children : undefined
  };
}

// --- Virtual Cursor (animated pointer overlay, à la Claude-in-Chrome) ---
// A visible arrow cursor that glides to each action target and pulses a ripple
// on click, so you can watch DevPilot act. Default is an arrow; it switches to a
// pointing hand while clicking/dragging (the "hand cursor"). Purely visual
// (pointer-events:none) — it never intercepts real input.
let virtualCursorTimer = null;

// Do-not-disturb support: remember when the *user* last typed, clicked, scrolled or
// touched this page, so agents can be kept out of a tab the user is working in.
// Input that arrives while an agent command is running is not counted as the user's.
let xdpLastUserInput = 0;
let xdpAgentBusyUntil = 0;
for (const evt of ['keydown', 'mousedown', 'wheel', 'touchstart', 'pointerdown']) {
  window.addEventListener(evt, (e) => {
    if (e.isTrusted && Date.now() > xdpAgentBusyUntil) xdpLastUserInput = Date.now();
  }, { capture: true, passive: true });
}

// Multi-agent mode: each agent's cursor gets its own colour and a small name tag, so
// you can see which agent is acting in which tab. No agent key = the classic black cursor.
let cursorAgent = '';
const CURSOR_COLORS = ['#2563eb', '#db2777', '#16a34a', '#ea580c', '#7c3aed', '#0891b2', '#ca8a04', '#dc2626'];
function agentColor(agent) {
  if (!agent) return '#111111';
  let h = 0;
  for (let i = 0; i < agent.length; i++) h = (h * 31 + agent.charCodeAt(i)) >>> 0;
  return CURSOR_COLORS[h % CURSOR_COLORS.length];
}
function agentLabel(agent) {
  if (!agent) return '';
  // "mcp-1234:research-1" -> "research-1"; "mcp-1234" -> "Agent 1234"; "ws:xtraos/x" -> "xtraos/x"
  const sub = agent.includes(':') && agent.startsWith('mcp-') ? agent.slice(agent.indexOf(':') + 1) : '';
  if (sub) return sub.slice(0, 24);
  if (/^mcp-\d+$/.test(agent)) return 'Agent ' + agent.slice(4);
  return agent.replace(/^ws:/, '').slice(0, 24);
}
function setCursorAgent(agent) {
  agent = typeof agent === 'string' ? agent : '';
  if (agent === cursorAgent && document.getElementById('xtradevpilot-virtual-cursor')) return;
  cursorAgent = agent;
  const cursor = document.getElementById('xtradevpilot-virtual-cursor');
  if (!cursor) return;
  const color = agentColor(agent);
  for (const path of cursor.querySelectorAll('svg path')) path.setAttribute('fill', color);
  const tag = document.getElementById('xdp-cursor-tag');
  if (tag) {
    tag.textContent = agentLabel(agent);
    tag.style.background = color;
    tag.style.display = agent ? 'block' : 'none';
  }
}

function ensureVirtualCursor() {
  let cursor = document.getElementById('xtradevpilot-virtual-cursor');
  if (cursor) return cursor;

  if (!document.getElementById('xtradevpilot-cursor-style')) {
    const st = document.createElement('style');
    st.id = 'xtradevpilot-cursor-style';
    st.textContent = `
      @keyframes xdp-ripple { 0% { transform: translate(-50%,-50%) scale(0.2); opacity: 0.5; } 100% { transform: translate(-50%,-50%) scale(1); opacity: 0; } }
    `;
    (document.head || document.documentElement).appendChild(st);
  }

  cursor = document.createElement('div');
  cursor.id = 'xtradevpilot-virtual-cursor';
  cursor.style.cssText = `
    position: fixed; top: 0; left: 0; width: 26px; height: 26px;
    pointer-events: none; z-index: 2147483647;
    transform: translate3d(-200px, -200px, 0);
    transition: transform 0.32s cubic-bezier(0.22,0.61,0.36,1), opacity 0.25s ease;
    opacity: 0; will-change: transform;
  `;
  cursor.innerHTML = `
    <div id="xdp-cursor-ripple" style="position:absolute; left:5px; top:4px; width:46px; height:46px; border-radius:50%; background: radial-gradient(circle, rgba(37,99,235,0.45) 0%, rgba(37,99,235,0) 70%); transform: translate(-50%,-50%) scale(0); opacity:0;"></div>
    <svg id="xdp-cursor-arrow" width="26" height="26" viewBox="0 0 20 22" style="position:absolute; left:0; top:0; filter: drop-shadow(0 1px 2px rgba(0,0,0,0.5));">
      <path d="M3 2 L3 18.6 L7.4 14.4 L10.3 20.8 L13.2 19.4 L10.3 13.1 L16.2 13.1 Z" fill="#111111" stroke="#ffffff" stroke-width="1.3" stroke-linejoin="round"/>
    </svg>
    <svg id="xdp-cursor-hand" width="24" height="24" viewBox="0 0 24 24" style="position:absolute; left:0; top:0; display:none; filter: drop-shadow(0 1px 2px rgba(0,0,0,0.5));">
      <path d="M8 11 V6 a1.5 1.5 0 0 1 3 0 v4 V5 a1.5 1.5 0 0 1 3 0 v5 V7 a1.5 1.5 0 0 1 3 0 v5 a1.5 1.5 0 0 1 3 0 v4 a6 6 0 0 1 -6 6 h-2.2 a5 5 0 0 1 -3.7 -1.6 L5.2 15.8 a1.6 1.6 0 0 1 2.3 -2.2 L8 14 Z" fill="#111111" stroke="#ffffff" stroke-width="1.1" stroke-linejoin="round"/>
    </svg>
    <div id="xdp-cursor-tag" style="position:absolute; left:20px; top:20px; display:none; padding:1px 6px; border-radius:8px; font:600 11px/16px system-ui,sans-serif; color:#fff; white-space:nowrap; box-shadow:0 1px 3px rgba(0,0,0,0.35);"></div>
  `;
  (document.body || document.documentElement).appendChild(cursor);
  const agentNow = cursorAgent;
  cursorAgent = null; // force a repaint for the new element
  setCursorAgent(agentNow);
  return cursor;
}

function spawnCursorRipple() {
  const ripple = document.getElementById('xdp-cursor-ripple');
  if (!ripple) return;
  ripple.style.animation = 'none';
  void ripple.offsetWidth; // reflow to restart the animation
  ripple.style.animation = 'xdp-ripple 0.5s ease-out';
}

function setCursorShape(hand) {
  const arrow = document.getElementById('xdp-cursor-arrow');
  const handEl = document.getElementById('xdp-cursor-hand');
  if (arrow) arrow.style.display = hand ? 'none' : 'block';
  if (handEl) handEl.style.display = hand ? 'block' : 'none';
}

// Keystroke HUD: shows chords / typed text near the bottom of the page while
// DevPilot drives the keyboard (purely visual, never intercepts input).
let xdpHudTimer = null;
function showKeysHud(label) {
  if (!label) return;
  let hud = document.getElementById('xtradevpilot-keys-hud');
  if (!hud) {
    hud = document.createElement('div');
    hud.id = 'xtradevpilot-keys-hud';
    hud.style.cssText = 'position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;display:flex;gap:6px;flex-wrap:wrap;justify-content:center;max-width:80vw;font:600 14px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;transition:opacity .25s ease;opacity:0;';
    (document.body || document.documentElement).appendChild(hud);
  }
  const chip = document.createElement('span');
  chip.textContent = String(label);
  chip.style.cssText = 'background:rgba(17,17,17,.9);color:#fff;padding:8px 12px;border-radius:8px;box-shadow:0 4px 14px rgba(0,0,0,.3);border:1px solid rgba(255,255,255,.15);white-space:pre;max-width:60vw;overflow:hidden;text-overflow:ellipsis;';
  hud.appendChild(chip);
  while (hud.childElementCount > 4) hud.firstElementChild.remove();
  hud.style.opacity = '1';
  clearTimeout(xdpHudTimer);
  xdpHudTimer = setTimeout(() => {
    try {
      hud.style.opacity = '0';
      setTimeout(() => { if (hud.style.opacity === '0') hud.textContent = ''; }, 300);
    } catch (e) {}
  }, 1600);
}

function updateVirtualCursor(x, y, state = 'move') {
  const cursor = ensureVirtualCursor();
  cursor.style.transition = state === 'drag'
    ? 'transform 0.06s linear, opacity 0.25s ease'
    : 'transform 0.32s cubic-bezier(0.22,0.61,0.36,1), opacity 0.25s ease';
  cursor.style.opacity = '1';
  cursor.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  const glyph = document.getElementById(state === 'drag' ? 'xdp-cursor-hand' : 'xdp-cursor-arrow');

  if (state === 'click' || state === 'dblclick') {
    setCursorShape(true);
    spawnCursorRipple();
    if (state === 'dblclick') setTimeout(spawnCursorRipple, 150);
    if (glyph) {
      // (glyph here is the arrow) brief press then restore to arrow
    }
    const arrow = document.getElementById('xdp-cursor-arrow');
    if (arrow) { arrow.style.transition = 'transform 0.1s ease'; arrow.style.transform = 'scale(0.82)'; }
    setTimeout(() => { try { setCursorShape(false); const a=document.getElementById('xdp-cursor-arrow'); if(a) a.style.transform='scale(1)'; } catch(e){} }, 180);
  } else if (state === 'drag') {
    setCursorShape(true);
    const h = document.getElementById('xdp-cursor-hand');
    if (h) { h.style.transition = 'transform 0.1s ease'; h.style.transform = 'scale(1.1)'; }
  } else if (state === 'release') {
    const h = document.getElementById('xdp-cursor-hand');
    if (h) h.style.transform = 'scale(1)';
    setTimeout(() => { try { setCursorShape(false); } catch(e){} }, 120);
  } else {
    setCursorShape(false);
  }

  clearTimeout(virtualCursorTimer);
  virtualCursorTimer = setTimeout(() => { try { cursor.style.opacity = '0'; } catch(e) {} }, 2200);
}

function createSyntheticDataTransfer() {
  const store = {};
  return {
    dropEffect: 'move',
    effectAllowed: 'all',
    data: store,
    files: [],
    items: [],
    types: ['text/plain'],
    setData: (format, data) => { store[format] = data; },
    getData: (format) => store[format] || '',
    clearData: (format) => { if (format) delete store[format]; else Object.keys(store).forEach(k => delete store[k]); }
  };
}

// --- High-Fidelity Mouse & Canvas Gesture Controller ---
async function simulateMouseAction(options = {}) {
  if (isAutomationStopped || window.__XTRADEVPILOT_STOPPED__) {
    throw new Error('Automation was stopped by user.');
  }
  ensureMcpBadge();
  const { action = 'click', x, y, selector, dropSelector, button = 'left', deltaX = 0, deltaY = 0 } = options;
  let targetEl = selector ? findElement(selector) : null;
  let clientX = x;
  let clientY = y;

  // Auto-scroll into view and measure exact viewport box model geometry
  if (targetEl) {
    const rect = targetEl.getBoundingClientRect();
    const isOffscreen = rect.top < 0 || rect.bottom > window.innerHeight || rect.left < 0 || rect.right > window.innerWidth;
    if (isOffscreen && typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    }
    const freshRect = targetEl.getBoundingClientRect();
    if (clientX === undefined || clientY === undefined) {
      clientX = Math.round(freshRect.left + freshRect.width / 2);
      clientY = Math.round(freshRect.top + freshRect.height / 2);
    }
  } else if (!targetEl && (x !== undefined && y !== undefined)) {
    targetEl = document.elementFromPoint(x, y) || document.body;
  }

  if (!targetEl) targetEl = document.body;

  flashInteractionHighlight(targetEl);

  const buttonMap = { left: 0, middle: 1, right: 2 };
  const buttonCode = buttonMap[button] !== undefined ? buttonMap[button] : 0;
  const isLeft = buttonCode === 0;
  const buttonsVal = isLeft ? 1 : (buttonCode === 2 ? 2 : 4);

  const baseInit = {
    clientX: clientX || 100,
    clientY: clientY || 100,
    screenX: clientX || 100,
    screenY: clientY || 100,
    button: buttonCode,
    buttons: buttonsVal,
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window
  };

  const pointerInit = {
    ...baseInit,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
    width: 1,
    height: 1,
    pressure: isLeft ? 0.5 : 0
  };

  if (action === 'move') {
    updateVirtualCursor(baseInit.clientX, baseInit.clientY, 'move');
    // Hover: real pointers fire over/enter on the new element and out/leave on the
    // old one; hover menus listen for those, not for mousemove.
    const prev = window.__xdpHoverEl;
    if (prev && prev !== targetEl && prev.isConnected) {
      prev.dispatchEvent(new PointerEvent('pointerout', { ...pointerInit, relatedTarget: targetEl }));
      prev.dispatchEvent(new MouseEvent('mouseout', { ...baseInit, relatedTarget: targetEl }));
      prev.dispatchEvent(new PointerEvent('pointerleave', { ...pointerInit, bubbles: false, relatedTarget: targetEl }));
      prev.dispatchEvent(new MouseEvent('mouseleave', { ...baseInit, bubbles: false, relatedTarget: targetEl }));
    }
    if (prev !== targetEl) {
      targetEl.dispatchEvent(new PointerEvent('pointerover', { ...pointerInit, relatedTarget: prev || null }));
      targetEl.dispatchEvent(new MouseEvent('mouseover', { ...baseInit, relatedTarget: prev || null }));
      targetEl.dispatchEvent(new PointerEvent('pointerenter', { ...pointerInit, bubbles: false }));
      targetEl.dispatchEvent(new MouseEvent('mouseenter', { ...baseInit, bubbles: false }));
      window.__xdpHoverEl = targetEl;
    }
    targetEl.dispatchEvent(new PointerEvent('pointermove', pointerInit));
    targetEl.dispatchEvent(new MouseEvent('mousemove', baseInit));
    return { status: 'moved', x: baseInit.clientX, y: baseInit.clientY, target: targetEl.tagName };
  }

  if (action === 'click') {
    updateVirtualCursor(baseInit.clientX, baseInit.clientY, 'click');
    targetEl.dispatchEvent(new PointerEvent('pointerdown', pointerInit));
    targetEl.dispatchEvent(new MouseEvent('mousedown', baseInit));
    targetEl.dispatchEvent(new PointerEvent('pointerup', pointerInit));
    targetEl.dispatchEvent(new MouseEvent('mouseup', baseInit));
    targetEl.dispatchEvent(new MouseEvent('click', baseInit));
    if (button === 'right') {
      targetEl.dispatchEvent(new MouseEvent('contextmenu', baseInit));
    }
    return { status: 'clicked', button, x: baseInit.clientX, y: baseInit.clientY, target: targetEl.tagName };
  }

  if (action === 'dblclick') {
    updateVirtualCursor(baseInit.clientX, baseInit.clientY, 'dblclick');
    targetEl.dispatchEvent(new PointerEvent('pointerdown', pointerInit));
    targetEl.dispatchEvent(new MouseEvent('mousedown', baseInit));
    targetEl.dispatchEvent(new PointerEvent('pointerup', pointerInit));
    targetEl.dispatchEvent(new MouseEvent('mouseup', baseInit));
    targetEl.dispatchEvent(new MouseEvent('click', baseInit));

    targetEl.dispatchEvent(new PointerEvent('pointerdown', pointerInit));
    targetEl.dispatchEvent(new MouseEvent('mousedown', baseInit));
    targetEl.dispatchEvent(new PointerEvent('pointerup', pointerInit));
    targetEl.dispatchEvent(new MouseEvent('mouseup', baseInit));
    targetEl.dispatchEvent(new MouseEvent('click', baseInit));
    targetEl.dispatchEvent(new MouseEvent('dblclick', baseInit));
    return { status: 'double_clicked', x: baseInit.clientX, y: baseInit.clientY, target: targetEl.tagName };
  }

  if (action === 'drag') {
    let targetEndX = options.endX;
    let targetEndY = options.endY;

    // Resolve dropSelector if provided
    if (dropSelector) {
      const dropEl = findElement(dropSelector);
      if (dropEl) {
        const dropR = dropEl.getBoundingClientRect();
        const isDropOffscreen = dropR.top < 0 || dropR.bottom > window.innerHeight || dropR.left < 0 || dropR.right > window.innerWidth;
        if (isDropOffscreen && typeof dropEl.scrollIntoView === 'function') {
          dropEl.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
        }
        const freshDropR = dropEl.getBoundingClientRect();
        targetEndX = Math.round(freshDropR.left + freshDropR.width / 2);
        targetEndY = Math.round(freshDropR.top + freshDropR.height / 2);
      }
    }

    const startX = clientX || 100;
    const startY = clientY || 100;
    const endX = targetEndX !== undefined ? targetEndX : startX + 100;
    const endY = targetEndY !== undefined ? targetEndY : startY + 100;
    const steps = options.steps ? Math.max(5, parseInt(options.steps, 10)) : 15;

    // Pre-drag state snapshot for closed-loop verification
    const initialRect = targetEl.getBoundingClientRect();
    const initialParent = targetEl.parentElement;
    const initialNextSibling = targetEl.nextSibling;

    updateVirtualCursor(startX, startY, 'drag');

    // 1. Initiate drag on target element (Canvas or DOM node)
    targetEl.dispatchEvent(new PointerEvent('pointerdown', { ...pointerInit, clientX: startX, clientY: startY }));
    targetEl.dispatchEvent(new MouseEvent('mousedown', { ...baseInit, clientX: startX, clientY: startY }));
    window.dispatchEvent(new PointerEvent('pointerdown', { ...pointerInit, clientX: startX, clientY: startY }));
    await new Promise(r => setTimeout(r, 20));

    // 2. Micro-step activation threshold arming (essential for Kanban boards, React DnD, dnd-kit)
    const totalDx = endX - startX;
    const totalDy = endY - startY;
    const totalDist = Math.hypot(totalDx, totalDy);
    if (totalDist > 4) {
      const armX = Math.round(startX + (totalDx / totalDist) * 4);
      const armY = Math.round(startY + (totalDy / totalDist) * 4);
      const armBase = { ...baseInit, clientX: armX, clientY: armY, screenX: armX, screenY: armY, buttons: 1 };
      const armPointer = { ...pointerInit, clientX: armX, clientY: armY, screenX: armX, screenY: armY, buttons: 1, pressure: 0.5 };
      targetEl.dispatchEvent(new PointerEvent('pointermove', armPointer));
      targetEl.dispatchEvent(new MouseEvent('mousemove', armBase));
      window.dispatchEvent(new PointerEvent('pointermove', armPointer));
      window.dispatchEvent(new MouseEvent('mousemove', armBase));
      updateVirtualCursor(armX, armY, 'drag');
      await new Promise(r => setTimeout(r, 16));
    }

    // 3. Initialize synthetic HTML5 DragEvent if element or parent is draggable
    const isDraggable = targetEl.draggable || targetEl.getAttribute('draggable') === 'true' || !!targetEl.closest('[draggable="true"]');
    const dataTransfer = createSyntheticDataTransfer();
    if (isDraggable) {
      try {
        const dragStartEvt = new DragEvent('dragstart', {
          bubbles: true, cancelable: true, composed: true, view: window,
          clientX: startX, clientY: startY, dataTransfer
        });
        targetEl.dispatchEvent(dragStartEvt);
      } catch (e) {}
    }

    // 4. Smooth non-linear interpolation for fluid canvas strokes and drag curves
    for (let i = 1; i <= steps; i++) {
      const progress = i / steps;
      // Cosine ease-in-out curve for natural physical acceleration
      const ease = 0.5 * (1 - Math.cos(Math.PI * progress));
      const curX = Math.round(startX + (endX - startX) * ease);
      const curY = Math.round(startY + (endY - startY) * ease);

      updateVirtualCursor(curX, curY, 'drag');

      const hoverEl = document.elementFromPoint(curX, curY) || targetEl;
      const stepBase = { ...baseInit, clientX: curX, clientY: curY, screenX: curX, screenY: curY, buttons: 1 };
      const stepPointer = { ...pointerInit, clientX: curX, clientY: curY, screenX: curX, screenY: curY, buttons: 1, pressure: 0.5 };

      // Dispatch to target, hover, and window
      targetEl.dispatchEvent(new PointerEvent('pointermove', stepPointer));
      targetEl.dispatchEvent(new MouseEvent('mousemove', stepBase));
      if (hoverEl !== targetEl) {
        hoverEl.dispatchEvent(new PointerEvent('pointermove', stepPointer));
        hoverEl.dispatchEvent(new MouseEvent('mousemove', stepBase));
      }
      window.dispatchEvent(new PointerEvent('pointermove', stepPointer));
      window.dispatchEvent(new MouseEvent('mousemove', stepBase));

      if (isDraggable) {
        try {
          targetEl.dispatchEvent(new DragEvent('drag', { bubbles: true, cancelable: true, composed: true, view: window, clientX: curX, clientY: curY, dataTransfer }));
          hoverEl.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, composed: true, view: window, clientX: curX, clientY: curY, dataTransfer }));
        } catch (e) {}
      }

      if (isAutomationStopped || window.__XTRADEVPILOT_STOPPED__) {
        updateVirtualCursor(curX, curY, 'release');
        throw new Error('Automation was stopped by user.');
      }

      await new Promise(r => setTimeout(r, 16));
    }

    await new Promise(r => setTimeout(r, 20));

    // 5. Release / Drop at destination
    const dropTarget = document.elementFromPoint(endX, endY) || targetEl;
    const finalBase = { ...baseInit, clientX: endX, clientY: endY, screenX: endX, screenY: endY, buttons: 0 };
    const finalPointer = { ...pointerInit, clientX: endX, clientY: endY, screenX: endX, screenY: endY, buttons: 0, pressure: 0 };

    if (isDraggable) {
      try {
        dropTarget.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, composed: true, view: window, clientX: endX, clientY: endY, dataTransfer }));
        targetEl.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, composed: true, view: window, clientX: endX, clientY: endY, dataTransfer }));
      } catch (e) {}
    }

    dropTarget.dispatchEvent(new PointerEvent('pointerup', finalPointer));
    dropTarget.dispatchEvent(new MouseEvent('mouseup', finalBase));
    window.dispatchEvent(new PointerEvent('pointerup', finalPointer));
    window.dispatchEvent(new MouseEvent('mouseup', finalBase));
    updateVirtualCursor(endX, endY, 'release');

    // 6. Closed-loop verification: Did the element move or change container?
    const postRect = targetEl.getBoundingClientRect();
    const postParent = targetEl.parentElement;
    const movedDom = postParent !== initialParent || targetEl.nextSibling !== initialNextSibling;
    const deltaX = Math.round(postRect.left - initialRect.left);
    const deltaY = Math.round(postRect.top - initialRect.top);
    const movedCoords = Math.abs(deltaX) > 2 || Math.abs(deltaY) > 2;
    const isCanvas = targetEl.tagName.toLowerCase() === 'canvas';
    const verified = movedDom || movedCoords || isCanvas;

    return {
      status: 'dragged',
      verified,
      delta: { x: deltaX, y: deltaY },
      start: { x: startX, y: startY },
      end: { x: endX, y: endY },
      steps,
      target: targetEl.tagName,
      dropTarget: dropTarget.tagName
    };
  }

  if (action === 'scroll') {
    updateVirtualCursor(baseInit.clientX, baseInit.clientY, 'move');
    targetEl.dispatchEvent(new WheelEvent('wheel', {
      clientX: baseInit.clientX, clientY: baseInit.clientY, deltaX, deltaY, deltaMode: 0, bubbles: true, cancelable: true, view: window
    }));
    try {
      window.scrollBy({ left: deltaX, top: deltaY, behavior: 'smooth' });
    } catch (e) {}
    return { status: 'scrolled', deltaX, deltaY };
  }

  return { status: 'executed', action };
}

// Respond to IDE Bridge requests
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'SET_DIALOG_POLICY') {
    postDialogPolicy(request.policy);
    sendResponse({ result: { ok: true } });
    return false;
  }
  // ---- fill_credential (trust pack 6.2, 6.5 items 8/11/12, 6.6 item 10, 6.7 item 6)
  if (request.action === 'FILL_SECRET') {
    try {
      const origins = Array.isArray(request.origins) ? request.origins : [];
      if (!origins.includes(location.origin)) throw new Error(`[CREDENTIAL_DENIED] this page (${location.origin}) is not allowed for this credential`);
      const el = findElement(request.selector);
      if (!el) throw new Error(`Element with selector '${request.selector}' not found.`);
      const doc = el.ownerDocument;
      const elOrigin = doc && doc.defaultView ? doc.defaultView.location.origin : null;
      if (!origins.includes(elOrigin)) throw new Error('[CREDENTIAL_DENIED] the field is in a frame from another site');
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (!(tag === 'textarea' || (tag === 'input' && ['password', 'text', 'email', 'tel'].includes(type)))) throw new Error('[CREDENTIAL_DENIED] credentials can only go into a text, email, tel or password input or a textarea');
      let form = null;
      if (request.submit) {
        form = el.form;
        if (!form) throw new Error('[CREDENTIAL_DENIED] submit needs a form');
        const base = doc.baseURI || doc.location.href;
        const submitters = [...form.querySelectorAll('button:not([type]),button[type=submit],input[type=submit],input[type=image]')]
          .concat(form.id ? [...doc.querySelectorAll(`button[form="${CSS.escape(form.id)}"],input[type=submit][form="${CSS.escape(form.id)}"],input[type=image][form="${CSS.escape(form.id)}"]`)] : []);
        const actions = [form.getAttribute('action') || doc.location.href].concat(submitters.map((b) => b.getAttribute('formaction')).filter(Boolean));
        const methods = [form.getAttribute('method') || 'get'].concat(submitters.map((b) => b.getAttribute('formmethod')).filter(Boolean));
        if (methods.some((m) => String(m).toLowerCase() !== 'post')) throw new Error('[CREDENTIAL_DENIED] submit needs a POST form (a GET form would put the credential in the URL)');
        for (const a of actions) {
          let target;
          try { target = new URL(a, base); } catch (e) { throw new Error('[CREDENTIAL_DENIED] the form action is not a valid URL'); }
          const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(target.hostname);
          if (target.origin !== elOrigin || (target.protocol !== 'https:' && !local)) throw new Error(`[CREDENTIAL_DENIED] the form posts to ${target.origin}, not to this site over HTTPS`);
        }
      }
      el.focus();
      setNativeValue(el, String(request.value || ''));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      filledSecrets.add(el);
      filledCount++;
      el.setAttribute('data-xdp-secret', '');
      if (form) {
        if (typeof form.requestSubmit === 'function') form.requestSubmit(); else form.submit();
      }
      const field = `${tag}${el.id ? '#' + el.id : ''}${el.name ? `[name="${el.name}"]` : ''}`;
      sendResponse({ result: { filled: true, field, masked: SECRET_MASK, submitted: !!form } });
    } catch (e) {
      sendResponse({ error: e.message });
    }
    return true;
  }
  // ---- screenshot masking (trust pack 6.5 item 5): opaque boxes over fields and PII text
  if (request.action === 'PII_MASK') {
    try {
      document.querySelectorAll('[data-xdp-pii-mask]').forEach((n) => n.remove());
      if (request.on) {
        const core = self.XdpPiiCore;
        const cfg = request.cfg && core ? { mode: 'mask', detectors: new Set(request.cfg.detectors || core.DEFAULT_DETECTORS), custom: core.compileCustom(request.cfg.custom || []), allowDomains: request.cfg.allowDomains || [] } : null;
        const boxes = [];
        const add = (rect, win) => {
          if (!rect || rect.width < 1 || rect.height < 1) return;
          let left = rect.left, top = rect.top;
          // Add every frame's content offset up to the top document (nested same-origin frames).
          for (let w = win; w && w !== window && w.frameElement; w = w.parent) {
            const fe = w.frameElement, fr = fe.getBoundingClientRect(), cs = w.parent.getComputedStyle(fe);
            left += fr.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
            top += fr.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
          }
          // Document coordinates, so full-page captures are covered too.
          boxes.push({ left: left + window.scrollX, top: top + window.scrollY, width: rect.width, height: rect.height });
        };
        const visit = (root, win) => {
          root.querySelectorAll('input,textarea,select,[contenteditable=""],[contenteditable="true"]').forEach((el) => {
            if (!request.fieldsOnly || isFilledSecret(el)) add(el.getBoundingClientRect(), win);
          });
          if (cfg && !request.fieldsOnly) {
            const walker = (root.ownerDocument || root).createTreeWalker(root, NodeFilter.SHOW_TEXT);
            for (let n = walker.nextNode(); n; n = walker.nextNode()) {
              if (!n.nodeValue || !n.nodeValue.trim()) continue;
              if (core.total(core.scanText(n.nodeValue, cfg).counts)) {
                const r = document.createRange(); r.selectNodeContents(n); add(r.getBoundingClientRect(), win);
              }
            }
          }
          root.querySelectorAll('*').forEach((el) => { if (el.shadowRoot) visit(el.shadowRoot, win); });
          root.querySelectorAll('iframe').forEach((f) => { try { if (f.contentDocument) visit(f.contentDocument, f.contentWindow); } catch (e) {} });
        };
        visit(document, window);
        for (const b of boxes) {
          const d = document.createElement('div');
          d.setAttribute('data-xdp-pii-mask', '');
          d.style.cssText = `position:absolute;left:${b.left}px;top:${b.top}px;width:${b.width}px;height:${b.height}px;background:#3f3f46;z-index:2147483647;pointer-events:none;border-radius:2px`;
          document.documentElement.appendChild(d);
        }
        void getComputedStyle(document.documentElement).opacity; // force layout before the capture
        sendResponse({ result: { masked: boxes.length } });
      } else {
        sendResponse({ result: { masked: 0 } });
      }
    } catch (e) {
      sendResponse({ error: e.message });
    }
    return true;
  }
  if (request && request.action && request.action !== 'PAGE_STATE') xdpAgentBusyUntil = Date.now() + 2000;
  // Paint the overlay cursor in the colour of whichever agent is acting in this tab.
  if (request && Object.prototype.hasOwnProperty.call(request, '_agent')) {
    try { setCursorAgent(request._agent); } catch (e) {}
  }
  if (request.action === 'STOP_AUTOMATION') {
    isAutomationStopped = true;
    window.__XTRADEVPILOT_STOPPED__ = true;
    const badge = document.getElementById('xtradevpilot-mcp-badge');
    if (badge) {
      const badgeText = badge.querySelector('#xtradevpilot-badge-text');
      const badgeDot = badge.querySelector('#xtradevpilot-badge-dot');
      const stopBtn = badge.querySelector('#xtradevpilot-stop-btn');
      if (badgeText) badgeText.textContent = 'Stopped';
      if (badgeDot) badgeDot.style.background = '#71717a';
      if (stopBtn) {
        stopBtn.textContent = 'Dismiss';
        stopBtn.onclick = () => badge.remove();
      }
    }
    sendResponse({ result: 'Automation stopped successfully.' });
    return true;
  }

  // --- Helpers for trusted (CDP) input driven from the background ---
  // Visual only: move the overlay cursor while the browser performs real input.
  if (request.action === 'CURSOR') {
    try { ensureMcpBadge(); updateVirtualCursor(request.x, request.y, request.state || 'move'); } catch (e) {}
    sendResponse({ result: true });
    return false;
  }

  // Visibility probe: Chrome only delivers real (CDP) input to a visible tab.
  // v = content-script protocol version (4 = text/iframe selectors, drop, HUD)
  if (request.action === 'PAGE_STATE') {
    sendResponse({ result: { v: 4, visible: document.visibilityState === 'visible', focused: document.hasFocus(), vw: window.innerWidth, vh: window.innerHeight,
      userIdleMs: xdpLastUserInput ? Date.now() - xdpLastUserInput : null } });
    return false;
  }

  if (request.action === 'KEYS_HUD') {
    try { showKeysHud(request.label); } catch (e) {}
    sendResponse({ result: true });
    return false;
  }

  // Resolve selector(s) to TOP-level viewport points (waiting, optionally scrolling
  // into view, iframe-aware) so the background can aim real CDP input at them.
  if (request.action === 'RESOLVE_POINT') {
    (async () => {
      try {
        const timeoutMs = request.timeoutMs !== undefined ? request.timeoutMs : 3000;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const inView = (x, y) => x >= 0 && y >= 0 && x < vw && y < vh;
        const locate = async (sel, scroll, optional) => {
          let el = findElement(sel);
          if (!el && timeoutMs > 0) el = await waitForElement(sel, timeoutMs, 'visible');
          if (!el) {
            if (optional) return null;
            throw new Error(`Element not found: ${sel}${String(sel).includes('>>>') ? ' (iframes must be same-origin)' : ''}`);
          }
          let r = topLevelRect(el);
          if (scroll && !inView(r.left + r.width / 2, r.top + r.height / 2)) {
            scrollIntoViewDeep(el);
            r = topLevelRect(el);
          }
          return { el, r };
        };
        const out = { vw, vh };
        if (request.selector) {
          const { el, r } = await locate(request.selector, !request.noScroll, false);
          flashInteractionHighlight(el);
          const x = Math.round(r.left + r.width / 2);
          const y = Math.round(r.top + r.height / 2);
          Object.assign(out, { x, y, w: Math.round(r.width), h: Math.round(r.height), tag: el.tagName.toLowerCase(), inView: inView(x, y) });
          if (inView(x, y)) {
            const hit = document.elementFromPoint(x, y);
            if (hit && !isSameTarget(el, hit)) { out.occluded = true; out.occludedBy = hit.tagName.toLowerCase(); }
          }
        }
        if (request.dropSelector) {
          const res = await locate(request.dropSelector, !request.dropNoScroll, !!request.dropOptional);
          if (!res) {
            out.endMissing = true;
          } else {
            out.endX = Math.round(res.r.left + res.r.width / 2);
            out.endY = Math.round(res.r.top + res.r.height / 2);
            out.endInView = inView(out.endX, out.endY);
          }
        }
        sendResponse({ result: out });
      } catch (e) {
        sendResponse({ error: e.message });
      }
    })();
    return true;
  }

  // Focus (and optionally select the contents of) a field before trusted typing/keys.
  if (request.action === 'FOCUS_ELEMENT') {
    (async () => {
      try {
        const timeoutMs = request.timeoutMs !== undefined ? request.timeoutMs : 3000;
        let el = null;
        if (request.selector) {
          el = findElement(request.selector);
          if (!el && timeoutMs > 0) el = await waitForElement(request.selector, timeoutMs, 'visible');
          if (!el) throw new Error(notFoundMsg(request.selector));
        } else {
          el = document.activeElement || document.body;
        }
        // Only scroll when the field is actually off-screen: recentring an already
        // visible editor makes canvas apps (draw.io, Figma) jump their viewport.
        const r0 = topLevelRect(el);
        const visible = r0.width > 0 && r0.height > 0 && r0.left < window.innerWidth && r0.top < window.innerHeight
          && r0.left + r0.width > 0 && r0.top + r0.height > 0;
        if (!visible) scrollIntoViewDeep(el);
        flashInteractionHighlight(el);
        if (typeof el.focus === 'function') { try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); } }
        if (request.selectAll) {
          try {
            if (/^(input|textarea)$/i.test(el.tagName) && typeof el.select === 'function') el.select();
            else if (el.isContentEditable) {
              const range = el.ownerDocument.createRange();
              range.selectNodeContents(el);
              const sel = el.ownerDocument.defaultView.getSelection();
              sel.removeAllRanges();
              sel.addRange(range);
            }
          } catch (e) {}
        }
        const r = topLevelRect(el);
        sendResponse({ result: { x: Math.round(r.left + Math.min(r.width / 2, 40)), y: Math.round(r.top + r.height / 2), tag: el.tagName.toLowerCase(), focused: el.ownerDocument.activeElement === el } });
      } catch (e) {
        sendResponse({ error: e.message });
      }
    })();
    return true;
  }

  // Drop real files (sent as base64 from the IDE) onto a drop zone that has no
  // <input type=file>: builds File objects + a DataTransfer and fires
  // dragenter/dragover/drop like the browser does for an OS file drag.
  if (request.action === 'DROP_FILES') {
    (async () => {
      try {
        const timeoutMs = request.timeoutMs !== undefined ? request.timeoutMs : 3000;
        let el = null;
        if (request.selector) {
          el = findElement(request.selector);
          if (!el && timeoutMs > 0) el = await waitForElement(request.selector, timeoutMs, 'visible');
          if (!el) throw new Error(`Drop target not found: ${request.selector}`);
          scrollIntoViewDeep(el);
        } else if (request.x != null && request.y != null) {
          el = document.elementFromPoint(request.x, request.y);
        } else {
          throw new Error('drop_files needs a selector or x/y.');
        }
        if (!el) throw new Error('No element at the drop point.');
        const view = el.ownerDocument.defaultView || window;
        const dt = new view.DataTransfer();
        const names = [];
        for (const f of request.files || []) {
          const bin = atob(f.base64 || '');
          const bytes = new Uint8Array(bin.length);
          for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
          dt.items.add(new view.File([bytes], f.name, { type: f.mimeType || 'application/octet-stream', lastModified: Date.now() }));
          names.push(f.name);
        }
        const tr = topLevelRect(el);
        const cx = tr.left + tr.width / 2;
        const cy = tr.top + tr.height / 2;
        const lr = el.getBoundingClientRect();
        const lx = lr.left + lr.width / 2;
        const ly = lr.top + lr.height / 2;
        try { ensureMcpBadge(); updateVirtualCursor(cx, cy, 'drag'); } catch (e) {}
        flashInteractionHighlight(el);
        const fire = (type) => {
          const ev = new view.DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, clientX: lx, clientY: ly, view });
          el.dispatchEvent(ev);
          return ev;
        };
        fire('dragenter');
        fire('dragover');
        await new Promise((r) => setTimeout(r, 60));
        const drop = fire('drop');
        try { updateVirtualCursor(cx, cy, 'release'); } catch (e) {}
        sendResponse({ result: { status: 'dropped', files: names, target: el.tagName.toLowerCase() + (el.id ? '#' + el.id : ''), accepted: drop.defaultPrevented } });
      } catch (e) {
        sendResponse({ error: e.message });
      }
    })();
    return true;
  }

  // Only an explicit resume (from the background, after the user or an allowed agent
  // resumed) clears the stop flag. A new command no longer silently re-arms automation.
  if (request.action === 'RESUME_AUTOMATION') {
    isAutomationStopped = false;
    window.__XTRADEVPILOT_STOPPED__ = false;
    // Drop the "Stopped / Dismiss" badge; the next command draws a fresh live one.
    const oldBadge = document.getElementById('xtradevpilot-mcp-badge');
    if (oldBadge) oldBadge.remove();
    sendResponse({ result: { resumed: true } });
    return true;
  }

  if (request.action === 'GET_DOM') {
    try {
      const html = secretSafeHTML(document.documentElement);
      sendResponse({ result: html });
    } catch (e) {
      sendResponse({ error: e.message });
    }
    return true;
  }

  if (request.action === 'GET_CLEAN_DOM') {
    try {
      let targetRoot = document.documentElement;
      if (request.rootSelector) {
        const customRoot = findElement(request.rootSelector);
        if (customRoot) {
          targetRoot = customRoot;
        }
      }
      const clone = targetRoot.cloneNode(true);
      // Our own overlay (badge, cursor, HUDs) is not part of the page.
      clone.querySelectorAll('[id^="xtradevpilot-"], [id^="xdp-"]').forEach((n) => n.remove());

      // Remove noisy tags
      const removeTags = ['script', 'style', 'svg', 'iframe', 'noscript', 'path'];
      removeTags.forEach(tag => {
        clone.querySelectorAll(tag).forEach(el => el.remove());
      });

      // Keep crucial automation attributes while stripping styles and noisy classes
      const allElements = clone.querySelectorAll('*');
      const keepAttributes = [
        'id', 'name', 'type', 'value', 'placeholder', 'href', 'role',
        'aria-label', 'aria-describedby', 'data-ph-at-id', 'data-automation-id',
        'for', 'checked', 'selected', 'disabled', 'required'
      ];
      allElements.forEach(el => {
        const attrs = Array.from(el.attributes || []);
        attrs.forEach(attr => {
          if (!keepAttributes.includes(attr.name) && !attr.name.startsWith('data-')) {
            el.removeAttribute(attr.name);
          }
        });
      });

      sendResponse({ result: secretSafeHTML(clone) });
    } catch (e) {
      sendResponse({ error: e.message });
    }
    return true;
  }

  if (request.action === 'DOWNLOAD_PAGE_HTML') {
    try {
      let html = '';
      let selectorUsed = null;
      if (request.selector) {
        const el = findElement(request.selector);
        if (!el) {
          sendResponse({ error: `Element with selector '${request.selector}' not found.` });
          return true;
        }
        selectorUsed = request.selector;
        if (request.clean) {
          const clone = el.cloneNode(true);
          const removeTags = ['script', 'style', 'svg', 'iframe', 'noscript', 'path'];
          removeTags.forEach(tag => {
            clone.querySelectorAll(tag).forEach(item => item.remove());
          });
          html = secretSafeHTML(clone);
        } else {
          html = secretSafeHTML(el);
        }
      } else {
        const doctype = document.doctype ? new XMLSerializer().serializeToString(document.doctype) + '\n' : '<!DOCTYPE html>\n';
        if (request.clean) {
          const clone = document.documentElement.cloneNode(true);
          const removeTags = ['script', 'style', 'svg', 'iframe', 'noscript', 'path'];
          removeTags.forEach(tag => {
            clone.querySelectorAll(tag).forEach(item => item.remove());
          });
          html = doctype + secretSafeHTML(clone);
        } else {
          html = doctype + secretSafeHTML(document.documentElement);
        }
      }

      sendResponse({
        result: {
          html,
          title: document.title || 'Page',
          url: window.location.href,
          selector: selectorUsed,
          length: html.length
        }
      });
    } catch (e) {
      sendResponse({ error: `Download page HTML error: ${e.message}` });
    }
    return true;
  }

  if (request.action === 'COLLECT_SOURCE_URLS') {
    try {
      const scopeRoot = request.selector ? (findElement(request.selector) || document) : document;
      const baseUrl = window.location.href;

      // 1. Collect script URLs and inline scripts
      const scriptUrls = new Set();
      const inlineScripts = [];
      scopeRoot.querySelectorAll('script').forEach((s, idx) => {
        if (s.src) {
          try { scriptUrls.add(new URL(s.src, baseUrl).href); } catch (e) {}
        } else if (s.textContent && s.textContent.trim().length > 0) {
          inlineScripts.push({
            name: `inline-script-${idx + 1}.js`,
            content: s.textContent
          });
        }
      });

      // 2. Collect stylesheets and inline styles
      const styleUrls = new Set();
      const inlineStyles = [];
      scopeRoot.querySelectorAll('link[rel="stylesheet"], link[rel="preload"][as="style"]').forEach(l => {
        if (l.href) {
          try { styleUrls.add(new URL(l.href, baseUrl).href); } catch (e) {}
        }
      });
      scopeRoot.querySelectorAll('style').forEach((s, idx) => {
        if (s.textContent && s.textContent.trim().length > 0) {
          inlineStyles.push({
            name: `inline-style-${idx + 1}.css`,
            content: s.textContent
          });
        }
      });

      // 3. Collect images and inline SVGs
      const imageUrls = new Set();
      const inlineSvgs = [];
      scopeRoot.querySelectorAll('img').forEach(img => {
        const src = img.currentSrc || img.src || img.getAttribute('src');
        if (src && !src.startsWith('data:')) {
          try { imageUrls.add(new URL(src, baseUrl).href); } catch (e) {}
        }
      });
      scopeRoot.querySelectorAll('link[rel*="icon"]').forEach(l => {
        if (l.href && !l.href.startsWith('data:')) {
          try { imageUrls.add(new URL(l.href, baseUrl).href); } catch (e) {}
        }
      });
      scopeRoot.querySelectorAll('svg').forEach((svg, idx) => {
        if (svg.outerHTML && svg.outerHTML.length < 50000) {
          inlineSvgs.push({
            name: `inline-icon-${idx + 1}.svg`,
            content: svg.outerHTML
          });
        }
      });

      // 4. Collect font URLs
      const fontUrls = new Set();
      scopeRoot.querySelectorAll('link[rel="preload"][as="font"]').forEach(l => {
        if (l.href) {
          try { fontUrls.add(new URL(l.href, baseUrl).href); } catch (e) {}
        }
      });

      // 5. Query Resource Timing API for loaded assets (when not restricted to selector)
      if (!request.selector && window.performance && window.performance.getEntriesByType) {
        const resources = window.performance.getEntriesByType('resource');
        for (const res of resources) {
          const name = res.name;
          if (!name || name.startsWith('data:') || name.startsWith('blob:')) continue;
          try {
            const urlObj = new URL(name, baseUrl);
            const pathname = urlObj.pathname.toLowerCase();
            const initiator = res.initiatorType;
            if (initiator === 'script' || pathname.endsWith('.js') || pathname.endsWith('.mjs')) {
              scriptUrls.add(urlObj.href);
            } else if (initiator === 'css' || initiator === 'link' || pathname.endsWith('.css')) {
              styleUrls.add(urlObj.href);
            } else if (initiator === 'img' || /\.(png|jpe?g|gif|webp|ico|svg|avif)$/i.test(pathname)) {
              imageUrls.add(urlObj.href);
            } else if (initiator === 'font' || /\.(woff2?|ttf|otf|eot)$/i.test(pathname)) {
              fontUrls.add(urlObj.href);
            }
          } catch (e) {}
        }
      }

      sendResponse({
        result: {
          baseUrl,
          scripts: Array.from(scriptUrls),
          inlineScripts,
          styles: Array.from(styleUrls),
          inlineStyles,
          images: Array.from(imageUrls),
          inlineSvgs,
          fonts: Array.from(fontUrls)
        }
      });
    } catch (e) {
      sendResponse({ error: `Collect source URLs error: ${e.message}` });
    }
    return true;
  }

  if (request.action === 'GET_AX_TREE') {
    try {
      ensureMcpBadge();
      const axTree = buildAccessibilityTreeRoot(document.body);
      sendResponse({ result: axTree });
    } catch (e) {
      sendResponse({ error: e.message });
    }
    return true;
  }

  if (request.action === 'BATCH_EXECUTE') {
    // Steps: { action: click|type|select|check|uncheck|scroll|wait (or the old
    // CLICK_ELEMENT / TYPE_TEXT), selector, text|value, timeoutMs, waitMs }.
    // Each step waits for its element and reports ok/error; unknown actions and missing
    // elements are errors (they used to be skipped silently). stopOnError stops at the
    // first failing step.
    (async () => {
      try {
        ensureMcpBadge();
        const actions = request.actions || [];
        const steps = [];
        const log = [];
        for (let i = 0; i < actions.length; i++) {
          const item = actions[i] || {};
          const raw = String(item.action || '').toLowerCase();
          const act = { click_element: 'click', type_text: 'type', select_option: 'select' }[raw] || raw;
          const step = { index: i, action: act, selector: item.selector, ok: false };
          try {
            if (isAutomationStopped || window.__XTRADEVPILOT_STOPPED__) throw new Error('Automation was stopped by the user.');
            if (item.waitMs > 0) await new Promise((r) => setTimeout(r, item.waitMs));
            if (act === 'wait') {
              if (item.selector) {
                const w = await waitForElement(item.selector, item.timeoutMs || 5000, item.state || 'visible');
                if (!w) throw new Error(`Timeout waiting for '${item.selector}'`);
              } else {
                await new Promise((r) => setTimeout(r, Math.min(Number(item.ms || item.timeoutMs || 500), 30000)));
              }
            } else if (act === 'scroll' && !item.selector) {
              window.scrollBy({ top: Number(item.amount || 500) * (item.direction === 'up' ? -1 : 1), behavior: 'auto' });
            } else {
              if (!['click', 'type', 'select', 'check', 'uncheck', 'scroll'].includes(act)) throw new Error(`Unsupported action '${item.action}' (use click, type, select, check, uncheck, scroll or wait)`);
              const el = findElement(item.selector) || await waitForElement(item.selector, item.timeoutMs || 2000, 'attached');
              if (!el) throw new Error(notFoundMsg(item.selector));
              flashInteractionHighlight(el);
              const value = item.text !== undefined ? item.text : item.value;
              if (act === 'click') {
                el.click();
              } else if (act === 'type') {
                setNativeValue(el, value == null ? '' : String(value));
              } else if (act === 'select') {
                if (el.tagName.toLowerCase() !== 'select') throw new Error(`${item.selector} is not a <select>`);
                const want = String(value == null ? '' : value).trim().toLowerCase();
                const opt = [...el.options].find((o) => o.value.toLowerCase() === want || o.text.trim().toLowerCase() === want);
                if (!opt) throw new Error(`No option '${value}' in ${item.selector}`);
                el.value = opt.value;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
              } else if (act === 'check' || act === 'uncheck') {
                if (el.checked !== (act === 'check')) el.click();
              } else if (act === 'scroll') {
                el.scrollIntoView({ behavior: 'auto', block: 'center' });
              }
            }
            step.ok = true;
            log.push(`${act} ${item.selector || ''}`.trim());
          } catch (err) {
            step.error = err.message;
          }
          steps.push(step);
          if (!step.ok && request.stopOnError) break;
        }
        const failed = steps.filter((x) => !x.ok).length;
        sendResponse({ result: { total: actions.length, ran: steps.length, succeeded: steps.length - failed, failed, steps, log } });
      } catch (e) {
        sendResponse({ error: e.message });
      }
    })();
    return true;
  }

  if (request.action === 'HIGHLIGHT_ELEMENT') {
    try {
      const el = findElement(request.selector);
      if (el) {
        // Apply styling
        el.style.outline = '4px solid #FF5733';
        el.style.backgroundColor = 'rgba(255, 87, 51, 0.2)';
        el.style.transition = 'all 0.3s ease-in-out';
        
        // Scroll into view
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        
        sendResponse({ result: `Element ${request.selector} successfully highlighted.` });
      } else {
        sendResponse({ error: `Element with selector '${request.selector}' not found.` });
      }
    } catch (e) {
      sendResponse({ error: e.message });
    }
    return true;
  }
  
  if (request.action === 'WAIT_FOR_CLICK') {
    let hoveredElement = null;

    const cleanup = () => {
      document.removeEventListener('mouseover', handleMouseOver, true);
      document.removeEventListener('click', handleClick, true);
      if (hoveredElement) {
        hoveredElement.style.outline = hoveredElement.dataset.oldOutline || '';
        hoveredElement.style.backgroundColor = hoveredElement.dataset.oldBg || '';
      }
    };

    const handleMouseOver = (e) => {
      e.stopPropagation();
      if (hoveredElement) {
        hoveredElement.style.outline = hoveredElement.dataset.oldOutline || '';
        hoveredElement.style.backgroundColor = hoveredElement.dataset.oldBg || '';
      }
      hoveredElement = e.target;
      hoveredElement.dataset.oldOutline = hoveredElement.style.outline;
      hoveredElement.dataset.oldBg = hoveredElement.style.backgroundColor;
      
      hoveredElement.style.outline = '3px solid #3b82f6';
      hoveredElement.style.backgroundColor = 'rgba(59, 130, 246, 0.2)';
    };

    const handleClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      
      clearTimeout(timeoutId);
      cleanup();
      
      const originalClasses = e.target.className || '';
      
      // Extract inline events (like onclick=)
      const inlineEvents = {};
      Array.from(e.target.attributes || []).forEach(attr => {
        if (attr.name.startsWith('on')) {
          inlineEvents[attr.name] = attr.value;
        }
      });

      // Extract important computed styles
      const computed = window.getComputedStyle(e.target);
      const importantStyles = [
        'display', 'position', 'width', 'height', 'margin', 'padding', 'box-sizing',
        'background-color', 'background-image', 'background',
        'color', 'font-family', 'font-size', 'font-weight', 'line-height', 'text-align',
        'border', 'border-radius', 'box-shadow', 'opacity',
        'transform', 'transition', 'animation',
        'flex-direction', 'justify-content', 'align-items', 'gap',
        'grid-template-columns', 'grid-template-rows',
        'z-index', 'cursor'
      ];
      
      const computedStyles = {};
      importantStyles.forEach(prop => {
        const val = computed.getPropertyValue(prop);
        if (val && val !== 'none' && val !== 'normal' && val !== '0px' && val !== 'rgba(0, 0, 0, 0)' && val !== 'auto' && val !== '0s') {
          computedStyles[prop] = val;
        }
      });
      // Always include some basics so we know the core layout
      ['display', 'position', 'width', 'height', 'font-family', 'font-size', 'color', 'background-color'].forEach(prop => {
        computedStyles[prop] = computed.getPropertyValue(prop);
      });

      const clone = e.target.cloneNode(true);
      
      const removeTags = ['script', 'style', 'svg', 'iframe', 'noscript', 'path'];
      removeTags.forEach(tag => {
        clone.querySelectorAll(tag).forEach(el => el.remove());
      });

      const allElements = clone.querySelectorAll('*');
      allElements.forEach(el => {
        el.removeAttribute('class');
        el.removeAttribute('style');
      });
      clone.removeAttribute('class');
      clone.removeAttribute('style');

      const payload = {
        html: secretSafeHTML(clone),
        originalClasses: typeof originalClasses === 'string' ? originalClasses : (originalClasses.baseVal || ''),
        computedStyles,
        inlineEvents
      };

      sendResponse({ result: JSON.stringify(payload) });
    };

    const timeoutId = setTimeout(() => {
      cleanup();
      sendResponse({ error: 'Timeout waiting for user click' });
    }, 59000);

    document.addEventListener('mouseover', handleMouseOver, true);
    document.addEventListener('click', handleClick, true);

    return true;
  }
  
  if (request.action === 'CLICK_ELEMENT') {
    (async () => {
      try {
        const timeoutMs = request.timeoutMs !== undefined ? request.timeoutMs : 3000;
        let el = findElement(request.selector);
        if (!el && timeoutMs > 0) {
          el = await waitForElement(request.selector, timeoutMs, 'visible');
        }
        if (el) {
          flashInteractionHighlight(el);
          el.scrollIntoView({ behavior: 'instant', block: 'center' });
          const rect = el.getBoundingClientRect();
          const clientX = Math.round(rect.left + rect.width / 2);
          const clientY = Math.round(rect.top + rect.height / 2);
          updateVirtualCursor(clientX, clientY, 'click');

          // Synthetic path (background tabs): honour button, click count and modifiers,
          // and fire the events real input would (contextmenu, dblclick). SVG elements
          // have no .click(), so dispatch a click event instead.
          const btnName = String(request.button || 'left');
          const button = btnName === 'right' ? 2 : btnName === 'middle' ? 1 : 0;
          const buttonsMask = button === 2 ? 2 : button === 1 ? 4 : 1;
          const clicks = Math.max(1, Math.min(3, Number(request.clicks) || 1));
          const baseInit = {
            clientX,
            clientY,
            screenX: clientX,
            screenY: clientY,
            button,
            buttons: buttonsMask,
            bubbles: true,
            cancelable: true,
            composed: true,
            view: window,
            ctrlKey: !!request.ctrlKey,
            shiftKey: !!request.shiftKey,
            altKey: !!request.altKey,
            metaKey: !!request.metaKey
          };
          el.dispatchEvent(new PointerEvent('pointerover', { ...baseInit, buttons: 0, pointerId: 1, isPrimary: true, pointerType: 'mouse' }));
          el.dispatchEvent(new MouseEvent('mouseover', { ...baseInit, buttons: 0 }));
          for (let i = 1; i <= clicks; i++) {
            el.dispatchEvent(new PointerEvent('pointerdown', { ...baseInit, detail: i, pointerId: 1, isPrimary: true, pointerType: 'mouse' }));
            el.dispatchEvent(new MouseEvent('mousedown', { ...baseInit, detail: i }));
            if (i === 1 && typeof el.focus === 'function') el.focus();
            el.dispatchEvent(new PointerEvent('pointerup', { ...baseInit, detail: i, pointerId: 1, isPrimary: true, pointerType: 'mouse', buttons: 0 }));
            el.dispatchEvent(new MouseEvent('mouseup', { ...baseInit, detail: i, buttons: 0 }));
            if (button === 2) {
              el.dispatchEvent(new MouseEvent('contextmenu', { ...baseInit, detail: i, buttons: 0 }));
            } else if (button === 0) {
              if (typeof el.click === 'function' && !request.ctrlKey && !request.shiftKey && !request.altKey && !request.metaKey && i === 1) el.click();
              else el.dispatchEvent(new MouseEvent('click', { ...baseInit, detail: i, buttons: 0 }));
            } else {
              el.dispatchEvent(new MouseEvent('auxclick', { ...baseInit, detail: i, buttons: 0 }));
            }
          }
          if (clicks >= 2 && button === 0) el.dispatchEvent(new MouseEvent('dblclick', { ...baseInit, detail: 2, buttons: 0 }));
          sendResponse({ result: `Element ${request.selector} clicked successfully.` });
        } else {
          sendResponse({ error: notFoundMsg(request.selector) });
        }
      } catch (e) {
        sendResponse({ error: e.message });
      }
    })();
    return true;
  }

  if (request.action === 'TYPE_TEXT') {
    (async () => {
      try {
        const timeoutMs = request.timeoutMs !== undefined ? request.timeoutMs : 3000;
        let selector = request.selector;
        let el = null;
        if (selector) {
          el = findElement(selector);
          if (!el && timeoutMs > 0) {
            el = await waitForElement(selector, timeoutMs, 'visible');
          }
        }
        if (!el) {
          if (selector) {
            sendResponse({ error: notFoundMsg(selector) });
            return;
          }
          el = document.activeElement || document.body;
        }
        if (el) {
          flashInteractionHighlight(el);
          if (typeof el.scrollIntoView === 'function') {
            el.scrollIntoView({ behavior: document.visibilityState === 'visible' ? 'smooth' : 'auto', block: 'center' });
          }
          try {
            const r = el.getBoundingClientRect();
            updateVirtualCursor(Math.round(r.left + Math.min(r.width / 2, 40)), Math.round(r.top + r.height / 2), 'click');
          } catch (e) {}
          // append:true keeps what is already there (the synthetic path used to replace it).
          let text = request.text == null ? '' : String(request.text);
          if (request.append) {
            const current = el.isContentEditable ? (el.textContent || '') : (el.value != null ? String(el.value) : '');
            text = current + text;
          }
          setNativeValue(el, text);
          sendResponse({ result: `Typed text into ${selector || (el.tagName ? el.tagName.toLowerCase() : 'activeElement')}` });
        } else {
          sendResponse({ error: notFoundMsg(selector) });
        }
      } catch (e) {
        sendResponse({ error: e.message });
      }
    })();
    return true;
  }

  if (request.action === 'PRESS_KEY') {
    try {
      let selector = request.selector;
      let el = selector ? findElement(selector) : (document.activeElement || document.body);
      if (el) {
        flashInteractionHighlight(el);
        const key = request.key || 'Enter';
        const keyCodeMap = {
          'Enter': 13, 'Tab': 9, 'Escape': 27, 'Backspace': 8, 'Delete': 46,
          'ArrowUp': 38, 'ArrowDown': 40, 'ArrowLeft': 37, 'ArrowRight': 39, 'Space': 32
        };
        const keyCode = keyCodeMap[key] || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);

        const eventInit = {
          key: key,
          code: key,
          keyCode: keyCode,
          which: keyCode,
          bubbles: true,
          cancelable: true,
          composed: true,
          shiftKey: !!request.shiftKey,
          ctrlKey: !!request.ctrlKey,
          altKey: !!request.altKey
        };

        const notCancelled = el.dispatchEvent(new KeyboardEvent('keydown', { ...eventInit, cancelable: true }));
        el.dispatchEvent(new KeyboardEvent('keypress', eventInit));
        el.dispatchEvent(new KeyboardEvent('keyup', eventInit));

        // Real Enter in a text field submits its form ("implicit submission") unless the
        // page cancelled the keydown. A dispatched 'submit' event only ran handlers and
        // never submitted, so search boxes (e.g. Wikipedia) did nothing.
        const textLike = el.tagName === 'INPUT' && !/^(button|submit|reset|checkbox|radio|file|image|color|range)$/i.test(el.type || '');
        if (key === 'Enter' && textLike && el.form && notCancelled) {
          if (typeof el.form.requestSubmit === 'function') el.form.requestSubmit();
          else el.form.submit();
        }

        sendResponse({ result: `Key '${key}' pressed successfully.` });
      } else {
        sendResponse({ error: notFoundMsg(selector) });
      }
    } catch (e) {
      sendResponse({ error: e.message });
    }
    return true;
  }

  if (request.action === 'MOUSE_ACTION') {
    (async () => {
      try {
        // `action` here is the command name; the mouse type travels as subAction.
        // Older bridges drop it, so infer (drag/scroll) and default to a harmless move.
        const kind = request.subAction || request.mouseAction ||
          ((request.endX != null || request.endY != null || request.dropSelector) ? 'drag'
            : (request.deltaX || request.deltaY) ? 'scroll' : 'move');
        const res = await simulateMouseAction({ ...request, action: kind });
        sendResponse({ result: res });
      } catch (e) {
        sendResponse({ error: `Mouse action error: ${e.message}` });
      }
    })();
    return true;
  }

  if (request.action === 'UPLOAD_FILE') {
    try {
      const selector = request.selector || 'input[type="file"]';
      const el = findElement(selector);
      if (!el) {
        sendResponse({ error: `File input not found with selector '${selector}'.` });
        return true;
      }
      const isFileInput = el.tagName.toLowerCase() === 'input' && el.type === 'file';
      const zone = el.closest('[data-ph-at-id*="dropzone"], .dropzone, [class*="dropzone"], [class*="upload"]');
      if (!isFileInput && !zone && /^(input|textarea|select)$/i.test(el.tagName)) {
        sendResponse({ error: `'${selector}' is a <${el.tagName.toLowerCase()}${el.type ? ' type=' + el.type : ''}>, not a file input or drop zone. Use the page's <input type="file"> (or its upload area).` });
        return true;
      }

      // Decode base64 to binary
      const byteCharacters = atob(request.base64);
      const byteNumbers = new Array(byteCharacters.length);
      for (let i = 0; i < byteCharacters.length; i++) {
        byteNumbers[i] = byteCharacters.charCodeAt(i);
      }
      const byteArray = new Uint8Array(byteNumbers);
      const mimeType = request.mimeType || 'application/pdf';
      const fileName = request.fileName || 'document.pdf';
      const blob = new Blob([byteArray], { type: mimeType });
      const file = new File([blob], fileName, { type: mimeType, lastModified: Date.now() });

      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(file);

      // If it's a file input, assign files directly
      if (el.tagName.toLowerCase() === 'input' && el.type === 'file') {
        el.files = dataTransfer.files;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }

      // Also dispatch drag & drop events on the element and any surrounding dropzone container
      const dropTarget = el.closest('[data-ph-at-id*="dropzone"], .dropzone, [class*="dropzone"], [class*="upload"]') || el.parentElement || el;
      const dragOptions = { bubbles: true, cancelable: true, dataTransfer };
      dropTarget.dispatchEvent(new DragEvent('dragenter', dragOptions));
      dropTarget.dispatchEvent(new DragEvent('dragover', dragOptions));
      dropTarget.dispatchEvent(new DragEvent('drop', dragOptions));

      sendResponse({
        result: isFileInput
          ? `Successfully attached file '${fileName}' (${file.size} bytes, ${mimeType}) to '${selector}'.`
          : `'${selector}' is not a file input: dropped '${fileName}' (${file.size} bytes) on it instead. Check that the page accepted it.`
      });
    } catch (e) {
      sendResponse({ error: `Upload error: ${e.message}` });
    }
    return true;
  }

  if (request.action === 'BATCH_FILL_FORM') {
    (async () => {
      try {
        const actions = request.actions || [];
        const results = [];
        let succeeded = 0;
        let failed = 0;

        for (const item of actions) {
          const selector = item.selector;
          const act = item.action || 'type';
          const waitMs = item.waitMs || 0;

          if (waitMs > 0) {
            await new Promise(r => setTimeout(r, waitMs));
          }

          let el = findElement(selector);
          if (!el) {
            el = await waitForElement(selector, 800, 'attached');
          }

          if (!el) {
            results.push({ selector, status: 'failed', error: 'Element not found' });
            failed++;
            continue;
          }

          try {
            if (act === 'type') {
              setNativeValue(el, item.value ?? '');
              results.push({ selector, status: 'succeeded', action: 'type', value: item.value });
              succeeded++;
            } else if (act === 'select') {
              if (el.tagName.toLowerCase() === 'select') {
                el.focus();
                let matched = false;
                el.value = item.value;
                if (el.value === item.value) {
                  matched = true;
                } else {
                  for (let opt of el.options) {
                    if (opt.text.trim().toLowerCase() === String(item.value).trim().toLowerCase() ||
                        opt.value.trim().toLowerCase() === String(item.value).trim().toLowerCase()) {
                      el.value = opt.value;
                      matched = true;
                      break;
                    }
                  }
                }
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                el.dispatchEvent(new Event('blur', { bubbles: true }));
                results.push({ selector, status: 'succeeded', action: 'select', value: el.value, matched });
                succeeded++;
              } else {
                setNativeValue(el, item.value ?? '');
                results.push({ selector, status: 'succeeded', action: 'fallback_type', value: item.value });
                succeeded++;
              }
            } else if (act === 'click' || act === 'check' || act === 'uncheck') {
              if (el.type === 'checkbox' || el.type === 'radio') {
                const targetState = act === 'click' ? !el.checked : (act === 'check');
                if (el.checked !== targetState) {
                  el.click();
                }
              } else {
                el.click();
              }
              results.push({ selector, status: 'succeeded', action: act });
              succeeded++;
            } else {
              results.push({ selector, status: 'failed', error: `Unsupported action: ${act}` });
              failed++;
            }
          } catch (err) {
            results.push({ selector, status: 'failed', error: err.message });
            failed++;
          }
        }

        sendResponse({
          result: {
            total: actions.length,
            succeeded,
            failed,
            details: results
          }
        });
      } catch (e) {
        sendResponse({ error: `Batch fill error: ${e.message}` });
      }
    })();
    return true;
  }

  if (request.action === 'WAIT_FOR_ELEMENT') {
    (async () => {
      try {
        const timeoutMs = request.timeoutMs || 5000;
        const state = request.state || 'visible';
        const el = await waitForElement(request.selector, timeoutMs, state);
        if (el) {
          sendResponse({ result: `Element '${request.selector}' reached state '${state}' successfully.` });
        } else {
          sendResponse({ error: `Timeout (${timeoutMs}ms) waiting for '${request.selector}' to become '${state}'.` });
        }
      } catch (e) {
        sendResponse({ error: e.message });
      }
    })();
    return true;
  }

  if (request.action === 'SMART_SELECT_COMBOBOX') {
    (async () => {
      try {
        const trigger = findElement(request.triggerSelector);
        if (!trigger) {
          sendResponse({ error: `Trigger element not found: ${request.triggerSelector}` });
          return;
        }

        trigger.focus();
        trigger.click();
        await new Promise(r => setTimeout(r, 300));

        // Type into search input (prioritize trigger itself if input, then local search)
        const queryToType = request.searchQuery || (trigger.tagName === 'INPUT' ? request.optionText : null);
        if (queryToType) {
          if (trigger.tagName === 'INPUT' || trigger.tagName === 'TEXTAREA') {
            setNativeValue(trigger, queryToType);
            await new Promise(r => setTimeout(r, 300));
          } else {
            const localSearch = trigger.querySelector('input') || 
              trigger.parentElement?.querySelector('input[type="text"], input[type="search"], input[role="combobox"]');
            if (localSearch) {
              setNativeValue(localSearch, queryToType);
              await new Promise(r => setTimeout(r, 300));
            }
          }
        }

        // Search for matching option in popup list
        const targetText = String(request.optionText).trim().toLowerCase();
        const triggerId = trigger.id || '';
        const candidateSelectors = [
          triggerId ? `div[id*="${triggerId}"][role="option"]` : null,
          'div[id*="react-select"][role="option"]',
          '[role="option"]',
          '[role="listbox"] li',
          'ul li[data-value]',
          '.dropdown-menu li',
          '.select-option',
          '[data-ph-at-id*="option"]'
        ].filter(Boolean);

        let foundOption = null;
        const allItems = [];
        for (const sel of candidateSelectors) {
          const items = document.querySelectorAll(sel);
          for (const item of items) allItems.push(item);
        }

        // Only search visible elements (uses modern checkVisibility to support position:fixed portals)
        const isVisible = (el) => {
          if (typeof el.checkVisibility === 'function') {
            return el.checkVisibility();
          }
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && getComputedStyle(el).display !== 'none';
        };
        const visibleItems = allItems.filter(isVisible);
        const searchList = visibleItems.length > 0 ? visibleItems : allItems;

        // 1. Exact match first
        for (const item of searchList) {
          const text = (item.textContent || '').trim().toLowerCase();
          if (text === targetText) {
            foundOption = item;
            break;
          }
        }

        // 2. Exact word match (e.g. "Yes", "No", "India")
        if (!foundOption) {
          const wordRegex = new RegExp(`\\b${targetText.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}\\b`, 'i');
          for (const item of searchList) {
            const text = (item.textContent || '').trim().toLowerCase();
            if (wordRegex.test(text)) {
              foundOption = item;
              break;
            }
          }
        }

        // 3. Fallback to startsWith only if targetText is at least 3 chars
        if (!foundOption && targetText.length >= 3) {
          for (const item of searchList) {
            const text = (item.textContent || '').trim().toLowerCase();
            if (text.startsWith(targetText)) {
              foundOption = item;
              break;
            }
          }
        }

        // 4. Fallback to substring
        if (!foundOption) {
          for (const item of searchList) {
            const text = (item.textContent || '').trim().toLowerCase();
            if (text.includes(targetText)) {
              foundOption = item;
              break;
            }
          }
        }

        if (foundOption) {
          foundOption.scrollIntoView({ block: 'nearest' });
          foundOption.click();
          sendResponse({ result: `Selected option '${foundOption.textContent.trim()}' for combobox '${request.triggerSelector}'.` });
        } else {
          sendResponse({ error: `Could not find dropdown option matching '${request.optionText}' after opening combobox.` });
        }
      } catch (e) {
        sendResponse({ error: `Smart select combobox error: ${e.message}` });
      }
    })();
    return true;
  }

  if (request.action === 'EXTRACT_JOB_DETAILS') {
    try {
      const url = window.location.href;
      const host = window.location.hostname.toLowerCase();
      
      // Determine ATS Platform
      let platform = 'Unknown';
      if (host.includes('myworkdayjobs.com')) platform = 'Workday';
      else if (host.includes('greenhouse.io') || document.querySelector('[data-qa="job-description"]') || window.gh_jid) platform = 'Greenhouse';
      else if (host.includes('lever.co')) platform = 'Lever';
      else if (host.includes('smartrecruiters.com')) platform = 'SmartRecruiters';
      else if (host.includes('keka.com')) platform = 'Keka';
      else if (host.includes('darwinbox.in')) platform = 'Darwinbox';
      else if (host.includes('linkedin.com')) platform = 'LinkedIn';
      else if (document.querySelector('[data-ph-at-id]') || host.includes('phenom')) platform = 'Phenom People';

      // Title extraction
      let title = '';
      const titleSelectors = [
        'h1',
        '[data-automation-id="jobPostingHeader"]',
        '[data-ph-at-id="job-title"]',
        '.job-title',
        '.top-card-layout__title',
        '.app-title'
      ];
      for (const sel of titleSelectors) {
        const el = document.querySelector(sel);
        if (el && el.textContent.trim()) {
          title = el.textContent.trim();
          break;
        }
      }

      // Company extraction
      let company = '';
      const companySelectors = [
        '[data-automation-id="companyName"]',
        '[data-ph-at-id="company-name"]',
        '.topcard__flavor--bullet',
        '.sub-nav-title',
        'meta[property="og:site_name"]'
      ];
      for (const sel of companySelectors) {
        const el = document.querySelector(sel);
        if (el) {
          company = el.getAttribute('content') || el.textContent.trim();
          if (company) break;
        }
      }
      if (!company) {
        const parts = document.title.split(/[-|–·]/);
        if (parts.length > 1) company = parts[parts.length - 1].trim();
      }

      // Location extraction
      let location = '';
      const locationSelectors = [
        '[data-automation-id="locations"]',
        '[data-ph-at-id="job-location"]',
        '.location',
        '.top-card-layout__first-subline',
        '[data-automation-id="jobPostingLocation"]'
      ];
      for (const sel of locationSelectors) {
        const el = document.querySelector(sel);
        if (el && el.textContent.trim()) {
          location = el.textContent.trim();
          break;
        }
      }

      // Requisition / Job ID
      let jobId = '';
      const jobIdMatch = url.match(/(R-\d+|JR[_-]?\d+|\b\d{6,12}\b|jobSeqNo=\d+)/i) || 
                         document.body.innerText.match(/Requisition\s*ID:?\s*([A-Za-z0-9_-]+)/i);
      if (jobIdMatch) jobId = jobIdMatch[1] || jobIdMatch[0];

      // Description extraction (clean text)
      let descEl = document.querySelector('[data-automation-id="jobPostingDescription"], [data-ph-at-id="job-description"], #job-description, .description, .job-details, main');
      let descriptionText = '';
      if (descEl) {
        const clone = descEl.cloneNode(true);
        clone.querySelectorAll('script, style, svg, nav, header, footer').forEach(e => e.remove());
        descriptionText = clone.innerText.replace(/\n\s*\n/g, '\n').trim().substring(0, 4000);
      } else {
        descriptionText = document.body.innerText.substring(0, 3000);
      }

      // Apply Button / Link
      let applyUrl = '';
      const applyBtn = document.querySelector('a[data-ph-at-id="apply-link"], a[data-automation-id="applyButton"], a[href*="/apply"], a[href*="jobs.lever.co"][href*="/apply"]');
      if (applyBtn && applyBtn.href) {
        applyUrl = applyBtn.href;
      }

      sendResponse({
        result: {
          url,
          platform,
          title,
          company,
          location,
          jobId,
          applyUrl: applyUrl || url,
          descriptionSnippet: descriptionText
        }
      });
    } catch (e) {
      sendResponse({ error: `Job extraction failed: ${e.message}` });
    }
    return true;
  }

  if (request.action === 'MOCK_NETWORK_RESPONSE') {
    window.postMessage({
      type: 'DEVPILOT_ADD_MOCK',
      mock: {
        urlPattern: request.urlPattern,
        responseBody: request.responseBody,
        status: request.status
      }
    }, '*');
    sendResponse({ result: `Mock registered for ${request.urlPattern}` });
    return true;
  }

  if (request.action === 'CLEAR_NETWORK_MOCKS') {
    window.postMessage({ type: 'DEVPILOT_CLEAR_MOCKS' }, '*');
    sendResponse({ result: 'All mocks cleared' });
    return true;
  }
  
  if (request.action === 'INJECT_CSS') {
    try {
      const style = document.createElement('style');
      style.className = 'devpilot-injected-css';
      style.textContent = request.cssString;
      document.head.appendChild(style);
      sendResponse({ result: 'CSS successfully injected.' });
    } catch (e) {
      sendResponse({ error: e.message });
    }
    return true;
  }

  if (request.action === 'TOGGLE_LAYOUT_DEBUG') {
    try {
      const debugId = 'devpilot-layout-debug-style';
      const existing = document.getElementById(debugId);
      if (existing) {
        existing.remove();
        sendResponse({ result: 'Layout debug mode disabled.' });
      } else {
        const style = document.createElement('style');
        style.id = debugId;
        style.textContent = '* { outline: 1px solid rgba(255, 0, 0, 0.5) !important; }';
        document.head.appendChild(style);
        sendResponse({ result: 'Layout debug mode enabled. Elements outlined in red.' });
      }
    } catch (e) {
      sendResponse({ error: e.message });
    }
    return true;
  }
  
  if (request.action === 'GET_WEB_VITALS') {
    try {
      const metrics = { LCP: null, CLS: 0, FCP: null, waterfall: [] };
      
      // Get Core Web Vitals
      const entries = performance.getEntriesByType('paint');
      entries.forEach(entry => {
        if (entry.name === 'first-contentful-paint') {
          metrics.FCP = entry.startTime;
        }
      });

      // Get Network Waterfall (Resource Timings)
      const resources = performance.getEntriesByType('resource');
      metrics.waterfall = resources.map(r => ({
        url: r.name.substring(0, 100) + (r.name.length > 100 ? '...' : ''),
        type: r.initiatorType,
        duration: Math.round(r.duration) + 'ms',
        size: r.transferSize ? Math.round(r.transferSize / 1024) + 'kb' : 'cached/unknown'
      })).filter(r => ['script', 'link', 'css', 'img'].includes(r.type));

      try {
        const observer = new PerformanceObserver((list) => {
          list.getEntries().forEach(entry => {
            if (entry.entryType === 'largest-contentful-paint') {
              metrics.LCP = entry.startTime;
            }
            if (entry.entryType === 'layout-shift' && !entry.hadRecentInput) {
              metrics.CLS += entry.value;
            }
          });
        });
        observer.observe({ type: 'largest-contentful-paint', buffered: true });
        observer.observe({ type: 'layout-shift', buffered: true });
        
        setTimeout(() => {
          observer.disconnect();
          sendResponse({ result: JSON.stringify(metrics) });
        }, 500);
      } catch (e) {
        sendResponse({ result: JSON.stringify({ error: "PerformanceObserver not supported.", metrics }) });
      }
    } catch (e) {
      sendResponse({ error: e.message });
    }
    return true;
  }

  if (request.action === 'RUN_SECURITY_AUDIT') {
    try {
      const issues = [];
      if (window.location.protocol === 'http:' && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') {
        issues.push({ type: 'High', message: 'Page is served over HTTP instead of HTTPS.' });
      }
      
      const forms = document.querySelectorAll('form');
      forms.forEach(form => {
        if (!form.hasAttribute('action') || form.getAttribute('action').startsWith('http:')) {
          issues.push({ type: 'Medium', message: 'Form found with insecure or missing action attribute.' });
        }
      });

      const pwds = document.querySelectorAll('input[type="password"]');
      pwds.forEach(pwd => {
        if (!pwd.hasAttribute('autocomplete')) {
          issues.push({ type: 'Low', message: 'Password input found without autocomplete attribute.' });
        }
      });

      const checkStorage = (storage, name) => {
        for (let i = 0; i < storage.length; i++) {
          const key = storage.key(i);
          const val = storage.getItem(key);
          if (val && typeof val === 'string' && /eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/.test(val)) {
            issues.push({ type: 'High', message: `Potential JWT token found in ${name} [${key}]. Vulnerable to XSS.` });
          }
          if (key.toLowerCase().includes('secret') || key.toLowerCase().includes('password')) {
            issues.push({ type: 'Medium', message: `Potential secret found in ${name} under key: ${key}.` });
          }
        }
      };
      checkStorage(window.localStorage, 'localStorage');
      checkStorage(window.sessionStorage, 'sessionStorage');

      sendResponse({ result: JSON.stringify(issues.length ? issues : [{ type: 'Info', message: 'No obvious security issues found!' }]) });
    } catch (e) {
      sendResponse({ error: e.message });
    }
    return true;
  }

  if (request.action === 'RUN_ACCESSIBILITY_AUDIT') {
    try {
      const issues = [];
      
      const images = document.querySelectorAll('img');
      images.forEach(img => {
        if (!img.hasAttribute('alt')) {
          issues.push({ element: img.outerHTML.substring(0, 100), issue: 'Missing "alt" attribute on image.' });
        }
      });

      const buttons = document.querySelectorAll('button');
      buttons.forEach(btn => {
        const text = btn.innerText || btn.textContent;
        if (!text.trim() && !btn.hasAttribute('aria-label')) {
          issues.push({ element: btn.outerHTML.substring(0, 100), issue: 'Button has no readable text and is missing an "aria-label".' });
        }
      });

      const links = document.querySelectorAll('a');
      links.forEach(a => {
        const text = a.innerText || a.textContent;
        if (!text.trim() && !a.hasAttribute('aria-label')) {
          issues.push({ element: a.outerHTML.substring(0, 100), issue: 'Link has no readable text and is missing an "aria-label".' });
        }
        if (!a.getAttribute('href') || a.getAttribute('href') === '#') {
          issues.push({ element: a.outerHTML.substring(0, 100), issue: 'Link has an empty or "#" href attribute.' });
        }
      });

      const headings = document.querySelectorAll('h1, h2, h3, h4, h5, h6');
      let previousLevel = 0;
      headings.forEach(h => {
        const currentLevel = parseInt(h.tagName.substring(1));
        if (previousLevel !== 0 && currentLevel - previousLevel > 1) {
          issues.push({ element: h.tagName, issue: `Heading skipped a level (jumped from H${previousLevel} to H${currentLevel}).` });
        }
        previousLevel = currentLevel;
      });

      const h1s = document.querySelectorAll('h1');
      if (h1s.length === 0) {
        issues.push({ element: 'Page', issue: 'Missing an <h1> heading.' });
      } else if (h1s.length > 1) {
        issues.push({ element: 'Page', issue: 'Multiple <h1> headings found. Best practice is to have exactly one.' });
      }

      sendResponse({ result: JSON.stringify(issues.length ? issues : [{ issue: 'No obvious accessibility issues found! Great job!' }]) });
    } catch (e) {
      sendResponse({ error: e.message });
    }
    return true;
  }

  if (request.action === 'GET_STORAGE') {
    try {
      const storageData = {
        localStorage: { ...window.localStorage },
        sessionStorage: { ...window.sessionStorage },
        cookie: document.cookie
      };
      sendResponse({ result: storageData });
    } catch (e) {
      sendResponse({ error: e.message });
    }
    return true;
  }

  if (request.action === 'SCROLL_PAGE') {
    try {
      let target = window;
      let isWindow = true;
      if (request.containerSelector) {
        const container = findElement(request.containerSelector);
        if (container) {
          target = container;
          isWindow = false;
        }
      }

      if (request.scrollToSelector) {
        const el = findElement(request.scrollToSelector);
        if (!el) {
          sendResponse({ error: `Scroll target '${request.scrollToSelector}' not found.` });
          return true;
        }
        el.scrollIntoView({ behavior: request.smooth !== false && document.visibilityState === 'visible' ? 'smooth' : 'auto', block: 'center' });
        sendResponse({ result: `Scrolled to element '${request.scrollToSelector}'` });
        return true;
      }

      const amount = request.amount || 500;
      const direction = request.direction || 'down';
      // Smooth scrolling is animated with requestAnimationFrame, which Chrome pauses in
      // hidden tabs, so a background tab never moved. Jump instead when hidden.
      const behavior = request.smooth !== false && document.visibilityState === 'visible' ? 'smooth' : 'auto';

      if (isWindow) {
        if (direction === 'down') window.scrollBy({ top: amount, behavior });
        else if (direction === 'up') window.scrollBy({ top: -amount, behavior });
        else if (direction === 'bottom') window.scrollTo({ top: document.body.scrollHeight, behavior });
        else if (direction === 'top') window.scrollTo({ top: 0, behavior });
      } else {
        if (direction === 'down') target.scrollTop += amount;
        else if (direction === 'up') target.scrollTop -= amount;
        else if (direction === 'bottom') target.scrollTop = target.scrollHeight;
        else if (direction === 'top') target.scrollTop = 0;
      }
      // Chrome dispatches scroll events on the next animation frame, which never comes in
      // a background tab, so infinite-scroll / lazy-load listeners never ran. Fire it.
      if (document.visibilityState !== 'visible') {
        (isWindow ? window : target).dispatchEvent(new Event('scroll', { bubbles: !isWindow }));
        if (isWindow) document.dispatchEvent(new Event('scroll'));
      }

      sendResponse({
        result: {
          direction,
          // Rounded: with page zoom the browser reports fractions (1520.83 at a 1521 bottom).
          scrollX: Math.round(isWindow ? window.scrollX : target.scrollLeft),
          scrollY: Math.round(isWindow ? window.scrollY : target.scrollTop),
          maxScrollY: isWindow
            ? Math.max(0, Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0) - window.innerHeight)
            : Math.max(0, target.scrollHeight - target.clientHeight)
        }
      });
    } catch (e) {
      sendResponse({ error: `Scroll error: ${e.message}` });
    }
    return true;
  }

  if (request.action === 'EXTRACT_STRUCTURED_DATA') {
    try {
      if (request.dataType) request.type = request.dataType; // see the bridge: "type" is lost in relays
      const root = request.targetSelector ? findElement(request.targetSelector) : document;
      if (!root) {
        sendResponse({ error: `Target selector '${request.targetSelector}' not found.` });
        return true;
      }

      let data = [];
      const table = root.tagName && root.tagName.toLowerCase() === 'table' ? root : root.querySelector('table');

      if (table && request.type !== 'cards' && request.type !== 'list') {
        const headers = [];
        const headerEls = table.querySelectorAll('thead th, tr:first-child th, tr:first-child td');
        headerEls.forEach((th, idx) => {
          headers.push(th.textContent.trim() || `column_${idx + 1}`);
        });

        const rowEls = table.querySelectorAll('tbody tr, tr:not(:first-child)');
        rowEls.forEach(tr => {
          const cells = tr.querySelectorAll('td, th');
          if (cells.length > 0) {
            const rowObj = {};
            cells.forEach((td, idx) => {
              const key = headers[idx] || `column_${idx + 1}`;
              const link = td.querySelector('a');
              rowObj[key] = td.textContent.trim();
              if (link && link.href) {
                rowObj[key + '_url'] = link.href;
              }
            });
            data.push(rowObj);
          }
        });
      } else {
        const items = root.querySelectorAll(request.itemSelector || 'li, .card, [class*="item"], [class*="card"], [class*="row"]');
        items.forEach((item, idx) => {
          if (idx > 100) return;
          const heading = item.querySelector('h1, h2, h3, h4, h5, h6, [class*="title"], strong, a');
          const link = item.querySelector('a');
          const text = item.textContent.replace(/\s+/g, ' ').trim();
          if (text) {
            data.push({
              title: heading ? heading.textContent.trim() : `Item ${idx + 1}`,
              text: text.substring(0, 300),
              url: link ? link.href : null
            });
          }
        });
      }

      // Schema.org JSON-LD (products, articles, events...) in auto mode on the whole page.
      const result = { count: data.length, data };
      if (!request.targetSelector && (!request.type || request.type === 'auto' || request.type === 'jsonld')) {
        const jsonLd = [];
        for (const sc of document.querySelectorAll('script[type="application/ld+json"]')) {
          if (jsonLd.length >= 20) break;
          try { const v = JSON.parse(sc.textContent || ''); if (Array.isArray(v)) jsonLd.push(...v.slice(0, 20 - jsonLd.length)); else jsonLd.push(v); } catch (e) {}
        }
        if (jsonLd.length) result.jsonLd = jsonLd;
        if (request.type === 'jsonld') { result.data = jsonLd; result.count = jsonLd.length; }
      }
      sendResponse({ result });
    } catch (e) {
      sendResponse({ error: `Structured data extraction failed: ${e.message}` });
    }
    return true;
  }

  if (request.action === 'ASSERT_ELEMENT_STATE') {
    try {
      const el = findElement(request.selector);
      let condition = (request.condition || '').toLowerCase().trim();
      
      // Normalize aliases
      if (condition === 'visible') condition = 'is_visible';
      else if (condition === 'hidden') condition = 'is_hidden';
      else if (condition === 'enabled') condition = 'is_enabled';
      else if (condition === 'disabled') condition = 'is_disabled';
      else if (condition === 'checked') condition = 'is_checked';
      else if (condition === 'text_contains') condition = 'contains_text';
      else if (condition === 'text_equals') condition = 'equals_text';
      else if (condition === 'exists') condition = 'is_attached';
      else if (condition === 'not_exists') condition = 'is_detached';

      let passed = false;
      let actual = null;

      const isAttached = !!el;
      const isVisible = isAttached && (el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0) && window.getComputedStyle(el).display !== 'none' && window.getComputedStyle(el).visibility !== 'hidden';

      switch (condition) {
        case 'is_visible':
          passed = isVisible;
          actual = isVisible ? 'visible' : 'hidden';
          break;
        case 'is_hidden':
          passed = !isVisible;
          actual = isVisible ? 'visible' : 'hidden';
          break;
        case 'is_enabled':
          passed = isAttached && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
          actual = passed ? 'enabled' : 'disabled';
          break;
        case 'is_disabled':
          passed = isAttached && (!!el.disabled || el.getAttribute('aria-disabled') === 'true');
          actual = passed ? 'disabled' : 'enabled';
          break;
        case 'is_checked':
          passed = isAttached && !!el.checked;
          actual = passed ? 'checked' : 'unchecked';
          break;
        case 'contains_text':
          actual = isAttached ? el.textContent.trim() : null;
          passed = isAttached && String(actual).toLowerCase().includes(String(request.expected).toLowerCase());
          break;
        case 'equals_text':
          actual = isAttached ? el.textContent.trim() : null;
          passed = isAttached && String(actual).toLowerCase() === String(request.expected).toLowerCase();
          break;
        case 'is_attached':
          passed = isAttached;
          actual = isAttached ? 'attached' : 'detached';
          break;
        case 'is_detached':
          passed = !isAttached;
          actual = isAttached ? 'attached' : 'detached';
          break;
        case 'has_value':
          if (isFilledSecret(el)) {
            // No equality checks on a filled credential: they would let an agent guess it.
            sendResponse({ error: '[CREDENTIAL_DENIED] has_value cannot be checked on a field filled from the vault' });
            return true;
          }
          actual = isAttached ? el.value : null;
          passed = isAttached && String(actual) === String(request.expected);
          break;
        case 'has_attribute':
          actual = isAttached ? el.getAttribute(request.expected) : null;
          passed = isAttached && actual !== null;
          if (isFilledSecret(el) && actual !== null) actual = SECRET_MASK;
          break;
        default:
          sendResponse({ error: `Unsupported assertion condition: ${condition}` });
          return true;
      }

      sendResponse({
        result: {
          passed,
          condition,
          selector: request.selector,
          actual,
          expected: request.expected !== undefined ? request.expected : true
        }
      });
    } catch (e) {
      sendResponse({ error: `Assertion error: ${e.message}` });
    }
    return true;
  }

  if (request.action === 'RECORD_FLOW') {
    try {
      if (request.subAction === 'start' && window.__DEVPILOT_RECORDING__) {
        sendResponse({ result: `Already recording (${window.__DEVPILOT_RECORDING__.events.length} steps so far). Call record_user_flow stop to get the test.` });
        return true;
      }
      if (request.subAction === 'start') {
        window.__DEVPILOT_RECORDING__ = {
          events: [],
          startTime: Date.now(),
          startUrl: window.location.href
        };

        const captureListener = (e) => {
          if (!window.__DEVPILOT_RECORDING__) return;
          const target = e.target;
          let selector = '';
          if (target.id) selector = `#${target.id}`;
          else if (target.getAttribute('data-testid')) selector = `[data-testid="${target.getAttribute('data-testid')}"]`;
          else if (target.name) selector = `[name="${target.name}"]`;
          else if (target.className && typeof target.className === 'string') {
            const rawClasses = target.className.trim().split(/\s+/).filter(Boolean);
            const cleanClass = rawClasses.find(c => !c.includes(':') && !c.includes('[') && !c.includes('/'));
            if (cleanClass) {
              selector = `${target.tagName.toLowerCase()}.${cleanClass}`;
            } else if (rawClasses.length > 0) {
              selector = `${target.tagName.toLowerCase()}[class*="${rawClasses[0]}"]`;
            }
          }
          if (!selector) selector = target.tagName.toLowerCase();

          const tag = target.tagName.toLowerCase();
          const inputType = (target.type || '').toLowerCase();
          const toggle = tag === 'input' && (inputType === 'checkbox' || inputType === 'radio');
          if (e.type === 'click') {
            // A checkbox or radio is recorded once, as check/uncheck (its change event is
            // skipped below); clicks on a select or file input add nothing a test needs.
            if (tag === 'select' || (tag === 'input' && inputType === 'file')) return;
            window.__DEVPILOT_RECORDING__.events.push(toggle
              ? { type: target.checked ? 'check' : 'uncheck', selector, timestamp: Date.now() }
              : { type: 'click', selector, timestamp: Date.now() });
          } else if (e.type === 'change' && toggle) {
            return;
          } else if (e.type === 'change' && tag === 'select') {
            window.__DEVPILOT_RECORDING__.events.push({ type: 'select', selector, value: target.multiple ? [...target.selectedOptions].map((o) => o.value) : target.value, timestamp: Date.now() });
          } else if (e.type === 'change' && tag === 'input' && inputType === 'file') {
            window.__DEVPILOT_RECORDING__.events.push({ type: 'files', selector, names: [...(target.files || [])].map((f) => f.name), timestamp: Date.now() });
          } else if (e.type === 'change' || (e.type === 'input' && target.tagName.toLowerCase() === 'textarea')) {
            // Never store what is typed into a password field: the generated test
            // reads it from an environment variable instead.
            const isSecret = (target.type || '').toLowerCase() === 'password' || isFilledSecret(target);
            window.__DEVPILOT_RECORDING__.events.push({
              type: 'type',
              selector,
              value: isSecret ? null : target.value,
              secret: isSecret,
              timestamp: Date.now()
            });
          }
        };

        document.addEventListener('click', captureListener, true);
        document.addEventListener('change', captureListener, true);
        window.__DEVPILOT_RECORDING_LISTENER__ = captureListener;

        sendResponse({ result: 'Interaction recording started. Perform actions in the browser tab.' });
      } else if (request.subAction === 'status' || request.subAction === 'get_steps') {
        const count = window.__DEVPILOT_RECORDING__?.events?.length || 0;
        const events = window.__DEVPILOT_RECORDING__?.events || [];
        sendResponse({ result: { recording: !!window.__DEVPILOT_RECORDING__, count, events } });
      } else if (request.subAction === 'stop') {
        const rec = window.__DEVPILOT_RECORDING__;
        if (window.__DEVPILOT_RECORDING_LISTENER__) {
          document.removeEventListener('click', window.__DEVPILOT_RECORDING_LISTENER__, true);
          document.removeEventListener('change', window.__DEVPILOT_RECORDING_LISTENER__, true);
        }
        window.__DEVPILOT_RECORDING__ = null;

        if (!rec) {
          sendResponse({ error: 'No recording is running in this tab. Call record_user_flow with action "start" first (a page reload also ends a recording).' });
          return true;
        }
        if (rec.events.length === 0) {
          sendResponse({ result: '// No interactions were recorded.' });
          return true;
        }

        let script = `import { test, expect } from '@playwright/test';\n\n`;
        script += `test('recorded user flow', async ({ page }) => {\n`;
        // JSON.stringify gives a valid, escaped JS string literal, so quotes in ids,
        // selectors or typed text can neither break nor inject into the test.
        const lit = (v) => JSON.stringify(String(v == null ? '' : v));
        script += `  await page.goto(${lit(rec.startUrl)});\n\n`;

        let secretN = 0;
        for (const evt of rec.events) {
          if (evt.type === 'click') {
            script += `  await page.click(${lit(evt.selector)});\n`;
          } else if (evt.type === 'check' || evt.type === 'uncheck') {
            script += `  await page.${evt.type}(${lit(evt.selector)});\n`;
          } else if (evt.type === 'select') {
            const v = Array.isArray(evt.value) ? `[${evt.value.map(lit).join(', ')}]` : lit(evt.value);
            script += `  await page.selectOption(${lit(evt.selector)}, ${v});\n`;
          } else if (evt.type === 'files') {
            // The test can't know where the files live: point it at your own copies.
            script += `  await page.setInputFiles(${lit(evt.selector)}, [${(evt.names || []).map((n) => lit('path/to/' + n)).join(', ')}]);\n`;
          } else if (evt.type === 'type') {
            if (evt.secret) {
              secretN++;
              script += `  await page.fill(${lit(evt.selector)}, process.env.XDP_PASSWORD_${secretN} ?? '');\n`;
            } else {
              script += `  await page.fill(${lit(evt.selector)}, ${lit(evt.value)});\n`;
            }
          }
        }
        script += `});\n`;

        sendResponse({ result: { totalActions: rec.events.length, testScript: script } });
      }
    } catch (e) {
      sendResponse({ error: `Record flow error: ${e.message}` });
    }
    return true;
  }

  if (request.action === 'GET_CANVAS_SNAPSHOT') {
    try {
      let canvas = document.querySelector('canvas[data-testid="gpu-canvas"]') || document.querySelector('canvas');
      // As a screenshot fallback, a canvas only stands in for the page when it fills most
      // of the viewport (a canvas app); a small chart or widget is not a screenshot.
      if (canvas && request.realCanvasOnly) {
        const r = canvas.getBoundingClientRect();
        const vw = window.innerWidth || 1, vh = window.innerHeight || 1;
        if ((Math.min(r.width, vw) * Math.min(r.height, vh)) / (vw * vh) < 0.5) canvas = null;
      }
      if (canvas) {
        const dataUrl = canvas.toDataURL('image/png');
        sendResponse({ result: dataUrl });
      } else if (request.realCanvasOnly) {
        sendResponse({ result: null });
      } else {
        const c = document.createElement('canvas');
        c.width = Math.max(window.innerWidth || 1200, 800);
        c.height = Math.max(window.innerHeight || 800, 600);
        const ctx = c.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#141218';
          ctx.fillRect(0, 0, c.width, c.height);
          ctx.fillStyle = '#cfbcff';
          ctx.font = 'bold 22px system-ui, sans-serif';
          ctx.fillText(document.title || 'Browser Viewport', 32, 50);
          ctx.fillStyle = '#cbc4d2';
          ctx.font = '14px monospace';
          ctx.fillText(`URL: ${window.location.href}`, 32, 85);
          ctx.fillStyle = '#948e9c';
          ctx.fillText(`Dimensions: ${c.width}x${c.height} • Captured: ${new Date().toISOString()}`, 32, 115);
        }
        const dataUrl = c.toDataURL('image/png');
        sendResponse({ result: dataUrl });
      }
    } catch (e) {
      sendResponse({ error: `Canvas snapshot error: ${e.message}` });
    }
    return true;
  }

  if (request.action === 'MANAGE_STORAGE') {
    try {
      const storageType = request.storageType === 'session' ? window.sessionStorage : window.localStorage;
      const op = request.operation;
      if (op === 'set') {
        storageType.setItem(request.key, request.value);
        sendResponse({ result: `Storage item '${request.key}' set successfully.` });
      } else if (op === 'get') {
        const val = storageType.getItem(request.key);
        sendResponse({ result: { key: request.key, value: val } });
      } else if (op === 'remove') {
        storageType.removeItem(request.key);
        sendResponse({ result: `Storage item '${request.key}' removed.` });
      } else if (op === 'get_all') {
        const all = {};
        for (let i = 0; i < storageType.length; i++) {
          const k = storageType.key(i);
          all[k] = storageType.getItem(k);
        }
        sendResponse({ result: all });
      } else if (op === 'clear') {
        storageType.clear();
        sendResponse({ result: `Storage cleared.` });
      } else {
        sendResponse({ error: `Unknown storage operation: ${op}` });
      }
    } catch (e) {
      sendResponse({ error: `Storage operation failed: ${e.message}` });
    }
    return true;
  }
});
