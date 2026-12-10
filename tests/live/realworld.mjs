#!/usr/bin/env node
// Real-world use cases on live websites and AI platforms, in background tabs of the
// user's real Chrome. Read-only except: one search per site, and ONE harmless test
// prompt each to ChatGPT and Gemini ("reply with exactly XDP-OK") when --ai is passed.
// No purchases, posts, settings changes or sign-ins.
//   node tests/live/realworld.mjs [--ai] [--only N] [--server <path>]
// Results go to a temp folder; only pass/fail notes are printed (no page content saved).
import { startHarness, runScenarios, expect, sleep, closeTestTabs } from './harness.mjs';

const AI = process.argv.includes('--ai');
const h = await startHarness();
const { tool, openBg, js } = h;
const ctx = {};
const S = [];
const scenario = (name, fn, opts = {}) => S.push({ n: S.length + 1, name, fn, ...opts });
const until = async (tab, script, ms = 15000, every = 500) => {
  const end = Date.now() + ms;
  let lastErr = null;
  while (Date.now() < end) {
    try { const v = await js(tab, script); lastErr = null; if (v) return v; } catch (e) { lastErr = String(e.message).replace(/\s+/g, ' ').slice(0, 160); }
    await sleep(every);
  }
  // An error is never success: surface it so the test fails with the real reason.
  if (lastErr) throw new Error(lastErr);
  return null;
};
const blockedBy = async (tab) => js(tab, `(() => { const t=(document.title+' '+(document.body&&document.body.innerText||'').slice(0,600)).toLowerCase();
  if (/captcha|unusual traffic|are you a robot|verify you are human|cloudflare|just a moment/.test(t)) return 'bot-check';
  if (/before you continue|consent|accept all/.test(t) && location.host.includes('google')) return 'consent';
  if (/log in|sign in|sign up/.test(t) && !document.querySelector('main')) return 'login-wall';
  return ''; })()`);

scenario('setup: edition', async () => {
  ctx.enterprise = (await tool('license_status')).data.multiAgent === true;
  return `enterprise=${ctx.enterprise}, ai=${AI}`;
});

// ---------------------------------------------------------------- search & read
scenario('Google: type a query, submit, read result titles', async () => {
  const t = await openBg('https://www.google.com/');
  const b = await blockedBy(t); if (b) return `skipped by site: ${b}`;
  const box = 'textarea[name="q"], input[name="q"]';
  expect((await tool('type_text', { selector: box, text: 'model context protocol', tabId: t })).ok, 'type failed');
  await tool('press_key', { key: 'Enter', selector: box, tabId: t });
  const titles = await until(t, "[...document.querySelectorAll('#search a h3')].slice(0,3).map(x=>x.textContent).join(' | ')", 12000);
  if (!titles) { const b2 = await blockedBy(t); if (b2) return `blocked after submit: ${b2}`; }
  expect(titles && titles.length > 5, `no results (${titles})`);
  return `${titles.split(' | ').length} titles read`;
});
scenario('Wikipedia: search, open article, read heading + infobox table', async () => {
  const t = await openBg('https://en.wikipedia.org/wiki/Special:Search');
  // The page's main search form (the header box is a typeahead that handles Enter itself).
  await tool('type_text', { selector: '#search input[name="search"]', text: 'Web browser', tabId: t });
  await tool('press_key', { key: 'Enter', selector: '#search input[name="search"]', tabId: t });
  await until(t, "location.search.includes('search=') || location.pathname !== '/wiki/Special:Search'", 8000);
  // Full-text results page: open the article.
  if (/search=/.test(await js(t, 'location.search'))) await tool('click_element', { selector: '.mw-search-result-heading a, .searchmatch', tabId: t });
  const head = await until(t, "(() => { const h = document.querySelector('#firstHeading'); return h && /browser/i.test(h.textContent) ? h.textContent : '' })()", 12000);
  expect(/browser/i.test(head || ''), `heading: ${head}`);
  const tbl = await tool('extract_structured_data', { type: 'table', tabId: t });
  expect(tbl.ok, tbl.text.slice(0, 160));
  ctx.wiki = t;
  return `heading "${head}", table ${tbl.bytes} bytes`;
});
scenario('Wikipedia: follow a link by its text', async () => {
  const r = await tool('click_text', { text: 'Mosaic', contains: true, tabId: ctx.wiki, timeoutMs: 3000 });
  expect(r.ok, r.text.slice(0, 160));
  const url = await until(ctx.wiki, "location.pathname !== '/wiki/Web_browser' && location.pathname", 8000);
  expect(url, 'did not navigate');
  return `now on ${url}`;
});
scenario('Hacker News: top stories as structured data', async () => {
  const t = await openBg('https://news.ycombinator.com/');
  const titles = await js(t, "[...document.querySelectorAll('.titleline > a')].length");
  const r = await tool('extract_structured_data', { type: 'auto', tabId: t });
  expect(titles >= 20 && r.ok, `titles=${titles}`);
  return `${titles} stories, structured ${r.bytes} bytes`;
});
scenario('MDN: read a docs page (title, sections, code samples)', async () => {
  // MDN's /search?q= page no longer lists results (even in a visible tab), so read a page.
  const t = await openBg('https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API');
  const w = await tool('wait_for_element', { selector: 'h1', timeoutMs: 10000, tabId: t });
  expect(w.ok, w.text.slice(0, 200));
  const info = await js(t, "JSON.stringify({ h1: document.querySelector('h1').textContent.trim(), h2: document.querySelectorAll('h2').length, code: document.querySelectorAll('pre').length })");
  const d = JSON.parse(info);
  expect(/fetch/i.test(d.h1) && d.h2 > 2, info);
  return `${d.h1}: ${d.h2} sections, ${d.code} code blocks`;
});
scenario('GitHub: read a public repo (README headings, files)', async () => {
  const t = await openBg('https://github.com/om0852/XtraDevPilot');
  const info = await until(t, "(() => { const hs=[...document.querySelectorAll('article h1, article h2')].length; const files=[...document.querySelectorAll('[aria-labelledby=\"folders-and-files\"] a, table a.Link--primary')].length; return hs||files ? hs+'/'+files : '' })()", 12000);
  expect(info, 'no README/files found');
  return `README headings/files: ${info}`;
});
scenario('npm: read the published xtradevpilot version', async () => {
  const t = await openBg('https://www.npmjs.com/package/xtradevpilot');
  const b = await blockedBy(t); if (b) return `skipped by site: ${b}`;
  const v = await until(t, "(document.body.innerText.match(/\\b2\\.9\\.\\d+\\b/)||[])[0]", 12000);
  expect(v, 'version not found');
  return `page shows ${v}`;
});
scenario('Stack Overflow: read top JavaScript questions', async () => {
  const t = await openBg('https://stackoverflow.com/questions/tagged/javascript?tab=Votes');
  const b = await blockedBy(t); if (b) return `skipped by site: ${b}`;
  const n = await until(t, "document.querySelectorAll('.s-post-summary--content-title a, h3 a.s-link').length", 12000);
  expect(n > 5, `questions=${n}`);
  return `${n} questions`;
});
scenario('Amazon.in: product search, read first titles + prices', async () => {
  const t = await openBg('https://www.amazon.in/s?k=usb+c+cable');
  const b = await blockedBy(t); if (b) return `skipped by site: ${b}`;
  const n = await until(t, "document.querySelectorAll('[data-component-type=\"s-search-result\"] h2').length", 15000);
  const prices = await js(t, "document.querySelectorAll('[data-component-type=\"s-search-result\"] .a-price-whole').length");
  expect(n > 3, `results=${n}`);
  return `${n} products, ${prices} prices`;
});
scenario('Flipkart: product search results', async () => {
  const t = await openBg('https://www.flipkart.com/search?q=headphones');
  const b = await blockedBy(t); if (b) return `skipped by site: ${b}`;
  const n = await until(t, "document.querySelectorAll('a[href*=\"/p/\"]').length", 15000);
  expect(n > 3, `results=${n}`);
  return `${n} product links`;
});
scenario('Google Translate: translate text and read the output', async () => {
  // Translate renders its output only when visible: ask for visible emulation.
  const t = await openBg('https://translate.google.com/?sl=en&tl=hi&text=good%20morning&op=translate', { emulateVisible: true });
  const b = await blockedBy(t); if (b) return `skipped by site: ${b}`;
  const out = await until(t, "(() => { const e=document.querySelector('[jsname=\"W297wb\"], span[lang=\"hi\"]'); return e && e.textContent.trim() })()", 15000);
  expect(out, 'no translation');
  return `got ${out.length} chars of Hindi`;
});
scenario('Google Maps: search places, read the result list', async () => {
  const t = await openBg('https://www.google.com/maps/search/coffee+near+Pune');
  const b = await blockedBy(t); if (b) return `skipped by site: ${b}`;
  const n = await until(t, "document.querySelectorAll('[role=\"feed\"] a[href*=\"/maps/place/\"]').length", 20000);
  expect(n > 2, `places=${n}`);
  return `${n} places (map itself is a canvas)`;
});
scenario('BBC News: read headlines', async () => {
  const t = await openBg('https://www.bbc.com/news');
  const n = await until(t, "document.querySelectorAll('h2').length", 12000);
  expect(n > 5, `headlines=${n}`);
  return `${n} headlines`;
});
scenario('Weather site: read current conditions (wttr.in text)', async () => {
  const t = await openBg('https://wttr.in/Pune?format=3');
  const txt = await until(t, "document.body && document.body.innerText.trim()", 12000);
  expect(txt && /pune/i.test(txt), `got "${(txt || '').slice(0, 40)}"`);
  return 'one-line weather read';
});
scenario('Form on a real site: httpbin form, fill + submit, read echo', async () => {
  const t = await openBg('https://httpbin.org/forms/post');
  const r = await tool('batch_execute', { tabId: t, actions: [
    { action: 'type', selector: 'input[name="custname"]', text: 'XtraDevPilot Test' },
    { action: 'type', selector: 'input[name="custemail"]', text: 'test@example.com' },
    { action: 'check', selector: 'input[value="medium"]' },
    { action: 'check', selector: 'input[value="cheese"]' },
    { action: 'type', selector: 'textarea[name="comments"]', text: 'automated test' },
    { action: 'click', selector: 'text=Submit order' }] });
  expect(r.ok && r.data.failed === 0, r.text.slice(0, 200));
  const echo = await until(t, "document.body.innerText.includes('XtraDevPilot Test') && document.body.innerText.includes('cheese')", 12000);
  expect(echo, 'echo page did not show the submitted values');
  return 'filled 6 fields, submitted, echo verified';
});
scenario('Token check on real pages: clean DOM vs raw DOM', async () => {
  const raw = await tool('get_dom_snapshot', { tabId: ctx.wiki });
  const clean = await tool('get_clean_dom_snapshot', { tabId: ctx.wiki });
  const ax = await tool('get_ax_tree', { tabId: ctx.wiki });
  return `Wikipedia article: raw ${raw.bytes} B, clean ${clean.bytes} B (-${Math.round((1 - clean.bytes / raw.bytes) * 100)}%), ax ${ax.bytes} B`;
});

// ---------------------------------------------------------------- AI platforms
const ai = { needsAi: true };
async function askAi(name, url, composer, sendBtn, replySel) {
  const t = await openBg(url);
  const b = await blockedBy(t); if (b) return `skipped by site: ${b}`;
  const box = await until(t, `!!document.querySelector(${JSON.stringify(composer)})`, 20000);
  if (!box) {
    const signedOut = await js(t, "/log in|sign in/i.test(document.body.innerText.slice(0,2000))");
    return signedOut ? 'not signed in: composer not available' : 'composer not found (UI changed?)';
  }
  const before = await js(t, `document.querySelectorAll(${JSON.stringify(replySel)}).length`);
  const typed = await tool('type_text', { selector: composer, text: 'This is an automated test. Reply with exactly: XDP-OK', tabId: t });
  expect(typed.ok, typed.text.slice(0, 160));
  await sleep(500);
  // Enter is what a person presses; the send button is the fallback.
  await tool('press_key', { key: 'Enter', selector: composer, tabId: t });
  await sleep(1500);
  const stillThere = await js(t, `(() => { const e=document.querySelector(${JSON.stringify(composer)}); return e ? /XDP-OK/.test(e.innerText||e.value||'') : false })()`);
  if (stillThere) await tool('click_element', { selector: sendBtn, tabId: t, timeoutMs: 4000 });
  const reply = await until(t, `(() => { const r=[...document.querySelectorAll(${JSON.stringify(replySel)})]; if (r.length <= ${before}) return ''; const last=r[r.length-1].innerText||''; return /XDP-OK/.test(last) ? last.trim().slice(0,40) : '' })()`, 60000, 1000);
  if (!reply) {
    const stuck = await js(t, `(() => { const e=document.querySelector(${JSON.stringify(composer)}); return e ? (e.innerText||e.value||'').slice(0,60) : '' })()`);
    throw new Error(stuck ? `prompt stayed in the composer, not sent ("${stuck}")` : 'no XDP-OK reply within 60 s');
  }
  return `${name} replied "${reply}"`;
}
scenario('ChatGPT: send a test prompt and read the reply', async () => askAi('ChatGPT', 'https://chatgpt.com/',
  '#prompt-textarea', 'button[data-testid="send-button"], #composer-submit-button', '[data-message-author-role="assistant"]'), ai);
scenario('Gemini: send a test prompt and read the reply', async () => askAi('Gemini', 'https://gemini.google.com/app',
  'rich-textarea .ql-editor, div[contenteditable="true"][role="textbox"]', 'button[aria-label*="Send"], button.send-button', 'model-response, message-content'), ai);

// Close each case's tabs as soon as it ends (Wikipedia stays open for the next cases),
// so a run never piles up 20 heavy sites in the background.
const keep = () => new Set([ctx.wiki].filter(Boolean));
const withCleanup = (s) => ({ ...s, fn: async () => {
  const before = new Set(h.opened);
  try { return await s.fn(); } finally {
    // this case's tabs, and any tab the site opened from them (popups, target=_blank)
    await closeTestTabs(tool, new Set([...h.opened].filter((id) => !before.has(id))), null, keep());
    for (const id of [...h.opened]) if (!before.has(id) && !keep().has(id)) h.opened.delete(id);
  }
} });
const S2 = S.map((s) => withCleanup(s.needsAi && !AI ? { ...s, fn: async () => 'skipped (run with --ai)' } : s));
const results = await runScenarios(S2, h, ctx);
await h.close();
process.exit(results.some((r) => r.status === 'FAIL') ? 1 : 0);
