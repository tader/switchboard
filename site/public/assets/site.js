const search = document.querySelector("#plugin-search");
if (search) {
  const rows = [...document.querySelectorAll("#plugin-list .plugin")];
  const clear = document.querySelector("#clear-search");
  const update = (save) => {
    const query = search.value.trim().toLowerCase();
    let count = 0;
    for (const row of rows) {
      row.hidden = !row.dataset.search.includes(query);
      if (!row.hidden) count++;
    }
    document.querySelector("#result-count").textContent =
      `${count} ${count === 1 ? "plugin" : "plugins"}`;
    document.querySelector("#no-results").hidden = count !== 0;
    clear.hidden = !search.value;
    if (save) {
      const url = new URL(location.href);
      if (search.value) url.searchParams.set("q", search.value);
      else url.searchParams.delete("q");
      history.replaceState(null, "", url);
    }
  };
  const restore = () => {
    search.value = new URL(location.href).searchParams.get("q") || "";
    update(false);
  };
  search.addEventListener("input", () => update(true));
  clear.addEventListener("click", () => {
    search.value = "";
    update(true);
    search.focus();
  });
  window.addEventListener("popstate", restore);
  restore();
  const checked = document.querySelector("time")?.dateTime;
  if (checked && Date.now() - Date.parse(checked) > 2 * 86400000)
    document.querySelector("#stale-catalog").hidden = false;
}
for (const pre of document.querySelectorAll("pre")) {
  const code = pre.querySelector("code");
  if (!code) continue;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "copy";
  button.textContent = "Copy code";
  button.setAttribute("aria-label", "Copy code block");
  const status = document.createElement("span");
  status.className = "copy-status";
  status.setAttribute("role", "status");
  const block = document.createElement("div");
  block.className = "code-block";
  const toolbar = document.createElement("div");
  toolbar.className = "code-toolbar";
  toolbar.append(button);
  pre.before(block);
  block.append(toolbar, pre);
  block.after(status);
  pre.tabIndex = 0;
  pre.setAttribute("role", "region");
  pre.setAttribute("aria-label", "Scrollable code example");
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(code.textContent);
      status.textContent = "Copied to clipboard.";
    } catch {
      status.textContent = "Could not copy. Select and copy the code below.";
      const selection = getSelection();
      const range = document.createRange();
      range.selectNodeContents(code);
      selection.removeAllRanges();
      selection.addRange(range);
    }
  });
}
const menu = document.querySelector(".mobile-nav");
menu?.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && menu.open) {
    menu.open = false;
    menu.querySelector("summary").focus();
  }
});

// Keep the article close to its heading on phones; native details remains usable without JS.
if (matchMedia("(max-width: 64rem)").matches) {
  const docs = document.querySelector(".docs-sidebar details");
  if (docs) docs.open = false;
}

const contents = document.querySelector(".toc details");
if (contents) {
  const rail = matchMedia("(min-width: 80rem)");
  const syncContents = () => {
    contents.open = rail.matches;
  };
  syncContents();
  rail.addEventListener("change", syncContents);
}
