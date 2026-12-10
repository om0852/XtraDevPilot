// Confirmation window (design 6.2, 14.10 R2). An extension page in its own window, so page
// scripts can neither see nor click it. The open port keeps the service worker alive while
// the user decides; closing the window counts as Deny.
(() => {
  const reqId = new URLSearchParams(location.search).get('req') || '';
  const port = chrome.runtime.connect({ name: 'xdp-confirm:' + reqId });
  const text = (el, s) => { el.textContent = s == null ? '' : String(s); };
  let answered = false;
  const answer = (choice) => {
    if (answered) return;
    answered = true;
    chrome.runtime.sendMessage({ type: 'XDP_CONFIRM_RESULT', reqId, choice }, () => { void chrome.runtime.lastError; window.close(); });
  };

  chrome.storage.session.get(['xdp.confirm.' + reqId], (got) => {
    const req = got && got['xdp.confirm.' + reqId];
    const items = document.getElementById('items');
    if (!req) { text(items, 'This request has expired.'); setTimeout(() => window.close(), 1500); return; }
    for (const it of req.items || []) {
      const box = document.createElement('div');
      for (const [label, value] of [['Action', it.tool], ['Category', it.category], ['Site', it.origin || 'files on this computer']]) {
        const row = document.createElement('div');
        row.className = 'row';
        const b = document.createElement('b'); text(b, label);
        const c = document.createElement('code'); text(c, value);
        row.append(b, c);
        box.append(row);
      }
      items.append(box);
    }
    text(document.getElementById('args'), req.argsSummary || '(none)');
    const deadline = (req.createdAt || Date.now()) + 60000;
    const timer = document.getElementById('timer');
    const tick = () => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      text(timer, `Denied automatically in ${left}s`);
      if (left <= 0) answer('deny'); else setTimeout(tick, 500);
    };
    tick();
  });

  document.getElementById('once').addEventListener('click', () => answer('once'));
  document.getElementById('session').addEventListener('click', () => answer('session'));
  document.getElementById('deny').addEventListener('click', () => answer('deny'));
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') answer('deny'); });
  void port;
})();
