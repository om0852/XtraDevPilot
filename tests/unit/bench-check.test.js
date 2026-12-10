import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { checkReport } from '../../scripts/bench-check.mjs';

const budgets = JSON.parse(fs.readFileSync(new URL('../live/bench-budgets.json', import.meta.url), 'utf8'));
const good = JSON.parse(fs.readFileSync(new URL('../../docs/benchmarks/2026-12-10-live.json', import.meta.url), 'utf8'));

test('the committed benchmark report meets the budgets', () => {
  const { problems, checked } = checkReport(good, budgets);
  assert.deepEqual(problems, []);
  assert.ok(checked > 40);
});

test('a slower tool, a bigger AX tree or a failure is caught', () => {
  const bad = structuredClone(good);
  bad.latency[0].p50 = 999;
  bad.tokens.find((t) => t.page === 'local: big page').axTree = 999999;
  bad.throughput[0].fails = 3;
  const { problems } = checkReport(bad, budgets);
  assert.equal(problems.length, 3, problems.join('\n'));
});

test('a page missing from the report is a problem, not a silent pass', () => {
  const bad = structuredClone(good);
  bad.tokens = bad.tokens.filter((t) => t.page !== 'local: form');
  assert.match(checkReport(bad, budgets).problems.join('\n'), /local: form/);
});

test('an empty or partial report fails instead of passing silently', () => {
  const empty = { toolList: good.toolList, tokens: good.tokens };
  const { problems } = checkReport(empty, budgets);
  assert.ok(problems.some((p) => /latency: missing/.test(p)));
  assert.ok(problems.some((p) => /throughput: missing/.test(p)));
  assert.ok(problems.some((p) => /get_ax_tree missing/.test(p)));
});
