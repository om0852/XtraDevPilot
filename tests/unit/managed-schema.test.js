import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const P = require('../../extension/policy-core.js');
const schema = JSON.parse(fs.readFileSync(new URL('../../extension/managed_schema.json', import.meta.url), 'utf8'));
const manifest = JSON.parse(fs.readFileSync(new URL('../../extension/manifest.json', import.meta.url), 'utf8'));

// Chrome's managed-storage schema accepts only a subset of JSON Schema (14.8 m5).
function chromeSubsetErrors(node, path = '$') {
  const errs = [];
  if (!node || typeof node !== 'object') return [`${path}: not an object`];
  for (const k of ['$ref', 'oneOf', 'anyOf', 'allOf', 'not']) if (k in node) errs.push(`${path}: ${k} is not supported by Chrome`);
  if (typeof node.type !== 'string') errs.push(`${path}: type must be a single string`);
  if (node.type === 'object') {
    if (!node.properties || typeof node.properties !== 'object') errs.push(`${path}: object without properties`);
    else for (const [k, v] of Object.entries(node.properties)) errs.push(...chromeSubsetErrors(v, `${path}.${k}`));
  }
  if (node.type === 'array') {
    if (!node.items || typeof node.items.type !== 'string') errs.push(`${path}: array without items.type`);
    else errs.push(...chromeSubsetErrors(node.items, `${path}[]`));
  }
  return errs;
}

test('managed_schema.json stays inside the JSON Schema subset Chrome accepts', () => {
  assert.deepEqual(chromeSubsetErrors(schema), []);
});

test('the manifest declares the managed schema', () => {
  assert.equal(manifest.storage && manifest.storage.managed_schema, 'managed_schema.json');
});

test('managed_schema.json has exactly the keys of the policy document', () => {
  const keysOf = (spec) => Object.fromEntries(Object.entries(spec).map(([k, v]) => [k, v && typeof v === 'object' ? (v.__listOf ? { '[]': keysOf(v.__listOf) } : keysOf(v)) : true]));
  const schemaKeys = (node) => Object.fromEntries(Object.entries(node.properties).map(([k, v]) => [k, v.type === 'object' ? schemaKeys(v) : (v.type === 'array' && v.items.type === 'object' ? { '[]': schemaKeys(v.items) } : true)]));
  assert.deepEqual(schemaKeys(schema), keysOf(P.SCHEMA_SPEC));
});
