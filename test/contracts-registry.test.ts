import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bindLegacyOperation,
  contractDescriptor,
  legacyOperation,
  resolveContract,
  supportsContractEvents,
} from "../server/contracts/registry.ts";

test("built-in aliases resolve to immutable versioned descriptor snapshots", () => {
  for (const [category, count, digest] of [
    ["calendar", 6, "6073d28c54ccc868711c0c8cd6cc0be40417031e576da5c457696f0a30658dda"],
    ["email", 15, "d83bb034bdb87f2403d9a327cf5f3dcc69406d80e77eb59b1e0b56cfdac1773c"],
    ["messaging", 11, "4dad08656ced9f6d39c50c117e5bb33f3a88b72c88e134869e4439b76c1ee820"],
    ["filesystem", 20, "cae422921cc3e290d6a71af9968bb665ec2a1e7559ab4a57a9c4f3ac78f73f12"],
  ] as const) {
    const descriptor = contractDescriptor(category)!;
    const { selector, operations } = descriptor;
    assert.equal(selector.major, 1);
    assert.equal(selector.revision, category === "filesystem" ? 2 : 1);
    assert.equal(selector.digest, digest);
    assert.equal(resolveContract({ id: category, major: 1, revision: selector.revision, digest }), descriptor);
    assert.equal(resolveContract({ ...selector, major: 2 }), undefined);
    assert.equal(resolveContract({ ...selector, revision: selector.revision + 1 }), undefined);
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


test("legacy binding rejects handlers that disagree with the host effect", () => {
  const name = "email.messages.send";
  const handler = {
    category: "email" as const,
    readOnly: true,
    inputSchema: {},
    outputSchema: {},
    invoke: async () => ({ status: "accepted" }),
  };
  const definition = {
    version: 1 as const,
    available: () => [name],
    operations: { [name]: handler },
  };
  assert.equal(bindLegacyOperation(definition, name), undefined);
  handler.readOnly = false;
  assert.equal(bindLegacyOperation(definition, name)?.handler, handler);
});
