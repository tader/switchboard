import { test } from "node:test";
import assert from "node:assert/strict";
import { validateCatalog, sourceUrl } from "./catalog.mjs";
const valid = {
  id: "demo",
  name: "<b>Demo</b>",
  description: "A demo",
  repo: "example/demo",
  path: "plugins/demo",
  ref: "release/v1",
};
test("preserves folder and ref while stripping unsupported metadata", () => {
  const catalog = validateCatalog({
    schemaVersion: 1,
    plugins: [{ ...valid, html: "<script>" }],
  });
  assert.equal(catalog.plugins[0].html, undefined);
  assert.equal(
    sourceUrl(valid),
    "https://github.com/example/demo/tree/release%2Fv1/plugins/demo",
  );
});
test("rejects malformed or ambiguous sources and icons", () => {
  for (const item of [
    { ...valid, repo: "https://evil.example/x" },
    { ...valid, path: "../secret" },
    { ...valid, ref: "a b" },
    { ...valid, icon: "javascript:alert(1)" },
    { ...valid, icon: "https://user@raw.githubusercontent.com/x" },
  ])
    assert.throws(() => validateCatalog({ schemaVersion: 1, plugins: [item] }));
});
test("requires schema v1 and unique IDs", () => {
  assert.throws(() => validateCatalog({ schemaVersion: 2, plugins: [valid] }));
  assert.throws(() =>
    validateCatalog({ schemaVersion: 1, plugins: [valid, valid] }),
  );
});
