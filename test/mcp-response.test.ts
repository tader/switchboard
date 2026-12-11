import { test } from 'node:test';
import assert from 'node:assert/strict';
import { truncateResponseBody } from '../server/mcp-response.ts';

const items = Array.from({ length: 150 }, (_, id) => ({ id, text: 'x'.repeat(1000) }));
const display = (value: unknown, indent?: number, type = 'application/json') => {
  const body = JSON.stringify(value, null, indent);
  return truncateResponseBody(body, Buffer.byteLength(body), type);
};
const collection = (output: string) => {
  const separator = output.lastIndexOf('\n\nShowing ');
  assert.ok(separator > 0, 'truncation note is outside the JSON body');
  const body = output.slice(0, separator);
  assert.ok(body.length <= 100_000);
  return { body, value: JSON.parse(body), note: output.slice(separator + 2) };
};

test('MCP response: top-level arrays retain the maximum leading items', () => {
  for (const indent of [undefined, 2]) {
    const { body, value, note } = collection(display(items, indent));
    assert.ok(value.length > 0 && value.length < items.length);
    assert.deepEqual(value, items.slice(0, value.length));
    assert.equal(body, JSON.stringify(value, null, indent));
    assert.ok(JSON.stringify(items.slice(0, value.length + 1), null, indent).length > 100_000);
    assert.equal(note, `Showing ${value.length} of 150 items in $; the response was truncated. Use a smaller page size, filters or field selection, and follow the pagination.`);
  }
});

test('MCP response: collection envelopes preserve paging metadata and other arrays', () => {
  for (const key of ['value', 'items', 'data', 'results', 'values', 'records', 'elements', 'entries', 'custom']) {
    const envelope = { '@odata.nextLink': '/records?page=2', nextToken: 'synthetic-cursor', [key]: items, other: [1, 2], total: 150 };
    const indent = key === 'value' ? 2 : undefined;
    const { value, note } = collection(display(envelope, indent));
    const count = value[key].length;
    assert.deepEqual(value, { ...envelope, [key]: items.slice(0, count) });
    assert.match(note, new RegExp(`in \\$\\["${key}"\\]`));
    assert.ok(JSON.stringify({ ...value, [key]: items.slice(0, count + 1) }, null, indent).length > 100_000);
  }
});

test('MCP response: largest array by size is shortened and oversized metadata can be omitted', () => {
  const { value, note } = collection(display({ items: [1, 2, 3], custom: items, description: 'x'.repeat(100_000), nextToken: 'synthetic-cursor' }));
  assert.deepEqual(value.custom, items.slice(0, value.custom.length));
  assert.deepEqual(value.items, [1, 2, 3]);
  assert.equal(value.nextToken, 'synthetic-cursor');
  assert.equal(value.description, undefined);
  assert.match(note, /properties were omitted/);
});

test('MCP response: uncuttable JSON falls back to text with a structure summary', () => {
  const cases: [unknown, RegExp][] = [
    [{ message: 'x'.repeat(100_000) }, /JSON structure: object; top-level keys and array lengths: "message"/],
    [{ message: 'x'.repeat(100_000), empty: [] }, /JSON structure: object; top-level keys and array lengths: "message", "empty" \(0 items\)/],
    [{ value: ['x'.repeat(100_000)], nextToken: 'synthetic-cursor' }, /"value" \(1 items\), "nextToken"/],
    [['x'.repeat(100_000)], /JSON structure: array; length: 1/],
    ['x'.repeat(100_000), /JSON structure: string/],
  ];
  for (const [value, summary] of cases) {
    const body = JSON.stringify(value);
    const output = display(value);
    assert.equal(output.slice(0, 100_000), body.slice(0, 100_000));
    assert.match(output, /\n… \[truncated;/);
    assert.match(output, summary);
    assert.doesNotMatch(output, /Showing /);
  }
});

test('MCP response: small JSON and non-JSON keep their original formatting', () => {
  for (const body of ['{ "value": [1, 2], "nextToken": "synthetic-cursor" }\n', '[]', 'null', 'x'.repeat(100_000)]) {
    assert.equal(truncateResponseBody(body, Buffer.byteLength(body), 'application/json'), body);
  }
  const body = 'x'.repeat(100_001);
  assert.equal(truncateResponseBody(body, body.length, 'text/plain'), `${body.slice(0, 100_000)}\n… [truncated; 100001 bytes in total; narrow the request with filters, field selection or a smaller page size and paginate]`);
  const { value } = collection(display(items, undefined, 'text/plain'));
  assert.deepEqual(value, items.slice(0, value.length), 'JSON is detected even without a JSON content type');
});

test('MCP response: parsing is bounded by bytes and malformed JSON falls back safely', () => {
  const body = JSON.stringify(['界'.repeat(7 * 1024 * 1024)]);
  assert.ok(body.length < 20 * 1024 * 1024);
  const output = truncateResponseBody(body, Buffer.byteLength(body), 'application/json');
  assert.match(output, /body exceeds the 20 MiB parsing limit/);
  assert.doesNotMatch(output, /JSON structure: array/);
  const malformed = '{"items":[' + ' '.repeat(100_000);
  assert.match(truncateResponseBody(malformed, malformed.length, 'application/json'), /invalid JSON/);
  const deep = '['.repeat(10_000) + JSON.stringify('x'.repeat(100_000)) + ']'.repeat(10_000);
  assert.match(truncateResponseBody(deep, deep.length, 'application/json'), /JSON structure: array; length: 1/);
});
