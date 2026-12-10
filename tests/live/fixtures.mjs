// Local test site for the live scenarios (127.0.0.1 only). Every page is plain HTML so
// results can be read back from the DOM / document.title.
import http from 'node:http';

const page = (title, body, head = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${head}</head><body>${body}</body></html>`;

const PAGES = {
  '/form': page('form', `
    <form id="f" onsubmit="event.preventDefault(); document.getElementById('out').textContent='submitted:'+document.getElementById('name').value">
      <label for="name">Name</label><input id="name" name="name">
      <label for="email">Email</label><input id="email" type="email">
      <label for="pw">Password</label><input id="pw" type="password">
      <select id="color"><option value="">pick</option><option value="red">Red</option><option value="blue">Blue</option></select>
      <label><input id="agree" type="checkbox"> I agree</label>
      <textarea id="notes"></textarea>
      <button id="submit" type="submit">Submit</button>
    </form>
    <div id="out"></div>
    <button id="hello" onclick="document.getElementById('out').textContent='hello clicked'">Say hello</button>
    <button onclick="document.title='nth0'">Pick</button><button onclick="document.title='nth1'">Pick</button>
    <input id="keys" onkeydown="window.__keys=(window.__keys||'')+event.key">`),
  '/console': page('console', `<p>console</p><script>console.log('fixture-log-123'); console.warn('fixture-warn'); console.error(new Error('fixture-error'));</script>`),
  '/fetch': page('fetch', `<button id="go" onclick="fetch('/api/echo?x=1',{headers:{Authorization:'Bearer secret-token-xyz'}}).then(r=>r.json()).then(j=>document.getElementById('res').textContent=JSON.stringify(j))">Go</button><div id="res"></div>
    <script>fetch('/api/echo?onload=1',{headers:{Authorization:'Bearer secret-token-xyz'}});</script>`),
  '/iframe': page('iframe', `<iframe id="f" src="/inner" style="width:400px;height:200px"></iframe>`),
  '/inner': page('inner', `<button id="ib" onclick="parent.document.title='iframe-clicked'">Inner button</button>`),
  '/canvas': page('canvas', `<canvas id="c" width="400" height="300" style="border:1px solid #000"></canvas>
    <script>window.__ev=[];const c=document.getElementById('c');for(const t of ['pointerdown','pointerup','click','mousemove'])c.addEventListener(t,e=>window.__ev.push(t+':'+e.isTrusted));</script>`),
  '/long': page('long', `<div style="height:6000px;background:linear-gradient(#fff,#ccc)">top</div><div id="bottom">bottom</div>`),
  '/slow': page('slow', `<div id="wait">waiting</div><script>setTimeout(()=>{const d=document.createElement('div');d.id='late';d.textContent='arrived';document.body.appendChild(d)},1200)</script>`),
  '/table': page('table', `<table id="t"><thead><tr><th>Name</th><th>Price</th></tr></thead><tbody>
    <tr><td>Apple</td><td>1.20</td></tr><tr><td>Banana</td><td>0.50</td></tr><tr><td>Cherry</td><td>3.00</td></tr></tbody></table>`),
  '/a11y': page('a11y', `<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" ><input id="nolabel"><button></button>`),
  '/csp': page('csp', `<p id="p">strict csp</p>`, `<meta http-equiv="Content-Security-Policy" content="script-src 'self'">`),
  '/upload': page('upload', `<input id="file" type="file" onchange="document.getElementById('fn').textContent=this.files[0]&&this.files[0].name"><div id="fn"></div>
    <div id="zone" style="width:300px;height:120px;border:2px dashed #888">drop here</div>
    <script>const z=document.getElementById('zone');z.addEventListener('dragover',e=>e.preventDefault());z.addEventListener('drop',e=>{e.preventDefault();z.textContent='dropped:'+[...e.dataTransfer.files].map(f=>f.name).join(',')})</script>`),
  '/combo': page('combo', `<button id="trigger" aria-haspopup="listbox" onclick="document.getElementById('lb').style.display='block'">Choose fruit</button>
    <ul id="lb" role="listbox" style="display:none"><li role="option" onclick="document.getElementById('trigger').textContent=this.textContent;this.parentNode.style.display='none'">Mango</li><li role="option" onclick="document.getElementById('trigger').textContent=this.textContent;this.parentNode.style.display='none'">Kiwi</li></ul>`),
  '/drag': page('drag', `<div id="src" draggable="true" style="width:80px;height:40px;background:#9cf">drag me</div><div id="dst" style="width:200px;height:100px;border:2px solid #333;margin-top:40px">target</div>
    <script>dst.addEventListener('dragover',e=>e.preventDefault());dst.addEventListener('drop',e=>{e.preventDefault();dst.textContent='got-drop'})</script>`)
};

export function startFixtureServer(port = 42910) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/echo') {
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'fixture_session=abc123secret; Path=/' });
      return res.end(JSON.stringify({ ok: true, q: url.search, real: true }));
    }
    if (url.pathname === '/api/mocked') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ source: 'server' }));
    }
    const html = PAGES[url.pathname];
    if (!html) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${port}` }));
  });
}
