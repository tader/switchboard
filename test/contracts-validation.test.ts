import { test } from "node:test";
import assert from "node:assert/strict";
import { ContractValidators, MAX_CONTRACT_VALIDATORS, MAX_CONTRACT_SCHEMA_BYTES } from "../server/contracts/validation.ts";
import { filesystemOperations } from "../server/contracts/filesystem-schema.ts";

test("deserialized peer schemas reuse one validator while preserving validation", () => {
  const validators = new ContractValidators();
  const schema = filesystemOperations["filesystem.uploads.chunk"].inputSchema;
  const expected = validators.get(schema);
  const args = { rootId: "rw", transferId: "fixture", offset: "0", data: "eA==", sha256: "a".repeat(64) };
  for (let i = 0; i < 2000; i++) {
    const fresh = JSON.parse(JSON.stringify(schema));
    const validate = validators.get(fresh);
    assert.equal(validate, expected);
    assert.equal(validate(args), true);
    assert.equal(validate({ ...args, offset: "-1" }), false);
  }
  assert.equal(validators.size, 1);
  assert.equal(validators.schemaBytes, Buffer.byteLength(JSON.stringify(schema)));
});

test("equivalent key order shares validation but changed binding constraints do not", () => {
  const validators = new ContractValidators();
  const first = validators.get({ type: "string", maxLength: 4 });
  assert.equal(validators.get({ maxLength: 4, type: "string" }), first);
  const changed = validators.get({ type: "string", maxLength: 2 });
  assert.notEqual(changed, first);
  assert.equal(first("four"), true);
  assert.equal(changed("four"), false);
  assert.equal(validators.size, 2);
});

test("schema churn evicts whole compiler entries and keeps recently used validators", () => {
  const validators = new ContractValidators();
  const firstSchema = { type: "integer", maximum: 0 };
  const first = validators.get(firstSchema);
  const recent = validators.get({ type: "integer", maximum: 1 });
  for (let i = 2; i < MAX_CONTRACT_VALIDATORS + 2; i++) {
    assert.equal(validators.get({ maximum: 1, type: "integer" }), recent);
    const validate = validators.get({ type: "integer", maximum: i });
    assert.equal(validate(i), true);
    assert.equal(validate(i + 1), false);
    assert.ok(validators.size <= MAX_CONTRACT_VALIDATORS);
    assert.ok(validators.schemaBytes <= MAX_CONTRACT_SCHEMA_BYTES);
  }
  assert.notEqual(validators.get(firstSchema), first);
  assert.equal(validators.get({ type: "integer", maximum: 1 }), recent);
});

test("schema source bytes are bounded independently of entry count", () => {
  const validators = new ContractValidators();
  const large = { type: "string", description: "x".repeat(MAX_CONTRACT_SCHEMA_BYTES / 2) };
  const first = validators.get(large);
  const second = validators.get({ ...large, description: "y".repeat(MAX_CONTRACT_SCHEMA_BYTES / 2) });
  assert.equal(validators.size, 1);
  assert.ok(validators.schemaBytes <= MAX_CONTRACT_SCHEMA_BYTES);
  assert.notEqual(validators.get(large), first);
  assert.equal(second("ok"), true);
  const oversized = validators.get({ type: "string", description: "z".repeat(MAX_CONTRACT_SCHEMA_BYTES) });
  assert.equal(oversized("ok"), true);
  assert.equal(validators.size, 1);
  assert.ok(validators.schemaBytes <= MAX_CONTRACT_SCHEMA_BYTES);
});
