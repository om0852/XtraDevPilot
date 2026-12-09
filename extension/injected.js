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

  window.addEventListener('error', function (event) {
    sendLog('error', ['Uncaught Error:', event.message, 'at', event.filename + ':' + event.lineno]);
  });

  window.addEventListener('unhandledrejection', function (event) {
    sendLog('error', ['Uncaught (in promise) Error:', event.reason]);
  });
})();
