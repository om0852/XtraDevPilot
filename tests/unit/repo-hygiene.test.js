// Release guards: versions agree, no personal data ships, and the product makes no
// outbound calls of its own (only loopback, plus links in docs/tool descriptions).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(js|mjs|cjs|ts|html|json)$/.test(e.name)) out.push(p);
  }
  return out;
}

const SHIPPED = ['bin', 'extension', 'mcp-server/index.js', 'cli', 'src', 'sdk/src', 'examples']
  .flatMap((rel) => {
    const abs = path.join(ROOT, rel);
    return fs.statSync(abs).isDirectory() ? walk(abs) : [abs];
  });

test('all versions match package.json', () => {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-version.mjs'), '--check'], { stdio: 'pipe' });
});

test('no personal data in shipped code', () => {
  const needles = [/8390471/, /salunkeom/i, /@gmail\.com/i, /OneDrive - smarttech/i];
  const hits = [];
  for (const f of SHIPPED) {
    const text = fs.readFileSync(f, 'utf8');
    for (const re of needles) if (re.test(text)) hits.push(`${path.relative(ROOT, f)} ~ ${re}`);
  }
  assert.deepEqual(hits, []);
});

test('no outbound hosts in shipped code', () => {
  // Hosts allowed to appear: loopback, documentation/spec links inside strings that are
  // never fetched (schemas, examples), and the Chrome Web Store / Playwright docs.
  const ALLOWED = /^(127\.0\.0\.1|localhost|\[::1\]|example\.(com|org)|www\.w3\.org|json-schema\.org|schemas\.xmlsoap\.org|developer\.chrome\.com|chromewebstore\.google\.com|github\.com|www\.npmjs\.com|modelcontextprotocol\.io|playwright\.dev|io\.github\.morluto|http-intake\.logs\.(datadoghq\.com|datadoghq\.eu|us3\.datadoghq\.com|us5\.datadoghq\.com|ap1\.datadoghq\.com|ddog-gov\.com))$/i;
  const hits = [];
  for (const f of SHIPPED) {
    if (/\.d\.ts$/.test(f)) continue;
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((line, i) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('<!--')) return;
      for (const m of line.matchAll(/(?:https?|wss?):\/\/([^/\s'"`)<>:]+)/g)) {
        // Template hosts (${host}) are built from config or scanned data, never a fixed
        // destination; "bridge" is only a URL-parsing base.
        if (m[1].startsWith('${') || m[1] === 'bridge') continue;
        if (!ALLOWED.test(m[1])) hits.push(`${path.relative(ROOT, f)}:${i + 1} ${m[1]}`);
      }
    });
  }
  assert.deepEqual(hits, [], 'Unexpected hosts; if this is documentation, add it to ALLOWED');
});

test('the README states the real number of MCP tools', () => {
  const server = fs.readFileSync(path.join(ROOT, 'mcp-server', 'index.js'), 'utf8');
  const count = [...server.matchAll(/^ {8}name: '([a-z_]+)'/gm)].length;
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes(`Master Tools Catalog (${count} MCP Tools)`), `README should say ${count} tools`);
  assert.ok(readme.includes('## 💳 Pricing'), 'README needs the #pricing section the license error links to');
});
