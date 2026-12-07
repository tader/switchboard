import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContractView } from "../server/contracts/engine.ts";
import { FILESYSTEM_RESPONSE_BYTES } from "../server/contracts/filesystem-schema.ts";
import { normalizePeerContract, peerEventCategories } from "../server/contracts/peer-view.ts";

const view: ContractView = {
  version: 1,
  changes: { native: true, reconciliation: true },
  operations: [{
    name: "filesystem.roots.list",
    category: "filesystem",
    readOnly: true,
    inputSchema: {},
    outputSchema: {},
    inputConstraints: {},
  }],
};

test("peer event support requires a recognized event-capable read and a remote hook", () => {
  assert.deepEqual(normalizePeerContract(view).changes, { native: false, reconciliation: false });
  const email: ContractView = {
    ...view,
    changes: { native: true, reconciliation: false },
    operations: [
      ...view.operations,
      { ...view.operations[0], name: "email.messages.send", category: "email", readOnly: false },
      { ...view.operations[0], name: "calendar.unknown.get", category: "calendar" },
      { ...view.operations[0], name: "messaging.messages.list", category: "messaging", readOnly: false },
      { ...view.operations[0], name: "email.mailboxes.list", category: "email" },
    ],
  };
  assert.deepEqual(peerEventCategories(email), ["email"]);
  assert.deepEqual(normalizePeerContract(email).changes, { native: true, reconciliation: false });
});

test("filesystem peer discovery enforces its response limit after substituting host schemas", () => {
  const incoming = structuredClone(view);
  const constraints = incoming.operations[0].inputConstraints;
  constraints.description = "";
  constraints.description = "x".repeat(FILESYSTEM_RESPONSE_BYTES - Buffer.byteLength(JSON.stringify(incoming)));
  assert.equal(Buffer.byteLength(JSON.stringify(incoming)), FILESYSTEM_RESPONSE_BYTES);
  assert.throws(() => normalizePeerContract(incoming), { message: "invalid_contract_response", status: 502 });
});
