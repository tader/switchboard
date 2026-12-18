# Switchboard: notes for working on it

Switchboard signs in to services once (Gmail, Outlook, GitHub, Jira, Home Assistant, any OAuth or API-key API) so scripts and AI agents use them through it with a Switchboard token, never their own credentials. Users, connections, plugins, a proxy, a web console, an activity log and an MCP server. The README is the user documentation; this file is what you need to change the code safely.

Deployment specifics of the maintainer's instance are in `AGENTS.local.md` (git-ignored). Never put them in tracked files.

## Commands

    npm install && npm --prefix web install
    npm run dev                 # server on :8770; restarts on server changes, plugins hot-reload
    npm --prefix web run dev    # web app on :5173, proxies /api, /oauth, /proxy to :8770
    npm test                    # all tests (node --test test/*.test.ts)
    npx tsc --noEmit -p .       # server, plugins, tests
    cd web && npx tsc --noEmit && npx vite build
    just deploy                 # docker compose build && up -d (uses the untracked compose.yaml)

After `just deploy`, wait for the container to be `healthy` before checking the public URL: Traefik does not route to a container whose health check has not passed yet.

## Stack and layout

TypeScript run directly by **Node 24 type stripping**: no build step for `server/` or `plugins/`. Only erasable syntax (no enums, no parameter properties), and relative imports use `.ts` extensions. Hono, SQLite via `node:sqlite`, React 19 + Vite + Tailwind 4 in `web/`.

- `server/main.ts` routes and startup. `routes/` holds HTTP handlers: `account` (login, invites, tokens), `connections` (connect flows, proxy, call API, saved calls, audit, docs), `admin`, `provider` (Switchboard as an OAuth server).
- `server/connections.ts` connect flows (redirect, device, direct) and connection storage. `proxy.ts` executes requests (allowed hosts, auth, 401 retry, masking). `mcp.ts` the MCP server. `audit.ts` activity log, redaction, histogram. `openapi.ts` turns OpenAPI documents into console operations. `docs.ts` in-app guides. `self-openapi.ts` Switchboard's own API description (also the source of the generated API reference).
- `server/plugins/api.ts` is the **plugin contract**; `manager.ts` loads, orders and hot-reloads plugins; `github.ts` installs and updates them from GitHub.
- `plugins/` built-in plugins. Base plugins export method factories: `oauth2` (authorization code, device code, client credentials), `api-key` (bearer, header, query, basic), `google` (`googleService`), `microsoft` (`microsoftService`). Product plugins are small files on top of them.
- `docs/guides/*.md` Switchboard's guides, `docs/plugins.md` the repository-only plugin authoring guide, `plugins/*/docs/*.md` guides contributed by plugins.
- `web/src/components/ui.tsx` the component kit (Button, Dialog, Menu, Tabs, CopyField, toasts, confirm). Use it rather than new one-off components.

## Invariants: keep these true

- **Credentials only go to a service's allowed hosts** (`allowedHosts`, default the base URL's host), checked again after a plugin's `authorize()` ran.
- **Secrets never reach the browser.** Fields of type `secret` are never returned (plugin settings report only `secretsSet`); credentials and config are encrypted at rest with `secret.key`. API tokens, sessions, invites and OAuth codes are stored only as SHA-256 hashes.
- **The activity log is redacted before it is written** (`audit.ts`: credentials the hub added, secret-looking names in query, headers and JSON or form bodies; `pageToken`-style cursors stay readable). Request bodies are kept up to 4 KB. Eligible local results may have a bounded, redacted preview stored in isolated, encrypted, short-lived storage. Known secrets are masked, but unknown secrets may remain; treat previews as sensitive.
- **Cookie-authenticated requests are same-origin only**: state-changing requests need `Sec-Fetch-Site: same-origin` (or a matching Origin), and cookie GETs to `/proxy/` from other sites are refused. All pages send `frame-ancestors 'none'`.
- **Tokens limited to connections** can only list and use those connections: no management, no activity log, no admin. **MCP OAuth tokens** (`audience = 'mcp'`) only work at `/mcp`.
- **OAuth provider** (`routes/provider.ts`): PKCE S256 required. Clients are a registered id (`swbc_…`), a Client ID Metadata Document (fetched and validated, private addresses refused unless the public URL is plain http), a same-origin URL client id (hub-to-hub), or an unregistered id only with a loopback redirect.
- **Plugins run with full access**, which is why only admins install them.

## Compatibility: the app was called Hub

Keep these working: `HUB_*` environment variables (read after `SWITCHBOARD_*`), `hub_` tokens next to `swb_`, the `X-Hub-Token` header, the `hub_session` cookie, `hub.db` (moved to `switchboard.db` once), registered OAuth client ids `hubc_…`. The hub-to-hub plugin and service are now `switchboard`; migration 5 moved existing rows.

## Changing things

- **Documentation audience and development records:** `docs/guides/` and every plugin's `docs/` are rendered in the Web App, including admin-only pages, and must contain only user-facing setup, usage, current behavior, limitations and troubleshooting. Keep plans, progress, status reports, review notes, verification logs, checklists and handoffs in `development/<topic>/` at the root of the owning repository; executable tooling belongs in `scripts/` or tests. Existing records may stay at established paths; new work uses this convention. Repository visibility still applies: private integration material must never enter public core development records. Core docs must not name, link to or describe specific plugins, except narrowly scoped guidance about using the GitHub plugin for higher rate limits when managing plugins. Plugin docs may describe their own plugin but must not disclose other private integrations. Agent/contributor policies belong in instruction files, not Web App docs.

- **Plugin boundaries and privacy:** keep core changes, docs, fixtures and public metadata generic. Put adapter-specific implementation, documentation and integration tests/scripts in the owning plugin repository. A private integration's existence, name, repository URL, identifiers, tenant details and local paths are confidential; source access does not authorize disclosure or public cross-links. Before committing or publishing, scan code, comments, docs, tests, scripts, commit messages, PR text, CI logs and artifacts for these disclosures. Use generic synthetic core fixtures and keep integration-specific reports private. Never publish private material temporarily; deletion does not erase Git or PR edit history.

- **Existing implementation checklist:** `development-plan.md` at the repository root. Use `development/<topic>/` for new implementation records; keep all development records outside Web App documentation.

- **Database:** migrations are an append-only list in `server/db.ts`. Never edit an existing one; add a new entry.
- **Plugins:** see `docs/plugins.md`. They may only `import type` from the hub or other plugins (erased at runtime); runtime access goes through `ctx.require()`. They cannot have their own `node_modules`. Each load imports a fresh copy of the plugin folder from `<data>/runtime/`; dependents reload with their dependency.
- **A service with several sign-in methods** gets one `authMethods` entry each. A method with `callback` is redirect-based, and gets the generic redirect-URI override (paste the address to complete) for free.
- **Microsoft Graph API reference** ships as slim JSON in `plugins/microsoft/openapi/`. Regenerate with `node --max-old-space-size=4096 plugins/microsoft/openapi/build.ts` (downloads the 44 MB description; parsing needs over 1 GB). Hand-written examples and the `/me/drive` aliases live in that script.
- **Guides:** Markdown with optional front matter (`title`, `services`, `dependents`, `excludeServices`, `order`, `adminOnly`). `{{publicUrl}}`, `{{mcpUrl}}`, `{{callbackUrl}}` are filled in; `\{{…}}` stays literal. Callouts: `> [!NOTE]` etc.
- **Charts:** the activity chart follows a validated palette (CSS variables `--series-*`, `--status-*` in `web/src/index.css`, light and dark). Don't eyeball new colors; validate them.
- **UI copy:** functional and short. No introductions or text describing the UI itself.
- **External APIs and client setups** (providers' OAuth details, MCP clients' config formats): check current documentation before writing them down, and say in the UI or docs when something could not be verified.

## Testing and verifying

- `test/switchboard.test.ts` starts a real server against a fake upstream that is also a fake OAuth provider, and covers most flows end to end. `github.test.ts` (in-process, mocked GitHub; deliberately uses the legacy `HUB_*` variables) and `microsoft.test.ts` (slim Graph descriptions) run in-process.
- For UI changes, look at the result: `playwright-core` with the system Chrome (`/usr/bin/google-chrome`) from a scratch directory, a throwaway instance (`SWITCHBOARD_DATA_DIR=<tmp> SWITCHBOARD_PORT=8771 SWITCHBOARD_PUBLIC_URL=http://localhost:8771`), light and dark, and a narrow viewport where layout matters.
- Before risky changes to stored data, rehearse the upgrade: run the previous commit (`git worktree add <tmp> HEAD`) on a scratch data dir, create data, then start the new code on it.

## Git

Commits are authored with the maintainer's GitHub noreply identity (set in this repository's git config). Any contributor attribution must accurately reflect the contribution; do not hard-code a particular agent, model or vendor. Before each commit, check the staged content for personal data and secrets: the maintainer's domain, names, email addresses and local paths; anything that looks like a token or key. `compose.yaml`, `docker-compose.dev.yml`, `.data/` and `AGENTS.local.md` are git-ignored; only the `*.example.*` compose files are tracked.

## Automatic merges

`main` requires pull requests, all four required CI checks, an up-to-date branch
and resolved conversations, including for administrators. Zero approving reviews
are required so a sole maintainer can merge PRs created under their own account.

`.github/workflows/auto-merge.yml` squash-merges same-repository, non-draft PRs after
GitHub reports them fully mergeable. It runs after CI and every five minutes
(to catch ready and bot-created PRs), checks the expected head commit,
and never bypasses protection or executes PR code. After a bot merge it
explicitly dispatches main checks and Release Please because `GITHUB_TOKEN`
merges do not trigger push workflows. A failed dispatch is reported as a failed
workflow. Rerun the named main workflow manually if needed. Draft PRs, release
branches and PRs with requested changes stay paused. Fork PRs require a manual
merge decision.

## Development and stable releases

Every normal merge into `main` runs **Publish development release**. Bot merges
explicitly dispatch this workflow and the main checks with edge publishing enabled.
Release Please keeps a draft PR for the next stable version and changelog.
The development workflow uses that version with an incrementing `-alpha.N` suffix.
Until Release Please proposes a version, development builds use the next patch.
Only the tag gets the alpha version commit. After Docker and the four desktop
runtimes finish and the checksums match, GitHub publishes the prerelease.
Rerun the failed jobs for an incomplete build. A retry reuses the same tag.

For a stable release, review the draft Release Please PR and wait for CI. In
**Actions → Publish stable release → Run workflow**, select `main` and enter
the version shown in the PR without the leading `v` (for example `0.24.0`).
The workflow verifies the proposal, merges through normal branch protection,
then runs Release Please and publishes versioned images, `latest` and desktop
runtimes. Leave the PR in draft until running the workflow. If the branch has
changed, review the refreshed proposal and run again. Wait for packaging to
finish before deploying. A stable version-only merge does not start another alpha.
