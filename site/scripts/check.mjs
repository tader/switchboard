import { readFile, access } from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
const dist = path.resolve(import.meta.dirname, "../dist");
const { routes, base } = JSON.parse(
  await readFile(path.join(dist, "build.json")),
);
let links = 0;
for (const route of [...routes, "404.html"]) {
  const filename = route === "404.html" ? route : route + "index.html";
  const html = await readFile(path.join(dist, filename), "utf8");
  assert.equal(
    (html.match(/<h1\b/g) || []).length,
    1,
    filename + " needs one h1",
  );
  assert(html.includes('id="main"'));
  assert(
    !/\{\{(?:publicUrl|mcpUrl|callbackUrl)\}\}/.test(html),
    "Unresolved product placeholder",
  );
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(ids.length, new Set(ids).size, "Duplicate anchor");
  for (const [, attr, value] of html.matchAll(
    /\b(href|src|srcset)="([^"]+)"/g,
  )) {
    if (!value.startsWith("/") && !value.startsWith("#")) continue;
    assert(!value.startsWith("//"), "Protocol-relative link");
    let [pathname, fragment] = value.split("#");
    if (!pathname) pathname = base + route;
    pathname = pathname.split("?")[0];
    assert(pathname.startsWith(base), "Link escaped base: " + value);
    let target = pathname.slice(base.length);
    if (!target || target.endsWith("/")) target += "index.html";
    await access(path.join(dist, target));
    if (fragment && attr === "href") {
      const targetHtml = await readFile(path.join(dist, target), "utf8");
      assert(
        targetHtml.includes(`id="${fragment}"`),
        "Missing anchor: " + value,
      );
    }
    links++;
  }
}
console.log(
  `Verified ${routes.length} routes plus 404; ${links} internal links, images and anchors at ${base}`,
);
