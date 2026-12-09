import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs } from '../../cli/index.js';

test('boolean flags never swallow the next positional', () => {
  assert.deepEqual(parseArgs(['--json', 'status']), { flags: { json: true }, positional: ['status'] });
  assert.deepEqual(parseArgs(['type', '#q', '--json', 'hello']).positional, ['type', '#q', 'hello']);
  assert.equal(parseArgs(['-v']).flags.v, true);
});

test('value flags still take their value', () => {
  const r = parseArgs(['screenshot', '--output', 'a.png', '--tab-id', '7', '--port=42900']);
  assert.equal(r.flags.output, 'a.png');
  assert.equal(r.flags['tab-id'], '7');
  assert.equal(r.flags.port, '42900');
  assert.deepEqual(r.positional, ['screenshot']);
});

test('negative numbers are values, not flags', () => {
  assert.equal(parseArgs(['scroll', '--deltaY', '-200']).flags.deltaY, '-200');
});

test('more boolean flags: --clean, --clear, --raw, --global, --cursor', () => {
  assert.deepEqual(parseArgs(['export-har', '--clear', 'out.har']).positional, ['export-har', 'out.har']);
  assert.deepEqual(parseArgs(['--clean', 'dom']).positional, ['dom']);
  assert.equal(parseArgs(['export-har', '--raw', 'x']).flags.raw, true);
});
