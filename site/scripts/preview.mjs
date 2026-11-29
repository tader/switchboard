import http from "node:http";
import path from "node:path";
import { readFile } from "node:fs/promises";
const root = path.resolve(import.meta.dirname, "../dist");
const { base } = JSON.parse(await readFile(path.join(root, "build.json")));
const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css",
  ".js": "text/javascript",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".xml": "application/xml",
  ".txt": "text/plain",
};
const server = http.createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(
      new URL(req.url, "http://localhost").pathname,
    );
    if (!pathname.startsWith(base)) throw Error("base");
    let relative = pathname.slice(base.length);
    if (!relative || relative.endsWith("/")) relative += "index.html";
    const file = path.resolve(root, relative);
    if (!file.startsWith(root + path.sep)) throw Error("path");
    const content = await readFile(file);
    res.writeHead(200, {
      "Content-Type": mime[path.extname(file)] || "application/octet-stream",
    });
    res.end(content);
  } catch {
    res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
    res.end(await readFile(path.join(root, "404.html")));
  }
});
server.listen(Number(process.env.PORT || 18871), "127.0.0.1", () =>
  console.log(`Site preview http://127.0.0.1:${server.address().port}${base}`),
);
