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
    <script>dst.addEventListener('dragover',e=>e.preventDefault());dst.addEventListener('drop',e=>{e.preventDefault();dst.textContent='got-drop'})</script>`),
  // ---- second scenario set ----
  '/widgets': page('widgets', `
    <button aria-label="Close dialog" onclick="document.title='aria-clicked'">X</button>
    <input placeholder="Search products" id="ph" oninput="document.title='ph:'+this.value">
    <span title="Settings gear" onclick="document.title='title-clicked'">⚙</span>
    <svg id="svgbtn" width="60" height="30" onclick="document.title='svg-clicked'"><rect width="60" height="30" fill="#c33"/></svg>
    <div id="dbl" ondblclick="document.title='dbl'">double me</div>
    <div id="ctx" oncontextmenu="event.preventDefault();document.title='ctx'">right me</div>
    <div id="menu" onmouseenter="document.getElementById('sub').style.display='block'">Menu<div id="sub" style="display:none">Submenu item</div></div>
    <button id="dis" disabled onclick="document.title='disabled-fired'">Disabled</button>
    <div id="hid" style="display:none">hidden</div>
    <div id="ce" contenteditable="true"></div>
    <label><input type="radio" name="size" value="s" id="rs"> S</label><label><input type="radio" name="size" value="l" id="rl"> L</label>
    <select id="multi" multiple><option value="a">A</option><option value="b">B</option><option value="c">C</option></select>
    <textarea id="ta"></textarea>
    <input id="uni">
    <div id="swap"><button id="swapbtn" onclick="const d=document.getElementById('swap');d.innerHTML='<button id=swapbtn onclick=&quot;document.title=\\'second\\'&quot;>Again</button>';document.title='first'">Swap</button></div>
    <div id="gone">remove me</div><button id="rm" onclick="document.getElementById('gone').remove()">Remove</button>
    <a id="blank" href="/form?popup=1" target="_blank">open popup</a>
    <div id="shost"></div>
    <script>
      const sr=document.getElementById('shost').attachShadow({mode:'open'});
      sr.innerHTML='<button id="inshadow" onclick="document.title=\\'shadow-clicked\\'">In shadow</button>';
      document.addEventListener('keydown',e=>{ if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){document.title='ctrl-k'} if(e.key==='Escape'){document.title='escaped'} });
    </script>`),
  '/validate': page('validate', `<form id="vf" onsubmit="event.preventDefault();document.title='valid-submit'"><input id="req" required><button id="vs">Send</button></form>
    <input id="ctl" data-val="" oninput="this.dataset.val=this.value">`),
  '/lazy': page('lazy', `<div id="list"></div><div id="box" style="height:200px;overflow:auto;border:1px solid #999"><div style="height:2000px">inner</div><div id="innerEnd">end</div></div>
    <script>let n=0;function more(){for(let i=0;i<20;i++){const d=document.createElement('div');d.className='item';d.style.height='60px';d.textContent='item '+(++n);list.appendChild(d)}}more();
    addEventListener('scroll',()=>{if(innerHeight+scrollY>=document.body.scrollHeight-50&&n<200)more()});</script>`),
  '/cards': page('cards', `<div id="cards">${Array.from({length:12},(_,i)=>`<div class="card"><h3>Product ${i+1}</h3><span class="price">$${(i+1)*3}.99</span><p>Nice product ${i+1}</p></div>`).join('')}</div>
    <ul id="ul">${Array.from({length:8},(_,i)=>`<li>Item ${i+1}</li>`).join('')}</ul>`),
  '/bigtable': page('bigtable', `<table id="bt"><thead><tr><th>ID</th><th>Name</th><th>Score</th></tr></thead><tbody>${Array.from({length:200},(_,i)=>`<tr><td>${i+1}</td><td>Name ${i+1}</td><td>${(i*37)%100}</td></tr>`).join('')}</tbody></table>`),
  '/big': page('big', `<main>${Array.from({length:200},(_,s)=>`<section class="sec-${s}" data-qa="sec-${s}"><h2 class="title text-lg font-bold">Section ${s}</h2>${Array.from({length:12},(_,i)=>`<div class="row flex items-center gap-2" style="padding:2px"><label for="f${s}-${i}">Field ${s}.${i}</label><input id="f${s}-${i}" name="f${s}-${i}" class="input border rounded"><button class="btn btn-primary px-2">Go ${s}.${i}</button></div>`).join('')}<svg width="10" height="10"><circle cx="5" cy="5" r="4"/></svg></section>`).join('')}</main>`),
  '/xframe': page('xframe', `<iframe id="xf" src="http://localhost:42910/inner" style="width:300px;height:100px"></iframe>`),
  '/errors': page('errors', `<script>setTimeout(()=>{ undefinedFunctionCall(); },10); Promise.reject(new Error('unhandled-rejection-xyz'));</script><p>errors</p>`),
  '/post': page('post', `<button id="p" onclick="fetch('/api/echo',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({a:1})}).then(()=>document.title='posted')">Post</button>
    <button id="s500" onclick="fetch('/api/fail').then(r=>document.title='status:'+r.status)">Fail</button>`),
  '/modal': page('modal', `<button id="open" onclick="m.style.display='block'">Open</button><div id="m" style="display:none" onkeydown="if(event.key==='Escape'){this.style.display='none';document.title='modal-closed'}" tabindex="0">Modal <input id="min"></div>`),
  '/unicode': page('unicode', `<p dir="rtl">مرحبا بالعالم</p><p>こんにちは 世界 🚀 naïve café</p><input id="u">`),
};

export function startFixtureServer(port = 42910) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/echo') {
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'fixture_session=abc123secret; Path=/' });
      return res.end(JSON.stringify({ ok: true, q: url.search, real: true }));
    }
    if (url.pathname === '/api/fail') {
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end('{"error":"boom"}');
    }
    if (url.pathname === '/redirect') {
      res.writeHead(302, { location: '/form?redirected=1' });
      return res.end();
    }
    if (url.pathname === '/slowpage') {
      return setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page('slowpage', '<div id="done">loaded late</div>')); }, 2000);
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
