import { test } from 'node:test';
import assert from 'node:assert/strict';
import fixtures from './fixtures/reports-v1.json' with { type: 'json' };
import { formatReport, type Site } from '../shared/reports.ts';

test('version one reports preserve field order and approved evidence', () => {
  for (const [site, expected] of Object.entries(fixtures)) {
    assert.equal(
      formatReport(site as Site, expected, 'status' in expected ? expected.status.value : undefined),
      JSON.stringify(expected, null, 2),
    );
  }
});

test('project only known fields, even with cyclic, oversized or malformed evidence', () => {
  const d: any = { ...fixtures.gateway, message: 'CANARY', plan: 'CANARY', stack: 'CANARY' };
  d.cause = d;
  d.causes = Array(50000).fill({ ...d.causes[0], message: 'CANARY' });
  d.frames = [{ module: 'https://CANARY', line: 1 }, ...Array(100).fill({ module: 'proxy', line: 1, symbol: 'CANARY' })];
  const text = formatReport('gateway', d);
  assert.ok(Buffer.byteLength(text) < 8192);
  assert.doesNotMatch(text, /CANARY/);
  assert.equal(JSON.parse(text).causes.length, 4);
  assert.equal(JSON.parse(text).frames.length, 7);
  for (const input of [null, {}, { ...d, causes: [d] }, { ...d, correlationId: 'CANARY' }])
    assert.equal(formatReport('gateway', input), formatReport('gateway'));
});
