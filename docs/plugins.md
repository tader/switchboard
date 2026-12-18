---
title: Writing plugins
adminOnly: true
---

# Writing plugins

A plugin is a directory with a `plugin.json` and an entry module. It can provide services (things users connect to), export helpers for other plugins, or both.

```
my-plugin/
  plugin.json
  index.ts      # or index.js; TypeScript is run directly (erasable syntax only)
  icon.svg
```

```json
{
  "id": "linear",
  "name": "Linear",
  "version": "1.0.0",
  "description": "Issues and projects.",
  "dependencies": ["oauth2", "api-key"],
  "icon": "icon.svg",
  "settings": [
    { "key": "clientId", "label": "OAuth client ID" },
    { "key": "clientSecret", "label": "OAuth client secret", "type": "secret" }
  ]
}
```

- `id`: lowercase letters, digits and dashes.
- `dependencies`: plugins whose exports you use. They load first; when one reloads, so does yours. If one is missing or disabled your plugin waits.
- `dependencyVersions`: optional npm semver ranges keyed by ids in `dependencies`, for example `{"oauth2": "^1.0.0", "api-key": ">=1.0.0 <2.0.0"}`. Existing dependency arrays remain valid without ranges. A constrained dependency must have a valid semantic version. Version mismatches also block loading after local edits or a restart.
- `settings`: instance-wide values an administrator sets on the Plugins page, passed as `ctx.settings`. Saving them reloads the plugin.
- `main`: entry module if not `index.ts`/`index.js`.

The entry module default-exports a setup function:

```ts
import type { PluginContext } from '../../server/plugins/api.ts'; // type-only, erased at runtime
import type * as OAuth2 from '../oauth2/index.ts';
import type * as ApiKey from '../api-key/index.ts';

export default function setup(ctx: PluginContext) {
  const oauth = ctx.require<typeof OAuth2>('oauth2');
  const apiKey = ctx.require<typeof ApiKey>('api-key');
  const configured = !!(ctx.settings.clientId && ctx.settings.clientSecret);

  return {
    services: [
      {
        id: 'linear',
        name: 'Linear',
        description: 'Issues and projects',
        icon: 'icon.svg',
        baseUrl: 'https://api.linear.app',
        allowedHosts: ['api.linear.app'],
        openapi: undefined, // URL or object; enables the API reference in the console
        authMethods: [
          apiKey.headerKey({ id: 'key', name: 'API key', header: 'Authorization' }),
          oauth.authorizationCode({
            name: 'Sign in with Linear',
            unavailable: configured ? undefined : 'An administrator needs to configure an OAuth app',
            authorizeUrl: 'https://linear.app/oauth/authorize',
            tokenUrl: 'https://api.linear.app/oauth/token',
            clientId: () => ctx.settings.clientId,
            clientSecret: () => ctx.settings.clientSecret,
            scopes: ['read'],
            identify: async (creds) => ({ label: 'Linear account' }),
          }),
        ],
      },
    ],
    exports: {},               // available to plugins that depend on this one
    dispose() {},              // called before the plugin is unloaded
  };
}
```

All types are in [`server/plugins/api.ts`](../server/plugins/api.ts).

## Documentation

Files in a plugin's `docs/` directory appear in the Switchboard Web App. These guides explain setup, current behavior, usage, limitations and troubleshooting for the people configuring and using the plugin. Admin-only guides are also shown in the app to their intended readers.

## Services and auth methods

A service has one or more `authMethods`; the user picks one when connecting. A method:

- declares `fields` to ask the user (`text`, `secret`, `url`, `textarea`, `select`, `boolean`; `advanced` fields are folded away),
- `connect({ config, callbackUrl, state })` returns one of
  - `{ credentials, account?, config? }`: connected,
  - `{ redirect, pending? }`: the browser goes to `redirect`; the provider returns to Switchboard's single callback URL with `state`, and Switchboard calls `callback({ params, pending, ... })`,
  - `{ device: { userCode, verificationUri, interval }, pending? }`: the user enters the code; Switchboard calls `poll({ pending, ... })`, which returns `{ wait: true }` or the credentials,
- `authorize(req, conn, { force })` adds credentials to an outgoing request (`req.headers`, `req.url`). Return `{ credentials }` to persist refreshed ones. After a 401 Switchboard retries once with `force: true`. Calls are serialized per connection, so refreshes don't race.
- optional `token(conn, options)` supports server-side token projection for shared credentials. Stored provider credentials are never returned to clients; clients use the proxy or `/api/call`. Optional `revoke(conn)` runs when a connection is deleted.

`account.id` identifies the account at the provider: connecting the same account again updates the existing connection instead of adding one.

`ServiceDefinition.kind` identifies the connection protocol (`http` or `mcp`). Omitting it defaults to `http` for existing plugins. Switchboard persists the kind on connections and includes it in service and connection API views.

For `kind: 'mcp'`, `baseUrl` is the exact Streamable HTTP endpoint, including its path and query. Core execution performs MCP negotiation, capability checks, pagination, timeouts and cleanup. Plugins still use only type imports. `ctx.mcp.oauth()` provides the MCP OAuth auth method with endpoint/scopes/client fields, discovery, PKCE and encrypted refresh state. See `plugins/mcp/index.ts` for OAuth, bearer, header and no-auth methods. MCP connections use the scoped MCP API and cannot be called through the HTTP proxy.

Credentials and config are stored encrypted. Secrets the user typed are only returned to plugins, never to the web app.

Credentials are only sent to `allowedHosts` (default: the host of `baseUrl`). Entries may be `*.example.com`. `baseUrl`, `allowedHosts` and `openapi` may be functions of the connection, for services where the user enters the URL.

`downloadHosts?: string[] | ((conn) => string[])` lists credential-free HTTPS download targets using the same host patterns as `allowedHosts` (including `*.example.com`). MCP `call` and `call_operation` follow up to five redirects only when `follow_redirects: true`. Allowed API hosts use the normal authenticated proxy; download hosts receive GET requests with only the caller's `Accept` header, if supplied, and no Authorization, cookies, plugin headers or other caller headers. Never put API hosts that expect credentials in `downloadHosts`. Download targets must resolve to public addresses; private and loopback addresses are blocked. Peer redirects remain unchanged with a note.

## Shared building blocks

Switchboard bundles only `mcp`, `api-key`, and `oauth2`. Provider integrations are installed from Community.

`oauth2` exports `authorizationCode`, `deviceCode`, `clientCredentials` (each returns an auth method, options may be functions of the user's config), and `tokenRequest`, `freshCredentials`, `OAuthError`.

`api-key` exports `bearerToken`, `headerKey`, `queryKey`, `basicAuth`. Secret fields go into credentials; pass `identify` to validate the key and name the account.

The external [`google`](https://github.com/tader/switchboard-plugin-google) plugin exports `googleService({ id, name, scopes, baseUrl, allowedHosts, openapi, fields })`, which builds a Google service using the admin-configured OAuth client. See the [Gmail plugin](https://github.com/tader/switchboard-plugin-google/blob/main/plugins/gmail/index.ts) for a short, complete example. The external [`microsoft`](https://github.com/tader/switchboard-plugin-microsoft) plugin similarly exports `microsoftService` and `spec` for Microsoft Graph apps. Declare these helpers in `dependencies` with compatible `dependencyVersions`; the live catalog resolves each plugin's repository and folder. Google and Microsoft apps live alongside their helper in their respective family repository.

## Documentation

Switchboard generates a service overview from the names, descriptions and sign-in methods registered by each active plugin. Put additional setup and usage guides in a `docs/` folder in the plugin. They appear in Switchboard's **Docs** under *Services* while the plugin is active. The connect dialog links to them for the services they cover. Optional front matter:

```markdown
---
title: Connecting Linear          # default: the first "# heading"
services: [linear]                # default: the services this plugin provides
dependents: true                  # also for services of plugins that depend on this one
excludeServices: [linear-admin]
order: 1
adminOnly: true                   # only shown to administrators
---
```

Guides can use GitHub-style callouts: a blockquote starting with `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]` or `[!CAUTION]`. Code blocks are highlighted for `bash`, `json`, `toml`, `yaml`, `python`, `javascript`, `typescript`, `http` and `markdown`.

`\{{publicUrl}}`, `\{{mcpUrl}}` and `\{{callbackUrl}}` are replaced with Switchboard's addresses (write `\\{{…}}` to show one literally), so a guide can say exactly which redirect URI to register. Links like `/connections` or `/docs/<plugin>/<file>` open inside Switchboard. Edits show up on the next page load.

## Hot reload and installing

Files are watched: editing a plugin (built in, or under `<data>/plugins/`) reloads it and its dependents within a second. Each load imports a fresh copy of the plugin directory, so relative imports are reloaded too. Plugins cannot have their own `node_modules`; bundle third-party code or use Node built-ins and `fetch`.

To publish, push the directory to GitHub. Admins install with `owner/repo`, a URL to a folder (`https://github.com/owner/repo/tree/main/plugins/linear`), or `owner/repo@tag`. A repository may contain several plugins at the top level or under `plugins/`; omitting the folder selects all of them. The install dialog previews the selected plugins and their dependencies before installing.

**Plugins → Community** loads the current [community catalog](https://github.com/tader/switchboard-plugins) when opened and when **Refresh** is clicked. Its listings are not bundled with Switchboard releases. Use the checkboxes to select several plugins, then **Install selected** to review and install them together, including shared dependencies. The header checkbox selects available plugins in the current filtered results. Each listing installs one plugin folder. **Manage lists** adds or removes additional GitHub catalogs by repository, JSON file path, and branch or tag. These settings are saved for the instance and shared by administrators. Additional catalogs use the same JSON format as the main catalog and are also used to resolve dependencies. Filter by curated list to browse one list. The main list takes precedence for duplicate plugin IDs, followed by additional lists in their configured order. Failed lists and duplicate listings are reported in the Community view; available lists remain usable. Contribute a listing through a pull request in the catalog repository; its README describes the format and validation command.

Catalog requests try anonymous access first. If GitHub rejects access or rate limits a request, Switchboard tries `SWITCHBOARD_GITHUB_TOKEN`, then the signed-in administrator’s eligible local or shared peer GitHub connections. This also permits private curated lists and applies when catalogs resolve installation dependencies. Another administrator’s private connections are never used. Exhausted rate limits are reported explicitly.

For private repositories, choose **GitHub access → Automatic** or one of your accessible GitHub connections, including a connection shared by a peer. Automatic access tries public access, `SWITCHBOARD_GITHUB_TOKEN`, the remembered connection when it belongs to you, then your other eligible local or shared peer GitHub connections. Explicit selection uses only the chosen connection. A personal access token needs repository Contents read access; OAuth access may need the `repo` scope and organization authorization. Another administrator's private connections are not used. Peer requests use only connections explicitly shared with you, execute on their owning instance, and never transfer the GitHub token. Offline or revoked shares are unavailable. Successful saved connections are remembered by id for later checks and updates; credentials remain encrypted in the connection store. **Automatic** ignores the previous preference for that operation and remembers any saved connection that succeeds.

Missing dependencies are installed recursively from matching folders in the requested repository, then from the live catalog. A compatible installed dependency is reused. When a version requirement needs an existing dependency upgraded, Switchboard considers its tracked ref and checks the requirements of the enabled plugins that use it. The preview shows shared dependency upgrades and affected dependents. It does not search old release tags, switch dependency refs or automatically downgrade dependencies. Enable disabled dependencies explicitly first; incompatible built-in helpers require a Switchboard upgrade.

*Check for updates* compares installed commits with their selected update policy. New installs follow the latest stable published GitHub release; unpublished default-branch commits and prereleases are excluded. Repositories without a stable release require an explicit development branch choice. Repositories with release-please component tags (such as `gmail-v1.2.3`) require a plugin folder; repository-wide releases use tags such as `v1.2.3`. **Update all** previews all available updates together, regardless of the search filter, so shared dependencies are resolved consistently. Each plugin retains its release or branch setting. Pinned releases are excluded from update checks. Incompatible requirements stop the preview with an explanation.

Use **Version & updates…** to select **Latest release**, **Pin a release**, or **Development branch**, and optionally change GitHub access. The release picker includes prereleases for explicit selection. A pin stores the reviewed commit as well as its release tag: ordinary updates keep that commit even if the tag moves. Select another version or Latest release to unpin. Branch updates follow the chosen ref (leave it empty for the repository default branch). Existing explicit refs keep their previous behavior; existing sources without a ref now follow stable releases. Changes are pinned to the previewed commits; previews expire after ten minutes or become stale when installed plugin code, settings or state changes. Settings and connections remain in place. A failed activation restores every changed plugin's previous files and metadata, but cannot undo external side effects performed by plugin code.

### Installation API

`POST /api/admin/plugins/install/plan` accepts `{repo, channel?, ref?, path?, githubConnectionId?, expectedId?}`. `expectedId` checks that a single-plugin listing still points to the expected manifest. `POST /api/admin/plugins/update/plan` accepts `{updates: [{id, channel?, ref?, githubConnectionId?}]}` for one or multiple plugins. Both return `{planId, expiresAt, changes, affectedDependents, requiresReview}` without executing downloaded plugin code.

Apply the reviewed preview with `POST /api/admin/plugins/apply` and `{planId}`. It returns `{ids, changes, plugins}`. The preview belongs to the requesting administrator and can be applied once. An expired or stale preview returns HTTP 409; request a new preview.

For `githubConnectionId`, a string explicitly selects your accessible local or shared peer GitHub connection, `null` uses automatic access, and omission on update prefers the remembered connection before falling back automatically. Set `channel` to `latest` (no ref), `release` (required published release tag in `ref`), or `branch` (optional ref). Omit both fields on updates to retain the saved policy. For compatibility, an explicit `ref` without `channel` selects development tracking; `null` selects the default branch. A pinned dependency is never silently upgraded; choose a compatible version explicitly first.

`POST /api/admin/plugins/releases` accepts `{repo?, path?, pluginId?, githubConnectionId?}` and returns published `{tag, name, prerelease, publishedAt, url}` entries. Use a plugin folder for component releases. `pluginId` can supply an installed plugin's repository/folder and remembered access. Drafts are excluded; older releases remain available for pinning.

The direct install/update endpoints retain their response shapes. If a direct operation requires a shared dependency upgrade, they return HTTP 409 with `code: "plugin_review_required"` and the concrete `plan`; review it before sending its `planId` to the apply endpoint.

Plugins run in Switchboard process with full access. Only install plugins you trust.


## Peers

`ctx.peer` is true when this instance has at least one configured peer, incoming or outgoing. It replaces the former satellite flag. A peer describes a relationship between two Switchboard instances; both can explicitly share local connections through **Peers → Sharing**. Plugins configure connections only on their local instance.

The former `switchboard` plugin is retired and cannot be enabled. Its existing connection records and credentials remain stored, but unavailable. Configure Peers and choose sharing grants explicitly instead.

## WebSocket-backed operations

An HTTP-category service may declare `websocket` alongside `baseUrl` and `openapi`.
No new connection kind or plugin dependency is required. The capability has:

- `endpoint`: an absolute URL or a function of the connection. Relative URLs resolve
  against `baseUrl`; HTTP(S) endpoints are converted to WS(S). The normal allowed-host
  policy applies before and after authorization. WS requires an HTTP base URL.
- `operations`: unique IDs, titles, descriptions, `mode` (`command` or `subscription`),
  object `inputSchema`, optional `outputSchema`/`eventSchema`, and optional
  `readOnlyHint`/`idempotentHint`. Schemas use JSON Schema draft 2020-12; references
  must resolve locally. Validation does not coerce values or insert defaults.
- `createSession({ channel, connection, signal })`: returns a protocol adapter with
  `call(operationId, arguments, operationSignal)`, optional
  `subscribe(operationId, arguments, emit, subscriptionSignal)`, and optional
  `dispose()`. Results and emitted events must be JSON serializable.

`channel.send(string | Uint8Array)` and `channel.receive(signal?)` are asynchronous.
`channel.closed` resolves on closure. Authentication is the first receive consumer;
then the session owns the single receive loop and dispatches correlated replies and
subscription events. Initial frames are buffered before authentication starts.
The session signal ends when the socket closes. Commands receive cancellation and
timeout signals; subscriptions receive a lifetime signal that ends when stopped.
Do not attach an operation timeout to a long-lived subscription's receive loop.

Core calls the selected auth method's existing `authorize()` with an HTTP-equivalent
GET upgrade request. For services that authenticate in frames, implement the optional
`authenticateWebSocket(channel, connection, { force, signal })` hook. Both hooks may
return updated credentials. Authentication is serialized with credential refresh.
A definitive authentication rejection may throw an Error with
`code = 'WEBSOCKET_AUTH_REJECTED'`; core opens a new socket once with `force: true`.
The authorization method should refresh credentials on that forced attempt. Never
include credentials or authentication frames in errors, results, events, or logs.

For example, an HA-style message-authenticated method can use:

```ts
async authenticateWebSocket(channel, connection, { signal }) {
  const greeting = JSON.parse(String(await channel.receive(signal)));
  if (greeting.type !== 'auth_required') throw new Error('Unexpected authentication greeting');
  await channel.send(JSON.stringify({
    type: 'auth', access_token: connection.credentials.accessToken,
  }));
  const result = JSON.parse(String(await channel.receive(signal)));
  if (result.type !== 'auth_ok') {
    const error = Object.assign(new Error('Authentication rejected'), {
      code: 'WEBSOCKET_AUTH_REJECTED',
    });
    throw error;
  }
}
```

This illustrates the documented [Home Assistant authentication handshake](https://developers.home-assistant.io/docs/api/websocket/);
it does not implement its command protocol or token refresh.

A subscription must resolve only after the upstream acknowledges it. Register its
message ID and event callback before sending the start command so early events are
retained. Return `{ stop: async () => { /* unsubscribe and await acknowledgement */ } }`.
If no stop function is supplied, core closes the entire session when the subscription
ends; other subscriptions on it become interrupted. Cancellation during creation
must release partially created work. Dispose outstanding requests and listeners when
the session signal aborts, and discard late replies to cancelled commands.

Sockets are pooled by caller, connection, endpoint, plugin generation, and credential
generation, with 60-second idle expiry. Core closes a session when a command is
cancelled or times out; its other subscriptions become interrupted. Core never
replays sent commands. Access changes, reconnect/delete, credential replacement,
plugin reload/unload, and shutdown end affected sessions. Subscriptions use bounded
in-memory event buffers and five-minute leases; see the API guide for quotas and
limits. Installed plugins still use type-only imports and cannot require their own
`node_modules`. See the [TypeScript plugin contract](../server/plugins/api.ts) and
the [complete test-plugin adapter](../test/fixtures/websocket-plugin/index.ts) for
reply dispatching, message authentication, commands, and subscriptions.


### Frame proxy and REST bindings

Set `websocket.proxy: true` to enable authenticated, dedicated raw frame relays to the capability's fixed endpoint. Core applies the existing auth hooks, host policy, socket quotas, credential invalidation, and access checks; the protocol adapter is not created on relay sockets. Managed operations continue to use their own adapter sockets.

Finite commands may declare `dedicatedSession: true` to use a quota-managed session that closes when the command ends. Register these commands only when `ctx.capabilities?.dedicatedWebSocketCommands` is available. Also set `taskEligible: true` to allow inbound MCP Tasks execution. The command receives an operation signal for cancellation. During cancellation, the session signal stays available for up to five seconds for upstream cleanup.

Command operations may declare `rest: { method: 'GET' | 'POST' | 'PUT', path: '/relative/path' }`. Core serves these under `/api/connections/:ref/plugin`, executing the command through its managed WebSocket adapter and returning its result directly as JSON. GET bindings require `readOnlyHint: true`. Paths must be unique per method and contain lowercase letters, digits, slashes, or hyphens. GET query arguments are validated against the input schema (boolean values are decoded); POST/PUT accept the argument object as JSON. Core generates `/plugin/openapi.json` from the operation schemas. These features currently require local connections.

## Local operations

For an in-process service with no upstream URL or OpenAPI document, check `ctx.capabilities?.localOperations === 1` and declare `ServiceDefinition.localOperations`. Each entry supplies a unique `id`, a `summary`, a `readOnly` hint, closed object schemas `inputSchema` and `outputSchema` (JSON Schema 2020-12), and `run(input, context)`. Validation runs at activation and on each call. Limit a service to 100 operations, each declaration to 32 KiB and each request and result to 256 KiB.

Clients with a selected local connection can use an API token to GET `/api/connections/:id/local-operations` and POST a JSON object to `/api/connections/:id/local-operations/:operationId`. MCP exposes the same declarations through `search_operations`, `get_operation` and `call_operation`. Supply arguments in `body`. Cookie sessions, peer connections and raw proxy calls cannot invoke these handlers.

The context carries an opaque `storageKey` shared with owner views and the deletion hook, an opaque per-authorization `callerKey`, an abort signal and a live `checkAccess()` guard. Call the guard after awaits and just before committing effects. Respect the 30-second timeout. Check any narrower plugin permissions on every read, write and retry. A view on the same service can use `ctx.clients()` to list eligible caller keys and safe labels. Match only by key. Refreshing an OAuth access token retains the key. Revoking the authorization, replacing the binding or removing and re-adding the connection invalidates it. Credentials are never handed to the handler.

When `ctx.capabilities?.clientRoles === 1`, owner views can call `ctx.clientRoles()` to list roles that include this connection, even if they have no clients. Each entry has a display `label` and an opaque `key` scoped to the binding. Match this key against the optional `roleKey` on each client and `callerRoleKey` on local operations. The key survives renames and re-adding the same connection to the same role. A newly created role gets a new key. Check access again before committing changes, since the caller’s role can change during an operation.

Return `{ status: 200, data }` or `{ status: 201, data }` with an object matching the declared output. For known rejections return a supported error status, a short lowercase underscore-separated `code` and optionally a numeric `version`. Exceptions and invalid output produce a generic failure. Deduplicate writes in plugin storage because a timed-out operation may have committed. Activity logs include the operation and status and exclude payloads.

## Connection views

A service can add pages to its local HTTP connections with `ServiceDefinition.views`. The first view appears on the connection. The actions menu lists every view. Only the owner can open one, from a signed-in session on the regular web listener. API tokens, peer shares, public sharing links and MCP clients have no access to these pages or their commands.

Check `ctx.capabilities?.connectionViews === 1` before attaching the views. Keep the service usable without them on older hosts. Set `methods` on a view to offer it only for selected sign-in method IDs. Use stable lowercase IDs for views and commands, starting with a letter or digit and containing only letters, digits, dots, underscores or dashes.

### An editable record

This example uses a service's own store. Its `load` method reads by binding key. Its `replace` method must compare the supplied revision and write atomically, returning the current record on conflict.

```ts
import type { ConnectionViewDefinition, ViewSchema } from './types/api.d.ts';

const empty: ViewSchema = { type: 'object', additionalProperties: false, properties: {} };
const notes: ConnectionViewDefinition = {
  id: 'notes', version: 1, title: 'Notes', querySchema: empty,
  async render(_, ctx) {
    const { body, revision } = await store.load(ctx.binding.storageKey);
    return {
      kind: 'form', key: 'note', title: 'Connection note',
      fields: [{ key: 'body', label: 'Body', type: 'markdown', value: body }],
      tools: [{ kind: 'preview', field: 'body' }, { kind: 'diff', field: 'body' }],
      actions: [{
        kind: 'submit', command: 'save', label: 'Save',
        args: { revision }, fields: ['body'],
      }],
    };
  },
  commands: {
    save: {
      inputSchema: {
        ...empty, required: ['revision', 'body'],
        properties: { revision: { type: 'string' }, body: { type: 'string' } },
      },
      async run({ body, revision }, ctx) {
        if (!String(body).trim()) return { kind: 'invalid', errors: { body: 'Enter a note' } };
        ctx.checkAccess();
        const result = await store.replace(ctx.binding.storageKey, revision, body, ctx.intentId);
        if (!result.saved) return {
          kind: 'conflict', latest: { revision: result.revision, values: { body: result.body } },
        };
        return { kind: 'saved', next: {} };
      },
    },
  },
};
// On the service definition
// views: ctx.capabilities?.connectionViews === 1 ? [notes] : undefined
```

### Screens and actions

Return a `ViewScreen` from the side-effect-free `render(query, ctx)` handler. An empty query opens the root. The host renders all controls. Supply plain data only. Project only safe fields, including in validation errors and conflicts. Never return credentials, raw provider responses or private server settings.

| Component | How to use it |
| --- | --- |
| `stack`, `tabs`, `split` | Compose `children`, named tabs with `key`, `title` and `content`, or a collection `list` with a `detail` screen. |
| `collection` | Give each row an `id`, `title` and `query`. Set `selected` to the current ID. Search filters titles locally unless you supply `search: { key, query }`. Use `previous` and `next` queries for paging. |
| `properties`, `text`, `notice` | Show label/value items, text or a message with an optional `info` or `warning` tone. |
| `form` | One form per screen. Field types are `text`, `multiline`, `markdown`, `select` and `toggle`. Reference fields in `tools` for local previews and comparisons. |
| `preview`, `diff` | Display literal `text` with headings and list items, or compare `before` and `after`. HTML, images and links stay inert. Large inputs fall back to plain text. |
| `navigate`, `submit` | Supply a label and either a new query or a named command with `args`. Form submissions include only the listed `fields`. Static and field keys must be distinct. |

Queries and command inputs use a closed object schema. Declare up to 64 scalar properties of type `string`, `boolean`, `number` or `integer`. Optional constraints include `required`, `enum` and string lengths (`minLength`, `maxLength`). No nested inputs or schema references. Limit screens to eight component levels, 200 components and 100 rows per collection. Text fields allow 256 KiB and each message allows 1 MiB. Handlers have 30 seconds.

### Additional view controls

Check `ctx.capabilities?.viewControls === 1` before using these features. Omit unsupported controls and command declarations on older hosts.

- A `toolbar` groups up to 16 actions under an optional `title` and `description`. Set `primary: true` to emphasize the first action. Collection rows accept a `folder`, `file` or `group` icon.
- When `ctx.capabilities?.viewSelectors === 1`, add a `selector` to a toolbar for mutually exclusive filters. Give it an accessible `label`, a zero-based `selected` index and two to six `options` with unique labels. Each option has a `label` and a navigation `query`. Changing the selection uses the usual unsaved-changes prompt.
- For a grid of choices, add `matrix: { subject: "Item", status: "Current" }` to a form. Each field must be a select with identical options in the same order, up to six choices. The field label and optional description identify its row. Omit the status heading to hide the status column. Inputs remain scalar values. Return `{ kind: "review", next }` to navigate to a preview without reporting a save.
- Set `upload: true` on a command to require a file selection. The handler receives `ctx.file` as bytes separately from the input schema. Validate the contents before saving. For a download, return `{ kind: "download", filename, base64 }` with canonical Base64 and a simple filename ending in `.json`, `.txt` or `.zip`. File content is limited to 16 MiB in either direction. Ordinary view limits still apply to the rest of the message.

### Commands and access

- Treat all arguments as untrusted, even static values. Resolve each target inside the current binding. The opaque `binding.storageKey` changes when the account or target binding changes. The plugin owns storage, cleanup and retention.
- Set `policy` to a declared connection policy key for an administrator-controlled operation. Use `confirm: { title, accept }` for a confirmation dialog. Enforce business rules in the handler even if the screen omits a button.
- Use `ctx.request` for requests with connection authorization and host checks. Render handlers can send GET and HEAD only. Commands receive no automatic authentication retry. Honor `ctx.signal` and call `ctx.checkAccess()` after awaits and just before each local effect.
- Return `saved` with the next query, `invalid` with field errors, `conflict` with the latest form values and revision, or `uncertain` when completion is unknown. Use a string `revision` argument for explicit draft reconciliation. Recheck that revision atomically on every save. For irreversible effects, deduplicate by binding, command and `intentId` and reject reused IDs with different input.
- Activity records the view, operation, status and duration. Nested requests do not create separate payload logs. Keep private data out of plugin logs and errors.

## Reusable credentials

Credentials remain server-side and are injected into proxy requests, never returned to API clients. Auth methods may declare `reusable` with a versioned `format`, `kind` (`static` or `oauth`), authority/client `context(config)`, and a `validate(connection)` hook. Static methods can implement `prepare(config, previous)` for rotation. `exportCredentials`/`importCredentials` map native bundles to one canonical encrypted format; matching field names alone do not establish compatibility.

OAuth additionally requires a refresh-free `applyToken(request, connection, token)` hook, granted-scope metadata, and an `allowRequest(request, connection)` policy that enforces the consumer's resource and access boundaries. Optional `requiredScopes` and `coversScopes` handle provider-specific scope implications. `configKeys` identifies lifecycle configuration kept only on the credential, such as per-user client IDs/secrets. Context must identify the authority and client, not include rotating secret values.

The built-in API-key helper opts in when an identity validation hook is provided, and projects one-field token/key bundles into a common opaque-secret format. The OAuth helper opts in when its factory receives a reusable request policy; it supports shared additional consent via core-managed scopes. Methods without a contract remain independent and existing plugins continue working unchanged. Core resolves bundles per connection, serializes refresh by credential ID, and invalidates all linked authentication sessions on changes.

OAuth reuse currently requires an HTTP-only service. A handshake URL policy does not establish safe MCP-tool or WebSocket-frame permissions; these OAuth methods remain independent. Static reuse still resolves centrally across HTTP, MCP, and WebSocket transports. Provider token requests for reusable OAuth methods reject redirects and sanitize error bodies.


## Authentication providers and consumers

An auth method can expose `credentialProvider: { format, provide(connection, options) }`. Use a versioned format identifier. `provide` returns `{ bundle, account, credentials? }`; `account.id` must match the connected account. Options include `forceAuthentication`, `signal`, and `persistCredentials(value)`. Persist a rotated refresh token immediately, even when a later validation step may fail. Bundles are limited to 512 KiB. Keep browser profiles and unrelated secrets out of exported bundles. A provider method should not expose a general `token` hook. Provider bundles are available only across explicit backend trust boundaries, never to API clients.

A consumer declares `credentialConsumer: { format, field }` and a field with `{ key: field, type: 'credential-source', credentialFormat: format, label: 'Authentication source' }`. Call `ctx.credentials.obtain(connection.config[field], { format, forceAuthentication?, signal? })` in authentication hooks. It returns `{ format, bundle, account }` on the backend. The capability is optional for compatibility with older cores; hide or disable this authentication method when it is absent. A method cannot be both a provider and consumer.

Core binds calls to the acting user, declared consumer and selected source. It lists only owned or explicitly granted direct-peer sources, validates the source again before every consumer operation, and serializes source refreshes. Sources require a separate authentication-sharing grant before peers can request a bundle. No browser endpoint returns a bundle. Audit entries contain transfer metadata only.

Consumers remain responsible for validating bundle format, account identity, audience, granted permissions, resource and access boundaries. They may opt into the reusable OAuth contract above to share an encrypted cache across compatible local service connections. Resource-qualified scope metadata must distinguish audiences. Core invokes the destination consumer's token hook internally when projecting shared credentials, so each service receives the appropriate audience. This hook does not expose a client token endpoint; clients use the proxy. Authentication hooks receive an optional `persistCredentials` callback for intermediate rotations. Use it before returning a later updated bundle. An unavailable source may use a previously imported cache until refresh fails; an observed revoked grant blocks linked use immediately.

Authentication methods can set `hidden: true` to retain handlers for existing connections while omitting the method from setup choices. Hidden methods are not selected by default for new connections. Reconnecting through a visible replacement keeps the connection ID.

## QR device pairing

Cores with `ctx.capabilities?.deviceQr` support returning `{ device: { qrCode, instructions?, expiresIn?, interval? }, pending? }` from `connect`. `qrCode` is the raw provisioning text (up to 4096 characters), rendered locally by the browser. Instructions are plain text, up to 1000 characters. Use this alternative without `userCode` or `verificationUri`. Pairing expires, polls and cancels through the usual device-flow endpoints. Check the capability before offering QR-only sign-in on older cores. Existing code-based device authorization is unchanged.

### Browser sign-in and changing pairing displays

With `ctx.capabilities?.deviceBrowser`, return `{ device: { browser: true, instructions, expiresIn?, interval? }, pending? }` when the plugin opens its own authentication browser. Switchboard shows the plain-text instructions and a sign-in spinner without a device code or copy/open button. Explain where the browser opens, especially when Switchboard runs on another computer.

With `ctx.capabilities?.deviceUpdates`, `poll()` may return `{ wait: true, device, pending?, interval? }` to replace the displayed instructions or QR. The device payload follows the same validation as `connect()`; updates never extend the original flow deadline. QR presentations may include `qrExpiresAt` (Unix milliseconds) so the browser hides an expired image while awaiting its replacement. Render QR payloads locally and never log pairing material.

## Shared category contracts (staged)

An optional `ServiceDefinition.contracts` extension provides category operations and
read-only change collection alongside existing APIs. The core surface is disabled
by default and provisional; see the [design and delivery checklist](design/shared-contracts.md)
for its HTTP endpoints, activity/authentication rules and remaining adapter/peer work.

## Administrator-managed connection policies

Declare opt-in booleans with `ServiceDefinition.connectionPolicies`, for example
`[{ key: 'confirmedWrites', label: 'Confirmed writes' }]`. All local connections
start disabled. Only an administrator with full access can change a declared
policy. Connect config, plugin settings, shared credentials and peer handles do
not confer grants. Values must be JSON booleans; missing or malformed storage
denies access.

The trusted `Connection` passed to an auth hook contains `id` and
`bindingRevision`. Capture both in authenticated executor tickets and prepared
actions. The backend-only `ctx.connectionPolicies` reader is scoped to the
declaring plugin and local service:

```ts
const current = ctx.connectionPolicies?.isCurrent(serviceId, connectionId, bindingRevision) === true;
const allowed = ctx.connectionPolicies?.isEnabled(serviceId, connectionId, bindingRevision, 'confirmedWrites') === true;
```

`isCurrent` validates a captured binding independently of the grant, so previews
can remain available on disabled connections. `isEnabled` also requires the
current explicit grant. Both fail closed for stale, missing, imported or
unavailable bindings. Obtain identity from the trusted hook, never request
headers, action arguments or a provider account ID. On older cores, absence of
the reader or revision must deny gated mutations. Do not cache an allow result:
check before revalidation and immediately before every downstream mutation
release, including follow-up steps and retries. The final successful read is
the dispatch authorization point; avoid unrelated awaited work after it. Caller
permissions, confirmation, replay protection and provider checks still apply.

Renaming and routine credential refresh preserve the revision and grants. To
establish continuity across an interactive reconnect, an auth method can return
an authoritative stable target string from `connectionPolicyTarget(connection)`.
Core compares this for the old and new connections and requires matching method
IDs and a freshly returned matching provider account ID. Labels, session IDs,
credential references and unverified config are insufficient evidence. Missing,
changed or uncertain evidence rotates the revision and removes grants atomically
with the rebind. Core stores the authoritative evidence separately from retained
display account fields; a retained display ID cannot establish continuity later.
Shared credential linking and interactive replacement invalidate consumers whose
continuity is uncertain. An interactive reconnect preserves the selected row only
when fresh account evidence and its final persisted credentials/config establish
continuity; other linked consumers are invalidated atomically. Provider reuse
evaluates the retained source, including inherited config, rather than discarded
sign-in credentials. Routine shared refresh preserves bindings. Deletion removes
grants; recreation gets a new revision even if the ID is reused.

`GET /api/admin/services/:id/connection-policies` returns declarations and eligible
local rows with safe display identity, `bindingRevision`, and effective `policies`.
`PUT /api/admin/connections/:id/policies/:key` accepts
`{ value: boolean, bindingRevision: string }` and returns canonical effective
policies. A stale revision returns 409, a missing local row/key 404, and unavailable
policy support 503. Reload and require a fresh selection/confirmation after a
binding conflict. Normal connection reads include `connectionPolicies` within
their existing owner/token visibility. Imported peer handles omit local status;
execution on a peer must use the owning instance's trusted local binding.

This additive contract does not migrate any plugin-wide setting into a grant.
Plugin cutovers must retire their old runtime fallback separately and preserve
their existing confirmation and execution safeguards.

For a release that replaces a global write setting, declare
`connectionPolicyUpgrade: { version: '2.0.0', legacySetting: 'oldWrites', serviceId: 'example-service' }`
in the plugin manifest and retain the declaration in subsequent releases. The
version identifies the cutover boundary. An update from an earlier version shows
the connection re-approval advisory in the reviewed update plan, including
remembered access and batch updates. Direct update shortcuts return a review-required
plan rather than bypassing that advisory. Manual upgrades should include the same
interruption in the plugin's release notes.

After successful activation, core records whether the stored legacy setting was
strictly boolean true. Only that value produces a persisted “writes paused” admin
notice linking to connection management. Acknowledging the notice only dismisses
it. Missing, disabled or malformed legacy values create no paused-writes claim.
Repeated loads preserve acknowledgment, grants and revocations. This metadata
does not retire the legacy executor, disable its global flag, drain in-flight
work, or enforce rollback safety; those remain the plugin cutover's responsibility.
Use the declaration only when the release implements those semantics.

## Local authentication browser profiles

Browser profiles are optional and separate from reusable API credentials. Opt in
with `AuthMethod.browserProfile` only for authentication performed in a browser on
the Switchboard host. Redirected native OAuth using the user's regular browser
continues unchanged. Detect `ctx.browserProfiles` before opting in; on an older
core retain the plugin's independent-browser implementation.

A profile belongs to one Switchboard user on this instance/device. New connections
receive independent profiles by default, including when the provider returns an
already-connected account. Only explicit selection during creation reuses a
profile. Reconnect always retains its original profile. Profile management needs
full user access; limited tokens cannot list, rename or choose profiles. Browser
profiles never travel to peers. Existing explicit credential-provider grants still
transfer only the provider's defined credential bundle.

An opted-in method receives `args.browserProfile` during connect/poll/callback.
After connection creation, use `ctx.browserProfiles.forConnection(connection)` for
silent reauthentication. The core checks that this is a local connection belonging
to the calling plugin. Do not serialize the handle, copy its ID into a credential
bundle, or expose CDP to a web client.

```ts
const profile = args.browserProfile;
const result = await profile.run(
  { headless: true, signal, timeoutMs: 60_000, browserPath },
  async (browser, signal) => {
    const page = await browser.page('about:blank');
    // Install narrowly scoped capture/guards before navigating. Read only the
    // authentication result this method needs; observe signal during all waits.
    return captureAuthentication(page, browser, signal);
  },
);
```

`run()` serializes all plugins and connections using that profile. Its deadline
includes queue time; cancellation while queued prevents launch. An authentication
attempt should first run headlessly. If interaction is required, end that run and
start a visible run with `headless: false`. Return browser-device instructions and
poll while this work runs, so the user can cancel while waiting for another
sign-in. A failed attempt must not fall back visibly after its signal is aborted.
Core enforces a maximum 15-minute operation deadline; choose shorter deadlines
where practical. The private CDP transport supports `call`, `subscribe`, `page`
and `exit`; it has no debug TCP listener. A page can optionally target a temporary
`browserContextId` created through CDP.

The core owns browser processes and closes them after every run, on cancellation,
when the browser exits, on plugin unload/hot reload, and at shutdown. No idle
authentication process remains. Do not launch a second process for a core-owned
profile, close its browser yourself during normal success, or keep page handles
past the callback. Remove event subscriptions in `finally`. Plugin `cancel(pending)`
releases connection-specific pending resources after cancellation or rejected
persistence. Independently bound plugin timers must also clean abandoned attempts
on old cores. `beforeDelete(connection)` may reject deletion (for example, an active
workflow); `revoke` is best-effort and must never delete core-owned browser data.

An operations browser must remain connection-specific. Export only the required
service-origin cookies/storage into it after successful authentication, then close
the authentication run. Never point it at the shared profile or continuously sync
an entire profile. Reconnect replaces the operations session and invalidates
previews tied to the previous browser. Retain read-only request guards, workflow
permissions and durable uncertain-submission records independently of sign-in.

For upgrades, `browserProfile.legacyPath(connection)` returns the old browser's
path relative to this plugin's `dataDir`. Validate credential identifiers before
constructing it. Each existing connection is registered independently; account
labels are never used to combine profiles. Registration does not touch disk or
sign-ins. First explicit reuse migrates under the core profile lock, after any
previous authentication browser has exited. The core copies to a staging directory,
atomically renames it, then marks it managed. Failures retain the usable original;
a completed copy can recover after interruption before metadata commit. Original
upgrade backups remain until the last reference is deleted. Chrome's transient
Singleton lock files are excluded; other symlinks fail migration safely.

Core stores profile IDs, names, ownership, legacy provenance, the pinned browser
executable and connection references in backend metadata. Profiles retain their
original browser so OS cookie decryption remains compatible. A reusing plugin's
browser preference cannot silently change it. Legacy integrations declare
`browserPath` and/or `browserFamily` (`chrome` or `edge`) alongside `legacyPath`. The web receives names and referring connections, never
cookies, disk paths or secrets. Browser disk data contains authentication secrets:
it is owner-only on disk, uses the browser/OS's native storage protection, and is
not wrapped by Switchboard's JSON credential encryption. Protect instance backups
accordingly. Delete the last referring connection to delete its profile and upgrade
backup; pending attempts temporarily retain a reference and are swept on expiry.
User removal cleans owned profiles as well. Failed disk cleanup retains metadata
for retry. A missing or invalid legacy profile does not combine with another one.

SSO reuse does not bypass upstream MFA, conditional access, device requirements,
revocation or identity-provider policy. Plugins must retain account mismatch guards
and scoped credential capture. Cached app tokens can suppress a network exchange;
use a temporary app context with in-memory SSO cookies rather than clearing shared
storage. Merge refreshed authentication cookies back without wiping other
connections' storage. A service that needs a separate operations browser should
transfer only its own origin-scoped session state into that browser.

Core regression tests use synthetic profiles and processes to cover ownership,
explicit reuse, legacy migration and recovery, cancellation, deadlines, browser
shutdown and host-crash cleanup. Run `npm test` and `npm run typecheck`.
Integration-specific browser tests belong with their respective adapters. Synthetic
tests do not establish whether a particular identity provider will permit silent
sign-in.

## Reviewed Activity output projections

A service may declare optional `outputPreviews` rules. Each rule matches an exact `origin`, `path`, `method: 'GET'` and allowed `authMethods` IDs. Core accepts only final HTTP 200 JSON objects from audited local data calls, without query parameters. Declare `fields: { public_identifier: { maxBytes: 128 } }` for individually reviewed string fields. Unknown and nested fields are dropped; missing, empty, whitespace/control-containing, credential-echoing or oversized selected values cause omission. Do not declare secrets or private profile fields.

Core bounds decoded input and serialized output at 16 KiB, captures only on clean stream completion and excludes sign-in, token exchanges, peer calls and native transports. Existing plugins omit this declaration and remain uncaptured. Document exact coverage and exclusions in the owning plugin, and use synthetic fixtures for sensitive fields, limits, errors and auth methods.

## Signed contract packages

With shared contracts enabled, the server can install a signed descriptor without
loading an executable plugin. Use the existing install preview and apply endpoints
or the direct repository installer. A contract folder contains only `plugin.json`
and a UTF-8 descriptor JSON file. Its manifest declares:

- `kind: "contract"` and `format: 1`.
- The package's `id`, `name`, semantic `version` and `publisher`.
- A `contract` object with `id`, `major`, `revision` and the SHA-256 `digest` of
  the exact descriptor bytes.
- The descriptor filename and `requiresFeatures: ["shared-contracts-v1"]`.

The descriptor uses the manifest's `id` (contract ID), `major` and `revision`,
a `changeEvents` boolean, and an `operations` array. Each operation has a name
prefixed with the contract ID and a dot, the contract ID as its `category`,
an `inputSchema` and `outputSchema`, a `policy` and an `effect`.
New packages use `standard-v1` with `read` or `durable`. Schemas are inline
and use a bounded subset of JSON Schema Draft 7. References may point to
nonrecursive definitions in the same schema. Schema nesting, expanded references,
and alternatives count toward the compilation budget.

The instance operator provisions `contract-trust.json` in the data directory.
`publishers` contains records with `id`, `key` (an Ed25519 public key in
SPKI PEM format), and `prefixes`. A prefix matches the exact contract ID
or the prefix followed by a hyphen. The reserved built-in namespaces require
the `switchboard` publisher and the existing built-in major requires identical
descriptor bytes.

The same trust file's `releases` array contains `{ release, signature }`
records. Sign the release object as UTF-8 JSON with object keys sorted
lexicographically, no added whitespace, and no trailing newline. Encode
the Ed25519 signature as base64. The signed fields are `publisher`,
`packageId`, `version`, `repo` (owner/name), `commit` (full Git SHA),
`path` (the package folder or the empty string at the root), `manifestDigest`
and `descriptorDigest`. The two digests are lowercase SHA-256 hex strings.
Provision the record after publishing the immutable source commit.

To require an exact compatible definition, a provider or contract package
declares `contractDependencies` entries with `packageId`, contract `id`,
`major`, semantic version `range` and acceptable descriptor `digests`.
Install contract packages before executable dependants. The host checks
enabled dependants before disabling, uninstalling or rolling back a package.
An instance administrator can restore the previous package release with
`POST /api/admin/plugins/{id}/rollback`. Rollback rechecks trust and dependency
locks.

Provider lifecycle actions can return `contract_binding_busy` while a call
owns the binding. For providers that cannot enumerate resumable uploads, the
host keeps the binding through 30 minutes of inactivity after the most recent
upload operation. Retry the lifecycle action after the binding becomes idle.

Contract handlers can call `await context.checkAccess?.()` immediately before
a native effect, including after any wait. The check covers the current
binding, package authority, and request access. Requests sent through
`context.request()` receive the live check after authorization and before each
outbound attempt, including retries. Local event producers
hold the provider binding through publication, and a rejected batch leaves its
checkpoint unchanged. Administrators can remove quarantined packages one at a
time while the corresponding keys remain revoked.
