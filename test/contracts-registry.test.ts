import assert from "node:assert/strict";
import { test } from "node:test";
import {
  contractDescriptor,
  legacyOperation,
  resolveContract,
  supportsContractEvents,
} from "../server/contracts/registry.ts";

test("built-in aliases resolve to immutable versioned descriptor snapshots", () => {
  for (const [category, count] of [
    ["calendar", 6], ["email", 15], ["messaging", 11], ["filesystem", 17],
  ] as const) {
    const descriptor = contractDescriptor(category)!;
    const { selector, operations } = descriptor;
    assert.equal(selector.major, 1);
    assert.equal(selector.revision, 1);
    assert.match(selector.digest, /^[a-f0-9]{64}$/);
    assert.equal(resolveContract({ ...selector }), descriptor);
    assert.equal(resolveContract({ ...selector, major: 2 }), undefined);
    assert.equal(resolveContract({ ...selector, revision: 2 }), undefined);
    assert.equal(resolveContract({ ...selector, digest: "0".repeat(64) }), undefined);
    assert.equal(operations.length, count);
    assert.ok(Object.isFrozen(descriptor));
    assert.ok(Object.isFrozen(selector));
    assert.ok(Object.isFrozen(operations));
    for (const operation of operations) {
      assert.deepEqual(legacyOperation(operation.name), { contract: descriptor, operation });
      assert.ok(Object.isFrozen(operation));
      assert.ok(Object.isFrozen(operation.inputSchema.definitions));
      assert.ok(Object.isFrozen(operation.outputSchema.definitions));
    }
    assert.equal(supportsContractEvents(category), category !== "filesystem");
  }
  assert.equal(legacyOperation("filesystem.uploads.chunk")?.operation.effect, "staged-chunk");
  assert.equal(legacyOperation("email.messages.send")?.operation.effect, "durable");
  assert.equal(legacyOperation("filesystem.uploads.get")?.operation.effect, "read");
  assert.equal(legacyOperation("constructor"), undefined);
  assert.equal(supportsContractEvents("constructor"), false);
});
