(function () {
  // Re-injection guard: never wrap console/fetch twice.
  if (window.__xdpInjectedLoaded) return;
  window.__xdpInjectedLoaded = true;
  const originalConsole = {
    log: console.log,
    warn: console.warn,
    error: console.error,
    info: console.info
  };

  // Errors stringify to "{}", and circular objects or BigInts throw, which used to drop
  // the whole log line. Keep it short and never throw.
  function safeText(a) {
    if (a instanceof Error) return `${a.name}: ${a.message}`;
    if (typeof a !== 'object' || a === null) return String(a);
    try {
      const seen = new WeakSet();
      const out = JSON.stringify(a, (k, v) => {
        if (typeof v === 'bigint') return v.toString() + 'n';
        if (v instanceof Error) return `${v.name}: ${v.message}`;
        if (typeof v === 'object' && v !== null) { if (seen.has(v)) return '[Circular]'; seen.add(v); }
        return v;
      });
      return out && out.length > 2000 ? out.slice(0, 2000) + '…' : String(out);
    } catch (e) {
      return Object.prototype.toString.call(a);
    }
  }

  function sendLog(level, args) {
    try {
      const text = args.map(safeText).join(' ');
      window.postMessage({ type: 'DEVPILOT_CONSOLE_LOG', level, text, timestamp: Date.now() }, '*');
    } catch (e) { }
  }

  console.log = function (...args) { sendLog('log', args); originalConsole.log.apply(console, args); };
  console.warn = function (...args) { sendLog('warn', args); originalConsole.warn.apply(console, args); };
  console.error = function (...args) { sendLog('error', args); originalConsole.error.apply(console, args); };
  console.info = function (...args) { sendLog('info', args); originalConsole.info.apply(console, args); };

  let activeMocks = [];
  const originalFetch = window.fetch;
  window.fetch = async function(...args) {
    const url = typeof args[0] === 'string' ? args[0] : (args[0] instanceof Request ? args[0].url : String(args[0]));
    const mock = activeMocks.find(m => url.includes(m.urlPattern));
    if (mock) {
      originalConsole.info(`[DevPilot] Intercepted and mocked fetch request to: ${url}`);
      return new Response(mock.responseBody, {
        status: mock.status || 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return originalFetch.apply(this, args);
  };

  window.addEventListener('message', async (event) => {
    if (event.source !== window) return;
    if (event.data && event.data.type === 'DEVPILOT_ADD_MOCK') {
      activeMocks.push(event.data.mock);
      originalConsole.info(`[DevPilot] Added mock for: ${event.data.mock.urlPattern}`);
    }
    if (event.data && event.data.type === 'DEVPILOT_CLEAR_MOCKS') {
      activeMocks = [];
      originalConsole.info(`[DevPilot] Cleared all network mocks`);
    }
    // execute_script no longer travels through window.postMessage (the page could read
    // and forge it); background.js runs it with chrome.scripting in the MAIN world.
  });

  // Dialogs and popups. Each one is reported to the agent on its next result. On agent
  // tabs the extension sets a policy that answers dialogs without showing them: a native
  // dialog in a visible tab blocks the page until someone clicks it.
  let dialogPolicy = null; // { accept, promptText } or null = show the native dialog
  const nativeAlert = window.alert, nativeConfirm = window.confirm, nativePrompt = window.prompt, nativeOpen = window.open;
  const clip = (s) => { try { return String(s == null ? '' : s).slice(0, 300); } catch (e) { return ''; } };
  const pageEvent = (ev) => { try { window.postMessage({ type: 'DEVPILOT_PAGE_EVENT', event: ev }, '*'); } catch (e) { } };
  // A native dialog that returns at once was never shown: Chrome drops dialogs from
  // background tabs (confirm answers false, prompt null).
  const how = (t0) => (Date.now() - t0 < 25 ? 'suppressed' : 'answered by the user');
  window.alert = function (message) {
    if (dialogPolicy) { pageEvent({ kind: 'dialog', type: 'alert', message: clip(message), handled: 'auto' }); return undefined; }
    const t0 = Date.now(); const r = nativeAlert.apply(window, arguments);
    pageEvent({ kind: 'dialog', type: 'alert', message: clip(message), handled: how(t0) });
    return r;
  };
  window.confirm = function (message) {
    if (dialogPolicy) { const r = !!dialogPolicy.accept; pageEvent({ kind: 'dialog', type: 'confirm', message: clip(message), handled: 'auto', result: r }); return r; }
    const t0 = Date.now(); const r = nativeConfirm.apply(window, arguments);
    pageEvent({ kind: 'dialog', type: 'confirm', message: clip(message), handled: how(t0), result: r });
    return r;
  };
  window.prompt = function (message, defaultValue) {
    if (dialogPolicy) {
      const r = dialogPolicy.accept ? String(dialogPolicy.promptText != null ? dialogPolicy.promptText : (defaultValue != null ? defaultValue : '')) : null;
      pageEvent({ kind: 'dialog', type: 'prompt', message: clip(message), handled: 'auto', result: r == null ? null : clip(r) });
      return r;
    }
    const t0 = Date.now(); const r = nativePrompt.apply(window, arguments);
    pageEvent({ kind: 'dialog', type: 'prompt', message: clip(message), handled: how(t0), result: r == null ? null : clip(r) });
    return r;
  };
  window.open = function (...args) {
    const w = nativeOpen.apply(this === undefined ? window : this, args);
    // Opened popups are reported by the extension with their tab id; blocked ones only here.
    if (!w) pageEvent({ kind: 'popup_blocked', url: clip(args[0]) });
    return w;
  };
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.type !== 'DEVPILOT_DIALOG_POLICY') return;
    const p = event.data.policy;
    dialogPolicy = p && typeof p === 'object' ? { accept: !!p.accept, promptText: p.promptText != null ? String(p.promptText) : null } : null;
  });

  window.addEventListener('error', function (event) {
    sendLog('error', ['Uncaught Error:', event.message, 'at', event.filename + ':' + event.lineno]);
  });

  window.addEventListener('unhandledrejection', function (event) {
    sendLog('error', ['Uncaught (in promise) Error:', event.reason]);
  });
})();
