import { writeFile, rename } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { validateCatalog } from "./catalog.mjs";
const target = fileURLToPath(new URL("../data/catalog.json", import.meta.url));
async function get(path) {
  const res = await fetch(
    `https://api.github.com/repos/tader/switchboard-plugins/${path}`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        ...(process.env.GH_TOKEN
          ? { Authorization: `Bearer ${process.env.GH_TOKEN}` }
          : {}),
      },
      signal: AbortSignal.timeout(30000),
    },
  );
  if (!res.ok) throw Error(`Registry refresh failed: HTTP ${res.status}`);
  return res.json();
}
// Resolve main exactly once; fetch the manifest at that immutable revision.
const { sha } = await get("commits/main");
if (!/^[a-f0-9]{40}$/.test(sha)) throw Error("Invalid revision");
const file = await get(`contents/plugins.json?ref=${sha}`);
const decoded = Buffer.from(file.content, "base64");
if (decoded.length > 1024 * 1024) throw Error("Registry exceeds 1 MB");
const catalog = validateCatalog(JSON.parse(decoded.toString()));
const snapshot = {
  ...catalog,
  revision: sha,
  checkedAt: new Date().toISOString(),
};
await writeFile(`${target}.new`, JSON.stringify(snapshot, null, 2) + "\n");
await rename(`${target}.new`, target);
console.log(
  `Validated ${catalog.plugins.length} public registry entries at ${sha}`,
);
