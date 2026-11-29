// Same public schema-v1 contract as server/plugins/catalog.ts. No markup is trusted.
export function validateCatalog(data) {
  if (
    data?.schemaVersion !== 1 ||
    !Array.isArray(data.plugins) ||
    !data.plugins.length
  )
    throw Error("Expected a nonempty schema-v1 registry");
  const ids = new Set();
  return {
    schemaVersion: 1,
    plugins: data.plugins.map((p) => {
      if (
        !p ||
        typeof p.id !== "string" ||
        !/^[a-z0-9][a-z0-9-]{0,63}$/.test(p.id) ||
        ids.has(p.id)
      )
        throw Error("Invalid or duplicate ID");
      ids.add(p.id);
      if (
        typeof p.name !== "string" ||
        !p.name.trim() ||
        typeof p.description !== "string"
      )
        throw Error("Missing name or description");
      if (
        typeof p.repo !== "string" ||
        !/^[\w.-]+\/[\w.-]+$/.test(p.repo) ||
        p.repo.split("/").some((part) => part === "." || part === "..")
      )
        throw Error("Invalid GitHub repo");
      if (
        p.path !== undefined &&
        (typeof p.path !== "string" ||
          !p.path ||
          p.path.startsWith("/") ||
          p.path
            .split("/")
            .some((s) => !s || s === "." || s === ".." || /[\\?#]/.test(s)))
      )
        throw Error("Invalid folder");
      if (
        p.ref !== undefined &&
        (typeof p.ref !== "string" || !p.ref || /[\x00-\x20\x7f?#\\]/.test(p.ref))
      )
        throw Error("Invalid ref");
      if (p.icon !== undefined) {
        const url = new URL(p.icon);
        if (
          url.protocol !== "https:" ||
          url.hostname !== "raw.githubusercontent.com" ||
          url.username ||
          url.password ||
          url.port
        )
          throw Error("Invalid icon");
      }
      return Object.fromEntries(
        ["id", "name", "description", "repo", "path", "ref", "icon"]
          .filter((k) => p[k] !== undefined)
          .map((k) => [k, p[k]]),
      );
    }),
  };
}
export function sourceUrl(p) {
  const root = `https://github.com/${p.repo}`;
  return p.ref || p.path
    ? `${root}/tree/${encodeURIComponent(p.ref || "HEAD")}${p.path ? "/" + p.path.split("/").map(encodeURIComponent).join("/") : ""}`
    : root;
}
