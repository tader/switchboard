---
title: Writing plugins
adminOnly: true
---

# Writing plugins

## Review plugin access

Open **Plugins → Installed → Review access**. Review the source, version and each dependency separately. A blocked plugin stays unavailable if you close the dialog. Approving access reloads enabled plugins. You can also approve a disabled plugin before enabling it. An update from the same repository and folder keeps equivalent or narrower access. A source change or added access requires another review. Changed files installed manually require a fresh review.

Use **All access** to filter installed plugins by approval status or execution mode. During an update, check the source and the list of new, expanded or removed requests before applying it.

For a source installation, you can review existing packages before starting the upgraded server. Stop the instance, set `SWITCHBOARD_DATA_DIR` to its existing data directory and run `npm run review:plugins` from the upgraded checkout. The command inspects local files without loading plugins. Press Enter to decline an item. Unrestricted execution requires typing `ALLOW` followed by a space and the plugin ID. Type `SAVE` at the final prompt to record your choices. The old server continues to grant full access if you restart it. The upgraded server checks the files again and blocks unapproved packages.

**Unrestricted access** runs a plugin inside the server. It can read every stored credential, modify files, make network requests and start programs as the server account. Only approve code you trust, including future updates from that source. A new dependency or a change of source requires renewed approval. This is the only mode for older plugins without a permission declaration. Built-in services are part of the server.

**Isolated access** runs reviewed code in Deno. Required permissions must be accepted together. Unsupported required permissions prevent activation.

In **Review plugin access**, all supported optional features are selected when the plugin needs approval. Clear any you do not want before you approve. The button reads **Approve all permissions** when every option is selected and **Approve selected permissions** when any are unchecked. If there are no optional features, choose **Approve permissions**. Reopening an approved plugin shows your saved selection.

**Review plugin changes** lists the version change and risk for each plugin. Low covers fixed internet destinations and plugin storage. Medium includes variable destinations, local networks, browsers, secrets and scoped folders. High includes programs and unrestricted access. The rating describes the selected permissions. It does not certify the plugin or its publisher.

Expand a row to inspect the source and turn off optional features. All available options start selected on each installation and update, including previously disabled features. Required permissions must stay selected to continue. Confirm the whole selection with **Approve & install** or **Approve & update**.

When creating a connection, expand **Permissions** to limit the enabled features. New connections start with all compatible switches enabled. Reconnecting with the same method keeps saved choices.

Select the access label beside an installed plugin to change optional features or **Revoke access**. Existing connections retain their configuration. Revocation cannot erase secrets already copied or stop independent processes started outside isolation. Rotate any exposed credentials. Restoring a database without the matching local approval records requires a new review.

### A minimal isolated service

Save this manifest as `plugin.json`.

```json
{
  "id": "sample-reader",
  "name": "Sample reader",
  "version": "1.0.0",
  "permissions": {
    "version": 1,
    "required": [{
      "type": "network.http",
      "rules": [{"origin": "https://api.example.org", "path": "/results", "methods": ["GET"], "query": ["date"]}]
    }],
    "optional": []
  }
}
```

Use `index.ts` as the entry point. For relative imports, list every additional source file in the manifest, for example `"modules": ["lib/format.ts", "lib/read.js"]`. Use relative paths with explicit extensions. Switchboard copies only reviewed modules into the worker. Linked files are rejected. The limit is 128 additional files, 700,000 bytes per file and 4 MiB of code in total. Switchboard calls it once to describe the service and in a new process for each request. The registration call has no connection data. Use a real endpoint you administer in place of the example origin.

```ts
export default async function (ctx, request) {
  if (request.action === 'describe') return { name: 'Sample reader' }
  if (!request.target) throw new Error('Unsupported request')
  return (await ctx.http.fetch(request.target, { method: request.method })).json()
}
```

The host binds the method, request body, path and query to the incoming call. Use an exact origin and path. Set `local: true` only for local destinations. Redirects are rejected. A WebSocket rule uses a `ws` or `wss` origin and GET. `ctx.websocket.receive(request.target)` reads one text message and closes the socket. With multiple origins, the connection owner chooses one. The broader `network.connect` and `network.local` permissions allow all supported methods and paths at the selected internet or local origin respectively. Both together allow either network. The plugin has no direct socket access.

### Two-way WebSockets

Add `"duplex": true` to an exact WebSocket GET rule without query parameters. The administrator must approve sending frames and the connection owner must enable one relay on the selected server. Connect directly to `/api/connections/:ref/websocket/proxy` using a client authorized for that connection. The host relays text and binary messages to the fixed destination without forwarding the client's headers, cookies or Switchboard token. Revoking access closes the socket.

**A client can send any command the destination accepts over that socket.** The host limits frame sizes and rates but does not check the meaning of individual messages. Leave duplex disabled if clients only need to read.

### Streaming a response

Return `ctx.stream()` from the request handler to pass the approved GET response directly to a client using the local proxy or Stable Link. The host checks the same destination, method, query and network permissions as for a buffered request. The worker exits before the host opens the stream. This option is unavailable for writes, the console, peer forwarding and calls that expect a buffered response.

HTTP event streams keep their event framing. Each WebSocket text message becomes a JSON string on its own line. Binary WebSocket frames are rejected. Other HTTP content is delivered as binary data. The host drops upstream cookies and headers. Disconnecting, changing connection access or revoking the plugin closes the stream. The host allows 32 simultaneous streams, up to 30 minutes each, with 10 seconds to open a stream. Clients must reconnect after closure.

### Streaming an upload

Use a direct proxy request with `X-Switchboard-Upload: stream`, an exact `Content-Length` from 1 byte to 256 MiB and an approved POST, PUT or PATCH destination. Buffered isolated proxy requests are limited to 256 KiB. An upload must finish and start receiving a response within 120 seconds.

The worker receives `request.uploadLength` and the normal request metadata. Return `ctx.upload()` to accept the transfer. The host forwards bytes as `application/octet-stream` after the worker exits. The worker cannot inspect or replace the bytes. A normal `ctx.http.fetch` is unavailable during the transfer. The host rejects redirects and never automatically retries an upload. If the connection breaks, check the destination before retrying. It may have received some or all of the data.

### Local operations for storage-only services

Declare `storage` as required and omit other grants, helpers and contracts. Return an array named `localOperations` from `describe`. Each entry has an `id`, a short `summary`, a `readOnly` boolean and closed object schemas named `inputSchema` and `outputSchema`. Use `additionalProperties: false`, `properties` and optional `required`. Fields support strings with length limits or an enum, bounded integers, booleans, arrays with an item schema and nested closed objects. The host rejects unsupported schema keywords.

An API token with access to the connection can list operations with `GET /api/connections/{id}/local-operations` and send a JSON object to `POST /api/connections/{id}/local-operations/{operation}`. The conventional HTTP proxy is disabled. Browser sessions use owner views instead.

For new connections, set `initializeStorage: true` in the description to prepare initial data. The worker receives `action: "initialize"` and a host-generated `storageKey`. Submit exactly one `ctx.storage.persistent.batch(...)` and return `true`. The batch acknowledgement means the host has staged the commands. A failed initialization prevents the connection from being published. Reconnecting preserves the binding and never runs initialization. Treat missing data on an existing connection as a recovery condition.

The worker receives `action: "local"`, `operation`, `input`, a binding-specific `storageKey`, a `callerKey` and, when applicable, a `callerRoleKey`. Check document permissions against those host-supplied keys on every operation. Removing a connection from a token’s scope retires its individual key for that connection. A read-only operation can read storage only. Return `{status: 200, data}` or `{status: 201, data}` on success. Errors use status 400, 403, 404, 409, 413 or 422 and a short lowercase `code` with optional underscores.

Owner views also receive `storageKey`, `clients` and `clientRoles`. These lists use connection-specific keys and pseudonyms. If the description includes `protectDisconnect: true`, the active service receives a read-only `canDisconnect` action before disconnection. Return the boolean `true` only when it is safe to disconnect. A request worker with required storage may also set `protectDisconnect: true` to protect pending operations. Its disconnect check has read-only access to the connection’s storage, with no network access. The host rejects concurrent dispatch and storage updates during this check. This check depends on the active plugin and does not replace backups.

### Migrate a local connection offline

Use this procedure only when the plugin documents support for a legacy connection database. Install the storage-only version, approve its permissions and make a backup of the instance. Stop Switchboard. Run the following in the matching Switchboard installation with the same data directory and secret key as the server. Replace both identifiers with the actual plugin and connection IDs.

```sh
npm run migrate:local -- PLUGIN_ID CONNECTION_ID
```

Check the source, package digest, connection ID and byte count. The preview does not run plugin code. To authorize this specific conversion, replace `REVIEW_CODE` with the returned `review` value.

```sh
npm run migrate:local -- PLUGIN_ID CONNECTION_ID --apply REVIEW_CODE
```

The worker gets read-only access to a temporary copy of one database. It may submit one batch to persistent storage. The host checks approval and the source again before switching the connection. The original database remains on disk. Keep it protected with the backup. Restart Switchboard after all conversions and check access from an authorized and an unauthorized client.

After an interruption, repeat the preview and compare it with the original. The command can resume from an identical stored copy. It refuses to overwrite different data. A running server, a different schema version, missing approvals, SQLite sidecars or a source file larger than 32 MiB stop conversion. Never delete SQLite sidecars manually to bypass the check. Open and close the original database cleanly with the previous version before retrying.

For plugin authors, the host supplies `action: "migrate"`, the previous `method` and the connection’s original `storageKey`. Read `./legacy/<storageKey>.db` in read-only mode. Validate the data, submit one persistent batch and return `true`. Make the output deterministic so retries produce identical data.

### Storage and credentials

With `storage`, each connection has separate `ctx.storage.persistent`, `ctx.storage.private` and `ctx.storage.cache` stores. Each supports asynchronous `get(key)`, `set(key, string)` and `delete(key)`. Use `getMany(keys)` to read one to five keys in order from a single snapshot. The JSON result must fit in 250 KiB. Missing keys return null. Managed backups include persistent data. Private data stays on the current machine. Cache may disappear. External backups may copy all three.

Use `await ctx.storage.persistent.batch([{op: "check", key: "revision", value: null}, {op: "set", key: "revision", value: "1"}])` to initialize a value only if it is absent. A batch accepts up to 128 check, set or delete commands in one store. A failed check rolls back the batch and returns false.

Large batches travel in parts. The host applies the complete batch in one transaction after receiving the last part. Each part counts toward the limit of 32 host calls per invocation. Keep individual commands below 250 KiB of JSON and the entire transfer within 3 MiB including message headers. A value can contain up to 49,152 UTF-16 code units. For binary data, a 36 KiB block fits as base64 in one value. When reading across several calls, verify a revision or digest to detect concurrent updates.

For a bearer token, add `"bearer": "reader"` to an HTTPS rule. The connection owner supplies the token for that rule. Switchboard adds the Authorization header after checking the destination and request. A broader network grant cannot forward this token to other paths. Changing the rule requires reconnecting to supply the token again. Only use endpoints you trust because a response can echo credentials.

For services whose only permission is a single required HTTPS GET rule with a bearer token, no query fields and no optional features, the connection owner can choose **Reusable bearer token**. This sends a validation GET to that address. Use the credential controls to save, link or rotate the token. Sharing requires an identical rule, including the path, network zone and token name. A successful response verifies that the endpoint accepted the request. It does not prove which account owns the token.

A `secrets.read` grant names a secret the connection owner supplies. Calling `ctx.secrets.read(name)` returns the original value. A plugin that can read a secret may return it in a response or copy it to another approved destination.

### Host-managed HTTPS APIs

Use a single required `network.http` rule with `hostApi` when clients need many routes on one public API. The isolated entry point only returns `{ name: 'Example' }` for the `describe` action. Switchboard performs sign-in and sends requests directly. The plugin receives no credentials, client requests or responses.

```json
{
  "origin": "https://api.example.org",
  "path": "/v1",
  "methods": ["GET", "POST"],
  "hostApi": {
    "identityPath": "/v1/me",
    "personalToken": true,
    "signIn": {
      "authorizeUrl": "https://login.example.org/authorize",
      "tokenUrl": "https://login.example.org/token",
      "confidential": true,
      "scopes": ["profile", "read"],
      "defaults": ["profile"]
    }
  }
}
```

Approval covers the listed methods on that exact path and all descendants, with any query. A path of `/` covers the entire API. Switchboard rejects local destinations and returns redirects to the caller. An optional `uploadOrigin` enables authenticated POST requests on the same path range at a second HTTPS origin. A `reference` with a fixed HTTPS `url` and `format` of `json`, `yaml` or `redoc` loads public API documentation without credentials. If client paths and operation paths already include the approved prefix, set `absolutePaths` to true.

For APIs with many destinations, add `"profiles": {"domain":"example.org","serviceAccounts":true}` inside `hostApi`. Use a representative HTTPS origin under that domain, path `/`, an explicit `identityOrigin`, and confidential authorization code sign-in with common scopes. The administrator configures the **Approved API profiles** setting before anyone can connect. For example, to allow reads of a single collection and its descendants, use the following JSON array.

```json
[{"kind":"oauth","origin":"https://records.example.org","path":"/records","methods":["GET"],"scopes":["records.read"]}]
```

Each entry selects one exact HTTPS subdomain without a custom port, a path, permitted methods and a fixed scope set. OAuth adds the common sign-in scopes. Use `"kind":"service-account"` only when enabled in the manifest. Delegation uses just the listed profile scopes. A profile can include a public `reference` with an exact HTTPS URL and format. The host retrieves it without credentials. A changed or removed profile disables connections using that definition. Other profiles are independent. Changing a client ID requires a fresh sign-in.

The optional `hostApi.preview` specifies an exact GET `path`, one top-level string `field` and a UTF-8 byte `limit` up to 256. The server's preview policy still applies.

For shared contracts, give each sign-in access option a unique `level` and declare
`hostApi.contracts.operations`. Each entry specifies its registered operation
`name`, eligible `access` levels and allowed `routes`. Use the same HTTPS
`origin` as the API rule, a `path` with optional single-segment `{id}`
placeholders, explicit `methods` and lists of allowed `headers` and `query`
keys. Use `fixed` for query parameters that must appear exactly once with the
declared value. Read operations and `collect` cannot write. Declare the entry
point's supporting modules and return the operation names as `contracts` from
`describe`, plus `collect: true` for an event collector. The host checks these
against its own registry and the reviewed permission.

Where a single operation needs larger transfers, declare `"extended":true` on that operation and review the extra capacity. The worker channel permits up to 256 calls, 25 MiB per message and 64 MiB total transfer for an extended operation. Only an explicit HTTP 429 allows retrying a write, at most three times with the exact same request. Transport errors and ambiguous responses do not authorize a retry.

The worker receives an opaque connection binding, access level and selected
scopes in `args.account`. Use `ctx.http.fetch` for the declared routes. The host
adds credentials and withholds response cookies and upstream error bodies.
Return a standard contract result or a bounded failure such as
`{contractError: "rate_limited", retryAfterMs: 30000}`. Do not include
provider messages or account data in failures.

For delegated service accounts, set `hostApi.serviceAccount` to an object containing an exact HTTPS `tokenUrl` on a separate origin and an `access` list such as `[{"scope":"notes.read","readOnly":true},{"scope":"notes.edit"}]`. Omit the identity endpoint and other authentication options. Switchboard signs an RS256 assertion for the selected subject and scope. The JSON key must contain `type` set to `service_account`, `client_email` and an RSA `private_key` of at least 2048 bits. If supplied, `token_uri` must match the reviewed endpoint. Verify the destination before pasting a key. The server stores the key encrypted and sends only the signed assertion to the token endpoint.

For interactive access, use `personalToken`, `signIn` or both. The account GET must return a stable `id` or `sub`. For OAuth, configure the client ID in plugin settings and register the displayed callback URL. Confidential clients also require a client secret. Authorization code sign-in uses PKCE unless the reviewed manifest explicitly disables it. Browser navigation is outside the network filter. A device endpoint enables code entry and `clientCredentials` enables application access with a client secret. Only choose scopes shown during review.

To check the account on a separate server, declare an exact HTTPS `identityOrigin`. The host sends the bearer token there only for the account GET. This does not grant clients access to that origin. Verify both the login and token origins before entering client settings.

For fixed access levels, set `signIn.scopes` to the required common scopes and add `"access": [{"scope": "read", "readOnly": true}, {"scope": "write"}]` inside `signIn`. Each choice adds its named scope and any scopes in its optional `additional` list. To restrict writes, specify `writes` as a list of exact `method` and `path` pairs. A whole `{id}` path segment accepts letters, digits, underscores and hyphens. The access choice must remain within the parent rule. The token response must confirm the chosen set. A refresh may omit the unchanged set. The host rejects write methods on a read-only connection. Use a separate connection for a different access level. Enable `offlineConsent` only for providers supporting offline access and account selection.

Leave plugin settings, dependencies, other grants and optional features out of this manifest. Review the API, upload and authentication origins carefully. Changes to the source or rule require new connections and fresh OAuth settings. Revoke old tokens at the provider when replacing connections.

### Host-managed connection profiles

Use one required `network.http` grant with a `profile` on each rule to offer several services or sign-in methods from one plugin. The host applies credentials to client requests under the reviewed path, including subpaths and any query. The worker receives the account check responses during sign-in. Choose check endpoints that never echo secrets. The following example permits reads on one of the public HTTPS servers entered by the administrator.

```json
{
  "version": 1,
  "tenant": true,
  "required": [{
    "type": "network.http",
    "rules": [{
      "origin": "https://tenant.invalid",
      "path": "/items",
      "methods": ["GET"],
      "profile": {
        "service": "items", "name": "Items", "id": "key", "label": "Personal token",
        "auth": "bearer", "site": "url", "checks": [{"path": "/me"}]
      }
    }]
  }]
}
```

Return `{name}` for `describe` and `{account: {id, label}}` for `account`. The latter receives `service`, `method`, `origin` and the ordered account check results in `profiles`. For fixed origins, omit `tenant` and `site`. For one cloud subdomain per connection, set `site` to `"site"`, `subdomain` to true and use the exact parent HTTPS origin. Set `auth` to `basic` for username and password or `oauth` with `login` for authorization code sign-in. Each OAuth profile declares its authorize URL, token URL and scopes. Configure confidential client settings through the plugin settings screen.

With `tenant`, each optional feature can contain one `network.connect` or `network.local` grant. These add separate methods for owner-selected public HTTPS or local HTTP(S) servers. Leave the approved list empty to disable exact server methods. Prefer HTTPS. A local HTTP server receives credentials in plain text. Switchboard checks addresses before opening each connection and keeps each sign-in bound to the selected server, context path, method and network zone. An owner may explicitly link a named static credential. The host checks it at the destination before linking.

A `socket` declaration specifies the endpoint and the JSON greeting, token and reply fields for WebSocket authentication. The worker supplies operation metadata via `operations` and exports `createSession(channel, signal)`. It can read and write messages on the authenticated channel. The host handles the initial credential exchange and closes the socket on revocation. Set `proxy` to true only when clients may send arbitrary frames directly.

### Device pairing and server discovery

Use a single `network.http` rule with `pairing` for a service that signs in at one account origin and can discover a separate server. Review the browser and device endpoints, token header, account fields, directory, server check and API description before installation. The required grant permits client requests at the account origin. Leave the optional server list and permissions empty for account-only access.

Set `tenant` to true. The same optional internet and local network grants as for connection profiles can be offered independently. The owner chooses one network or the list of approved HTTPS servers. The host checks a server from the directory with its registered token, or uses the owner's manually supplied server. Only enter trusted addresses. A manually supplied server may receive the account token when the directory lacks a separate token. An administrator may allow specific public HTTPS subdomains through internet access. Those destinations also require the owner's separate opt-in.

The host constructs the browser redirect and handles sign-in codes and tokens. The worker receives `rank` with server metadata and returns a list of candidate indexes. For `account` it receives the declared public fields and optional server name. Return the account ID and label. The detailed configuration is defined by `ServerPairing` in the plugin API.

### Isolated authentication adapters

Use an authentication adapter when a service needs a custom sign-in and header format. The plugin can read the connection’s sign-in fields, login responses and saved session. Only approve this for a trusted plugin. Switchboard runs each step in a new isolated process, checks each login request and sends authorized client requests itself. The plugin sees the client method and URL path. It receives no client body, query or API response.

Declare two required grants in order. The first is `network.http` with the adapter on the first API rule. The second is `secrets.read` with the name `session`. Put optional API routes in separate `network.http` grants. The administrator approves the available routes and the connection owner enables the optional ones.

```json
{
  "version": 1,
  "required": [
    {
      "type": "network.http",
      "rules": [{
        "origin": "https://api.example.org",
        "path": "/items/",
        "methods": ["GET"],
        "adapterRoute": "prefix",
        "adapter": {
          "base": "/items/",
          "headers": ["authorization"],
          "credentials": ["access", "renewal"],
          "config": [],
          "requests": [{"url": "https://login.example.org/session", "methods": ["POST"]}],
          "methods": [{
            "id": "direct", "name": "Connect",
            "fields": [{"key": "code", "label": "Code", "type": "secret", "required": true}]
          }]
        }
      }]
    },
    {"type": "secrets.read", "name": "session"}
  ]
}
```

All API rules must share the HTTPS origin and stay under `base`. Use `prefix` for a directory and its descendants with arbitrary queries, or `exact` for a single path without query parameters. Exact paths also accept the numeric `{id}` and alphanumeric `{slug}` segments described below. Use `{slugs}` for up to 32 comma-separated slugs. Write bodies use JSON. For a service hosted on customer subdomains, set `tenant` to a required text field name. Set the origin and every login URL to the parent domain. The connection owner picks one subdomain, which replaces that domain for all calls. Store the full selected origin under that config field and in `credentials.origin`.

During sign-in and renewal, use `ctx.http.fetch` only for the exact HTTPS URLs and methods under `requests`. Each entry can list allowed `headers` and `query` names. Submit a serialized JSON object or a URL-encoded string for an endpoint marked `form: true`. The host sets the content type. Use `cookies: true` to receive Set-Cookie fields and `location: true` to read Location. Redirects require a new approved call. Responses are limited to 256 KiB. Failures expose the status without the upstream body.

Return the service name from `describe`. For `connect` the worker receives `methodId`, `config` and active `features`. Return `{account: {id, label}, config, credentials}` using only the listed keys. Keep secrets out of the account and public config. For `authorize`, use the supplied session, config, method, URL and `force` flag. Return `{headers}` with only approved names. Include replacement `credentials` when renewing. Return `{reauthenticationRequired: true}` when the user must sign in again.

A method with `redirect: true` uses `adapter.oauth.authorizeUrl` and `tokenUrl`. The initial `connect` step has no network access or secret fields. Return `{redirect, pending}` using the supplied state and callback URL. The `callback` step receives the returned parameters. Configure the application in plugin settings. The host can add its client secret to an authorization-code or refresh exchange at the exact reviewed form POST endpoint. Browser navigation is outside the network filter.

### OAuth sign-in and reuse

Register the Switchboard callback URL with the provider. Use the authorization code flow with PKCE. The plugin must declare a single required `network.http` grant with one or more HTTPS rules and no optional features. For example, the following rule allows the plugin to retrieve a page of items.

```json
{
  "origin": "https://api.example.org",
  "path": "/items",
  "methods": ["GET"],
  "query": ["page"],
  "oauth": {
    "clientId": "public-reader",
    "authorizeUrl": "https://login.example.org/authorize",
    "tokenUrl": "https://login.example.org/token",
    "identityPath": "/account",
    "scopes": ["profile", "items.read"]
  }
}
```

To add another API route, include another rule with the same `origin`, network zone and `oauth` object. Use a distinct path for each rule. List all allowed methods for that path together. Adding a write method or another route requires administrator review. The proxy checks the incoming method, path and query before using the token.

For a confidential client, add `"confidential": true` inside every `oauth` object. Leave the manifest's `settings` empty. In **Plugins**, open the plugin settings, register the displayed redirect URI with the provider and save the client secret. Switchboard encrypts it and sends it only in the token request body using `client_secret_post`. Never include the secret in the manifest. Set it separately for each plugin. A change to the plugin source or OAuth rule set requires configuring the secret again.

To rotate the secret, enter its replacement and save. Leaving it blank preserves the stored secret. To disable this plugin’s sign-ins and existing OAuth connections, enable **Remove client secret** and save. This does not revoke tokens at the provider or disable other plugins with their own configuration.

The owner signs in through their browser. The authorization and token URLs must have the same HTTPS origin and different paths. Neither URL can include query parameters. Switchboard posts the authorization code and later refresh tokens to the token URL. The token response must be JSON. If the provider returns scopes, they must match the requested set. Device codes and HTTP Basic client authentication are unsupported in this mode.

Switchboard sends the access token to the approved API route and checks the account with a separate GET on the API origin at `identityPath`. The latter must return a stable string in `sub` or `id`. Both the token exchange and the account check have a 64 KiB response limit. The network zone on the rule applies to both server requests. Browser navigation is outside that restriction.

The worker can request only the approved API routes. It receives the API response, so choose an endpoint that does not echo tokens. The host keeps the authorization code, verifier and refresh token out of the worker.

To share a sign-in, save it as a reusable credential and select it when connecting another service under the same Switchboard user. Both services must declare the same set of rules, including the URLs, methods, network zone, client ID, client type, query fields and ordered scopes. A changed rule requires a new connection approval. If the provider rejects a refresh with `invalid_grant`, reconnect the shared credential before using any linked connection.

### Calling specific HTTPS routes from a request handler

Use `"handler": "request"` on every network rule if an isolated plugin needs several approved upstream calls for one client request. The entry point receives `action` set to `request`, the local `path`, query pairs and enabled features. It can call `ctx.http.fetch` with an absolute HTTPS URL. These rules cannot be combined with general network access or other network handlers. Client uploads and streaming results are unavailable.

Each rule grants one public origin and path. A whole path segment may be `{id}` for 1–32 digits or `{slug}` for 1–96 ASCII letters, digits, underscores or hyphens. The default incoming method is GET. A rule can specify `incoming`, an array of client methods such as `["PUT", "POST"]`. Switchboard enforces that list separately from the upstream `methods`. When a non-GET client request is enabled, the worker receives its parsed JSON in `body` (maximum 64 KiB). With explicit `incoming`, list permitted query names under `query` for pagination and filtering. Duplicate and undeclared names are denied. Upstream HTTP errors expose only the status. Redirects are denied. List approved lowercase request header names under `headers`. Pass a plain object with those names to `fetch`. The host sets the content type. GET has no body. POST accepts a serialized JSON body or, with `"form": true`, a URL-encoded string. Each POST rule can be used once per invocation. Approving a POST lets the plugin perform that action during a client read. Only approve destinations and headers you trust. To return a local error, use `{workerError: {status: 409, message: "Reload and try again."}}`. Allowed statuses are 400, 403, 404, 409, 413, 422 and 502. Keep provider messages and secrets out of error text.

Set `"apiReference": "openapi.json"` in the manifest to include a static OpenAPI 3 document from the plugin root. Switchboard reads GET, POST, PUT, PATCH and DELETE operation names, summaries, descriptions and simple path and query parameters. For writes it also accepts JSON object schemas with scalar fields and arrays of scalars or flat objects. It supplies the service origin and ignores embedded servers and response schemas. The document grants no access.

### Local connection views and contract operations

Return a `views` array from `describe` to add screens for the connection owner in the local web app. Use a version 1 connection view definition with data only. Omit the `render` and `run` functions. Switchboard calls the isolated entry point with `action: "render"`, the view ID in `view` and the validated `query`. Return a screen. For `action: "command"`, use `view`, `command`, `input` and `intentId` and return a command outcome. Use the intent ID to deduplicate changes.

For local contract operations, return an array of built-in operation names in `contracts`, for example `["messaging.messages.list"]`. Switchboard supplies the schemas and determines which operations may write. The entry point receives `action: "contract"`, `operation`, `input` and, for durable writes, `idempotencyKey`. Return the operation result. For filesystem contracts, use the host folder settings below. Only the host can register these operations.

These handlers can use the connection’s approved storage. Rendering and read-only operations allow only `get` and `getMany`. Commands and write operations can also use `set`, `delete` and `batch`. The host checks access before each storage call. These handlers cannot call other plugins, access host folders, run programs or read raw credentials.

To allow a request, set `handler` on a specific `network.http` rule. Use `view/inbox` for rendering, `view/inbox/send` for a command or `contract/messaging.messages.list` for a contract operation. Substitute your declared IDs. The rule only applies to that handler. Handlers do not inherit direct proxy rules or broad network access.

Call `await ctx.http.fetch("/messages")` with a relative path on the selected origin. The host checks the path, query and method and applies any matching bearer token or browser cookie. Reads allow GET and HEAD only. A command or write operation may also attempt one approved write, for example `await ctx.http.fetch("/messages", {method: "POST", body: JSON.stringify(input)})`. Even a failed write counts. Responses are limited to 256 KiB.

### Polling for changes

Return `collect: true` alongside a read operation that supports change events. Declare a GET or HEAD rule with `"handler": "collect"`. Enable the corresponding feature on the connection if optional. When polling for a subscription or refreshing changes, Switchboard passes `action: "collect"` and the last `checkpoint`. Return a string checkpoint and up to 10,000 events for declared categories. Use a stable source ID for each change.

```json
{
  "checkpoint": "42",
  "events": [{
    "sourceId": "change-42",
    "event": {"category": "messaging", "type": "created", "resourceType": "message", "resourceId": "123"}
  }]
}
```

The collector has read-only access. Switchboard saves the checkpoint after processing the batch. The worker exits between polls.

### Receiving live changes

Declare one exact GET rule with `"handler": "watch"` and return `watch: true` alongside a contract read operation that supports change events. The administrator reviews background reception separately from ordinary GET requests. The connection owner must enable **Receive live updates** for that endpoint. If the rule belongs to an optional feature, enable that feature too.

```json
{
  "type": "network.http",
  "rules": [{
    "origin": "https://api.example.org",
    "path": "/updates",
    "methods": ["GET"],
    "handler": "watch"
  }]
}
```

The host accepts Server-Sent Events (`text/event-stream`), newline-delimited JSON (`application/x-ndjson`) and text messages from `ws` or `wss` origins. Use HTTPS or WSS for sensitive data. The rule cannot include query fields or enable two-way messages. HTTP sources can use a matching HTTPS bearer token or browser session. WebSocket sources receive no authentication headers.

For each complete message the entry point receives `{action: "watch", message, checkpoint}`. The message is text. For Server-Sent Events it contains the joined data lines. Each message runs in a fresh worker without network, storage, credential, helper, program or host folder access. Return the same format as a polling batch with up to 128 events. Use stable source IDs to deduplicate changes across live delivery and polling.

Switchboard saves the checkpoint together with the events and passes it to the next invocation, including after a reconnect. Live and polling checkpoints are independent. Switchboard does not send the checkpoint to the upstream server. Use polling to recover changes missed during a disconnect.

One receiver serves all active subscribers on a connection. After activity expires, reception can continue during a 15-minute grace period. Deleting the last subscription or revoking plugin access stops reception. Messages are processed sequentially with a 250 ms pause between invocations. The host limits each stream to 30 minutes or 32 MiB and each input line or event to 64 KiB, including framing. A malformed message, invalid batch or closed stream triggers a delayed retry while the subscription remains active.

### Calling another plugin

List the dependency ID in `dependencies`. Adding a dependency requires another review. The dependency declares its operations by returning, for example, `{name: "Formatter", helpers: ["format"], helperOnly: true}` for `describe`. A helper-only package has no grants and registers no service. To provide a service as well, omit `helperOnly`.

Call `await ctx.call("formatter", "format", input)` with JSON data. The dependency receives `{action: "helper", operation: "format", input, features: []}` in a fresh process. Only the supplied input is shared. The call has no access to either connection, storage, network or other helpers. Return a JSON value. Revoking the dependency also blocks its callers.

### Browser sign-in

**The sign-in browser has the network access of the server account.** Its pages, redirects and embedded resources can reach the internet, localhost and internal services even when the plugin has no network permissions. Approve only sign-in sites you trust. Use the local Switchboard console on the machine that runs the browser. Choose the browser method and acknowledge the network access before starting.

A browser permission can look like this.

```json
{
  "type": "browser",
  "mode": "interactive",
  "start": "https://login.example.org/sign-in",
  "complete": "/signed-in",
  "sessionCookie": "example_session"
}
```

Switchboard opens a fresh managed profile at the exact HTTPS start address. The interactive mode shows a window. The separately approved background mode runs without a window and still needs an explicit connection request. Each attempt lasts up to five minutes. Cancel the attempt from Switchboard to close the browser. Create a new connection to repeat this fresh-profile procedure.

Set `complete` to an exact return path on the start origin. With `sessionCookie`, the server also waits for a secure host-only cookie with that name at the root path. Without a return path it checks for the cookie on the start origin. If both fields are omitted, Switchboard waits for a return from a non-root start path to the root of that origin. A navigation result alone does not establish account identity.

For linked worker services that need to identify the signed-in account, set `complete`, `sessionCookie` and a `sessionCheck` such as `{ "path": "/app/account", "cookiePath": "/app/", "extraCookies": ["secondary"] }`. Switchboard sends the named secure host-only cookies to that exact account URL on the sign-in origin. The isolated plugin receives the response text as `{ action: 'identify', page }` and must return `{ id, label }`. Choose a stable account ID. Only enable this permission if the account page is safe for the plugin to read. Every shared request route must use the same origin and stay under the approved cookie path. Background renewal must use the same account check and cookie names. Switchboard rejects a refreshed session if its account ID differs.

For automatic renewal, declare a separate optional feature containing only a background browser grant with the same HTTPS origin and cookie name as the interactive grant. The administrator must enable that option and the connection owner must select **Renew expiring sessions in the background**. An approved request within 30 seconds of expiry can reopen the existing profile before sending the request. For a linked session without a known expiry, opting in also enables an account check before each operation. If that check returns 401, 403 or a redirect, Switchboard attempts one renewal and verifies the account again. It never follows the redirect or repeats the operation. Without an account check, renewal requires a known expiry.

For interactive OpenID Connect sites using session storage, a browser permission can specify `oidc` with an HTTPS `issuer` origin, an array of `clientIds` and a `secret` name. Set the exact `complete` path and omit `sessionCookie`. A separate `secrets.read` permission for that name must be active. On the start origin and return path, Switchboard reads only the named `oidc.user:<issuer>:<clientId>` records and supplies JSON with `clientId`, `idToken` and an optional `refreshToken` through `ctx.secrets.read`. The plugin must validate the tokens. Enable this only if you trust the plugin to handle and potentially retain these credentials.

The server stores the selected cookie session in encrypted connection credentials. Only explicit `network.http` rules on the same HTTPS origin can receive that cookie. A browser grant alone provides no direct request access. The isolated code receives neither browser controls nor the cookie through its API. Review the allowed endpoints carefully because a server can echo credentials in a response.

### Looking up a collection after browser sign-in

For a read-only JSON lookup that requires a POST, use a required interactive browser with an exact `complete` path and a `sessionQuery`. The host checks access using a fixed request. A successful response proves access to that collection only. It does not identify a person or create a reusable account.

```json
{
  "path": "/find",
  "cookies": ["sid"],
  "probe": {"mode": "find", "term": "", "limit": 5},
  "result": "rows"
}
```

All `network.http` rules must use the same sign-in origin and lookup path, `handler: "request"`, `methods: ["POST"]` and an explicit `incoming` list. At least one required rule must permit the probe. For example, `"queryBody": {"mode":"find", "term":{"text":64}, "limit":5}` requires exactly those three fields. Scalars match exactly. A text field accepts up to the specified length. A field declared as `{"digits":true,"prefix":"item-"}` accepts its fixed prefix, 1–32 digits and any specified fixed suffix. Review the endpoint and allowed inputs to ensure the lookup cannot make changes.

The worker sends JSON to the relative path. The host supplies only the named secure host-only root cookies and returns just the named result field, a map of string values. Redirects, extra fields in the request, unrecognized bodies and ambiguous permission matches are denied. A rule permits one request per invocation unless `maxPosts` specifies another limit.

### Using a separate browser for operations

For services with a session-bound request header, set `complete` and an `operation` on a required interactive browser permission. For example, the following configuration checks the signed-in account on a dashboard.

```json
{
  "page": "/dashboard",
  "cookies": ["sid"],
  "subject": ["viewer.id"],
  "identity": {
    "path": "/members/{subject}",
    "id": "member.id",
    "label": ["member.name"]
  },
  "headers": [{"name": "x-check", "fields": ["request.check"]}]
}
```

Switchboard copies only the listed secure, host-only root cookies. If the page needs specific local storage values, list their keys in `localStorage`. The host stores the selected state with the encrypted connection credentials. A temporary browser loads the exact HTTPS page at sign-in and before the first approved network request in each invocation. It runs inline scripts only. External scripts, frames, form submissions and page-initiated network requests are blocked.

The dotted names in `subject` and `headers[].fields` are ordered alternatives for reading string properties on the page. A header can specify a `path` prefix. The host checks the subject against the JSON field named by `identity.id` and selects a display name from `identity.label`. To exclude anonymous sessions, add `identity.reject` with a `field` and `value`. A missing field or a matching value fails that check.

Use only same-origin `network.http` request rules with `incoming` and `viaBrowser`, plus optional connection storage. A read rule can use `"viaBrowser": {}`. For POST or PATCH, add an exact client path such as `"viaBrowser": {"incomingPath":"/changes/{uuid}"}`. The placeholder matches a lowercase UUID. A client GET can initiate a POST only for a named read operation with a `singleItem` check such as `{"key":"operation","value":"search"}`. This requires a one-element JSON array with the specified discriminator. Verify that every permitted payload is safe for that endpoint.

The worker receives `linked.origin`, `linked.account.id` and `linked.operation.page` and uses relative paths in `ctx.http.fetch`. It cannot set headers, follow redirects or control the browser. Review endpoints carefully because the plugin can read successful responses. A change to the operation settings or effective routes invalidates the old connection boundary.

#### Administrator-installed page projections

An operation browser can declare one optional `projection` inside its operation settings with a `name`, a pinned `sha256`, a `query` object containing one literal `{id}` placeholder and an `assets` array of exact local script paths and hashes. The host opens the same operation page with these query parameters and verifies the account again. Extra scripts can only come from independently installed files. They are never downloaded by the page.

Use only code you trust to see the page data. Review the projection function and every script separately before placing them under `isolated-private/projection-<key>/` as `<sha256>.js`, one regular file per hash. Compute the key using `projectionKey(origin, operation)` in `server/plugins/sandbox/projection.ts` with the exact approved operation settings. Changes to the origin or operation require new provisioning.

The worker uses a local GET to `/.projection/<name>/<id>` to read a model. The projection function receives `{stage, id, origin, payload}`. The read stage returns an object. For changes, add `projectForm: true` to an approved `viaBrowser` form POST with a specific incoming POST path. A single local POST with `{values}` to the same projection invokes the build stage. Its result has a worker-visible `value` object and an ordered `forms` array. The host checks each subsequent POST against the exact `path` and URL-encoded `body` from that array. The confirm stage receives the server response text and returns `{confirmed: true}` for a verified response. A failed verification blocks the remaining steps.


### Sharing one browser session endpoint

On the browser service, add `"shareWith": "reader"` to a GET rule on the sign-in origin. On the receiving service, use `"sessionFrom": "login"` on the same rule. Replace `reader` and `login` with the receiving and signing-in plugin IDs. Both rules must use the same HTTPS origin, exact path and network zone. Omit query parameters, bearer tokens and handler scopes. The receiving plugin can declare only this single required rule and no optional features.

After administrator approval, the owner must explicitly allow sharing on the browser connection and enter its name or ID when connecting the reader. Both connections must belong to the same user. The host checks the live source before each request and adds the cookie to that GET only. Anyone allowed to use the reader can obtain the endpoint’s response. Choose a trusted endpoint that will never echo the cookie.

Renew expired sessions through the signing-in service. If the source connection is replaced or the approved rule changes, reconnect the reader.

### Sharing routes with a request handler

To let administrators choose the servers for a linked worker, set `tenant: true` in both permission declarations. Use `https://tenant.invalid` for every route origin and for the origin of the browser start URL. Include a browser account check on the provider. During installation or in **Review plugin access**, enter up to 16 exact HTTPS origins without a trailing slash. Users select the same server on both connections. Removing a server blocks access for its existing connections. A connection cannot transfer its browser session to another server.

For a configurable page, also set `tenantPage: true` on both services and use `/__page__` for exactly one required GET route. Approve a full HTTPS URL instead of an origin, for example `https://one.example.org/catalog/items`. Each server may have one exact page. Its path may contain letters, digits, underscores, hyphens and single slashes between segments. Switchboard substitutes that path in the GET route and in top-level literal strings of XML navigation templates. The receiving worker can use `args.linked.pagePath`. After changing a page, review sharing and reconnect the affected connections.

For linked routes with `peerSession: true` and a fixed page, both plugins can add `"connectionSite": {"domain":"example.org","page":"/catalog/items"}` alongside `tenant` and `tenantPage`. The administrator approves the domain and page. The connection owner enters one HTTPS site such as `https://one.example.org` when signing in. Use a single subdomain without a port, path, query or fragment. Linked connections inherit the site from the selected sign-in connection. To change sites, create a separate sign-in connection.

For a worker that processes several authenticated pages, declare `handler: "request"` and list the client methods in `incoming` on both sides. Use `shareWith` on the browser service and `sessionFrom` on the receiving service. All routes must use the same pair of services and the same public HTTPS origin. Give each route one exact path. Both plugins must agree on the path, methods, allowed query names and headers, encoding and request limits. Clients use the receiving connection.

For tenant-based worker routes, add `peerSession: true` to **every** linked rule on both services to support a direct peer. The owner selects the individual routes on the sign-in connection, shares it with the peer and enables **Share authentication**. The peer selects that connection and must approve the same destination and routes. The sign-in device must stay online. It checks the current share, account and connection binding and enforces the route, headers, body and submission limits for each operation. Only the response status and body travel back. A server may still echo sensitive data. Use this only with trusted endpoints and a trusted peer. Stop authentication sharing to revoke access. Forwarding through a second peer is unsupported.


The browser connection owner approves each shared route separately. The receiving connection can select a subset through optional features. Switchboard checks all selected routes at connection time and checks the source again before sending requests. Changing the selection requires reconnecting. The worker receives the origin and any linked account ID and label in `args.linked`. It can read page content, including any credentials echoed by the server.

Use a relative path such as `ctx.http.fetch('/items?offset=2')`. GET redirects can only lead to another approved GET route on the same origin. POST redirects are rejected. By default only non-GET client operations can trigger POST requests. A POST route allows one submission per operation by default. For batch operations set `maxPosts` on both sides to a value from 1 to 100. An operation can submit at most 100 ordinary POST requests across all linked routes. Concurrent operations on the same linked account return HTTP 409. After an interrupted operation verify what the service saved before retrying.

#### Host-managed HTTP sign-in

A linked session provider can offer an optional `network.http` grant with an empty `rules` array and a `formLogin` object. Put this grant in its own feature. Use separate optional features for browser sign-in and background browser renewal. Approve at least one sign-in method. The connection owner chooses one method and approves each shared route.

The host follows up to 24 steps over HTTPS. It can read pages on the approved `origin`, `issuer` and optional `relay`. The service starts at `start`. Cookies are isolated by origin. The host submits the username, password and a six-digit authenticator code only to the issuer, once each, in that order. Each POST challenge declares a `kind` of `username`, `password` or `code`, an allowed `path`, and input names in `fields`. Optionally require a `formId` and hidden field names in `required`. Set `verificationField` to the hidden anti-forgery field. Return forms must contain a named field in `returns.fields` and target a path in `returns.service` or `returns.relay`. A path ending in a slash includes descendants. Check those destinations and path scopes before approval.

Use `sessionCookie` and `sessionCheck` as for browser identity checks. Switchboard sends the account page to the isolated identification function. Sign-in forms, the setup key and cookie jar remain on the host. A linked endpoint may echo credentials. Choosing automatic sign-in stores the password and setup key together in the encrypted credentials on the instance. Anyone who obtains both can sign in as the account owner. Without that choice, supply both factors again on reconnect.

#### Linked XML requests

For a linked POST route, set `xml: true` on both services to send a string body with `Content-Type: text/xml`. First load an approved page with GET. Switchboard supplies the origin, referring page and cookie. List any application header names in `headers` using lowercase letters only. Switchboard reserves transport and credential headers. XML must start with `<`, end with `>` and omit declarations beginning with `<!`.

A site may use a POST to select a page for reading. A linked XML route can include `GET` in `incoming` only with a `navigation` template and no query. For example, `["<select>", {"type":"integer"}, "</select>"]` permits `<select>2</select>`. A read allows one such POST. A write allows up to two in addition to the ordinary POST budget. Set `maxPosts: 2` to use the same navigation route twice for a write. **Check the meaning of the template and destination before granting access.** Switchboard enforces the request shape. The receiving server determines whether a request changes data.

The template matches the entire body from left to right. Strings match exactly. An `identifier` field matches up to 128 ASCII letters, digits, dots, braces, underscores or hyphens. An `integer` matches up to ten digits with an optional leading minus. A `date-dmy` field matches the shape `DD-MM-YYYY`. Fields consume as much as possible, so separate them with delimiters outside the allowed characters. A bounded group such as `{"type":"repeat","min":1,"max":5,"parts":["<item>",{"type":"identifier"},"</item>"]}` must start with literal text and cannot contain another group.

### Host folders and programs

Host administrators must separately configure resources in `isolated-private/plugin-resources.json` under the data directory. Restrict write access to this file. Bind each entry to the plugin ID, source (lowercase repository followed by a slash and the plugin folder, or `manual`) and local user ID. Use dedicated, stable directories under trusted parents. Never grant a folder containing server data, executables, configuration or credentials.

```json
{
  "folders": [{
    "plugin": "sample-reader", "source": "manual", "user": "example-user-id",
    "root": "documents", "alias": "reports", "path": "/srv/example-reports", "writable": false
  }],
  "programs": []
}
```

Windows folder access is blocked. With `contractOnly: true`, the grant permits host-managed client operations only and requires listing. Removing this restriction requires fresh approval. A `filesystem` grant specifies the root and mode (`read` or `read-write`). Enter the alias when connecting. On macOS and Linux, `ctx.filesystem.read(root, name)` reads one direct text file. `ctx.filesystem.create(root, name, value)` creates a new file only when both the grant and host entry permit writing. Nested paths, overwrites and linked files are unavailable.

#### Sharing a folder with clients

On macOS and Linux, add `"listing": true` to both the `filesystem` grant and its matching host folder entry. The administrator must approve this extension even if the plugin already has write access. The owner selects the folder alias and enables **Allow clients to list and read files** when connecting. Anyone with contract access to this connection can then list file names and read their contents. Removing the host entry or its listing flag blocks further contract reads. The plugin’s own permission to read individual files is separate.

Switchboard provides `filesystem.roots.list`, `filesystem.entries.list`, `filesystem.entries.get` and `filesystem.content.get` directly. Use an empty path for the listing and a single file name for metadata or content. Reads support byte ranges. These operations remain read-only even for writable folders.

To let clients create files, set `"clientCreate": true` and `"listing": true` on both the filesystem grant and the host folder entry. The grant must use `"mode": "read-write"` and the host entry must have `"writable": true`. Unless the grant specifies `contractOnly`, the plugin itself can then create files through its file API. The owner must separately enable listing and creation for contract clients.

Call `filesystem.files.create` with a root ID, a single file name in the path array, base64 data and an idempotency key on the call. The decoded limit is 48 KiB. Reuse the key when retrying the same request. The host checks current permissions even when replaying a receipt. Existing files are never replaced. If a write is reported as uncertain, check the file before trying another key because a partial file may remain. Creation alone never permits replacement, deletion or renaming.

For client replacement and permanent deletion, add `"clientModify": true` alongside `clientCreate` in both the grant and host entry. The owner must enable modification separately. Supply `directoryId` in the host entry as the decimal device and inode separated by a colon. Use `stat -f '%d:%i' PATH` on macOS or `stat -c '%d:%i' PATH` on Linux. Use a private local folder owned by the server user with mode 0700 under trusted parents and no other writers.

Call `filesystem.files.replace` or `filesystem.files.delete` with a fresh idempotency key per intent. Replacement is non-atomic and publishes a new file with mode 0600. It does not preserve old file metadata. After an uncertain outcome, stop writes and check the folder and any hidden `.previous-` and `.pending-` files before retrying. The host can leave recovery files if interrupted or a concurrent creator takes the name. No rename operation is offered.

Only regular files up to 48 KiB with a single hard link are visible. Names must start with an ASCII letter, digit, underscore or hyphen and may also contain dots after the first character. The maximum length is 180 characters. The listing omits subfolders and symbolic links. Use a dedicated folder with at most 1,000 entries, including hidden entries. Listings return up to 100 files per page. Restart from the first page if a cursor becomes stale.

#### Fixed commands

A host-only service declares exactly one required `program` with `fixedCommand: true`, a name, repository and `actions: ["run"]`. Omit dependencies and other permissions. The plugin describes the service. Only the host accepts an encrypted command or runs it. Each invocation uses the exact text with no request interpolation and returns the output directly to the caller.

**A command can use all of the server account’s permissions.** Independently verify the text, shell interpretation, executables and inputs. Protect them from replacement. Add a `commands` array to the resource file. Each decision needs the plugin, source and local user as above, the grant’s name and repository, `allowUnrestrictedProcess: true` and `sha256` of the exact UTF-8 command bytes without an extra newline. Removing approval interrupts the running command. Detached processes can survive. The host uses the platform shell with a 30-second limit and at most 1 MiB of combined output.

To migrate a previously enabled connection offline, add a `fixedCommand` section with the approved package `digest`, original `method`, old boolean setting name in `enabledBy`, original credential field name in `field`, and the approved command digest in `sha256`. Never include the command in review files. A separate local policy decision must already match the original owner.

#### Local program bridges

A `program` with `bridge: {}` and `actions: ["read"]` declares a local service. Use `bridge: {"account":true}` for a service that requires an account name. Keep a single required program and no dependencies. Declare `["write"]` and `["send"]` separately as optional features of the same program. A connection owner must enable those actions, even when installation permits them.

**The external program has the full privileges of the server account.** Review the entry point, all imported modules and native helpers independently. They must enforce the action list, validate account scope and interpret requests only as data. Use a protected, dedicated directory with `entry.mjs`, its local files and at most one `lib` subdirectory. Do not rely on an external module tree or use links. Protect parent directories and the resource policy from replacement.

Add an entry to `bridges` in the resource file with the exact `plugin`, `source`, `user`, grant `name`, `repository`, permitted `actions`, canonical absolute `directory`, lowercase `sha256` and `allowUnrestrictedProcess: true`. The digest covers a compact JSON array of pairs of relative file names and lowercase SHA-256 file digests, in sorted depth-first directory order. The host checks it before and after each invocation. Reconnect after reviewing any change to the files or location.

Switchboard runs the local module with its Node runtime, passes the persistent plugin data directory as an argument and sends one JSON object on standard input. A connect request includes `operation: "connect"`, any account name and approved actions. Return status 200 and a body containing `account` with ID and label and a `scope` object. Other requests use `operation: "request"`, `method`, `path`, any JSON body, saved scope and actions. Return a JSON object with `status` and `body`. Only the host and local program handle connection data. Removing approval interrupts pending work. Check the result of a mutation in the local application before retrying.

For compatible local connections, the offline migration file’s `bridge` section pins the new package `digest`, original `method` and bridge `sha256`. Include `localId` for a single local account. Named accounts require a matching stored account ID and email. Migration keeps a recovery copy and enables reads only. Reconnect to approve optional actions.

#### Background device programs

Device linking uses a distinct `program` approval with `background: true`, `bridge: {"pairing":["qr"]}` and `actions: ["read"]`. Include `"phone"` in the pairing array only when supported. A single optional matching grant can enable `["write"]`. The user chooses read or write access for each connection.

**The approved external program can link devices, store private session data and communicate over the network with the server account’s full permissions.** Require a separate `bridges` entry per owner as above, including `device: true`. The program runs independently of the isolated plugin worker. In addition to the local module files, a device program may include a nested `runtime` directory. The hash includes the runtime. Protect these files and any volume containing session keys, caches or receipts. After restoring a backup, review the program and host policy again on that machine.

The host starts one process per approved owner as needed. It passes JSON lines with a request ID and input on standard input. Each response has the same ID, an `ok` flag and result. For subscriptions, send one batch at a time and wait for acknowledgement after durable publication. Respond to cancellation and stop using the device when the host closes the pipe. A program or policy change interrupts active work. Verify the effect in the app before retrying.

For upgrades, independently verify the new program and replace its local approval. Keep the existing session data. The offline transition file for a compatible independent connection uses `device` with the package `digest`, original `method`, approved program `sha256`, matching pairing `mode` and original `access`. The tool verifies the owner, account and previous access level. Existing write access also requires both write approvals. An interrupted or expired session may still need pairing again.

#### Session programs

Use a background `program` with `actions: ["read"]` and an `authority` declaration to separate a trusted sign-in program from a service that uses its session. Both use the same repository with exact `plugins/<id>` paths. The review identifies the provider, consumer, HTTPS origin, identity route, user and tenant fields and cookie name. A consumer can also declare user OAuth, read and write paths, and event endpoints. Each optional action is a separate grant. The owner chooses a sign-in method and whether to allow writes or live events on each connection. Without an approved method the service cannot connect.

**Both external programs run with the full permissions of the server account.** Inspect the entire package before enabling it. For each program and owner add a separate entry under `authorities` in the same resource file, with the bridge fields listed above and no `device` flag. Include `read` and the selected actions. The provider accepts `browser` and `desktop` independently. Browser sign-in and renewal can reach public and local addresses. Desktop import can read local application data and a macOS Keychain item. The provider handles session credentials. Sharing authentication with a direct peer requires separate permission.

The consumer accepts `oauth`, `source`, `write` and `stream`. Switchboard handles OAuth credentials, session headers, the selected API routes and event WebSockets. The consumer program receives account metadata, responses and event payloads. Treat this information as sensitive. The host checks public addresses, pins connections to a checked address and refuses redirects. The external programs can still make independent network requests outside these restrictions.

For offline migration, use an `authority` section with the package `digest`, original `method`, program `sha256` and a matching `mode` of `desktop`, `browser`, `oauth` or `source`. A consumer needs its original `access` and a source-based connection also needs `reference` set to `authenticationSource`. Migrate providers first. A shared direct peer must advertise the matching provider format and supply the same account before the migrated session can be used. The tool preserves the previous encrypted credentials and configuration, restores matching application settings, and leaves live events disabled until explicitly selected.

#### External programs

A profile gateway can run a separately approved background program. **The program receives the selected profile keys and has the server account’s full permissions**, including access to the local network and internet. Only install a program you trust to enforce the exact operation, destination and profile and to protect stored receipts and keys. Use a small, read-only bundle outside the installed plugin folder.

Declare one required `program` grant with `background: true`, `actions: ["read"]` and `bridge.gateway` containing two disjoint arrays of exact POST paths named `read` and `write`. A service may append a fixed `suffix` to its plugin ID. An optional write grant must have the same declaration with `actions: ["write"]`. The plugin worker only describes the service. Each authorized operation goes directly to the pinned program. It must independently reject read requests that would change data.

Under `bridges` in the host policy, supply the plugin, source, owner, program name, repository, directory, verified bundle SHA-256, actions and `allowUnrestrictedProcess: true`. Add `gateway: { "profiles": [{"id":"sample","baseUrl":"https://service.example.invalid"}], "allowProfileTokens": true }`. Only HTTPS or loopback HTTP endpoints without credentials, queries or fragments are accepted. Each connection owner chooses from this list, enters a JSON map of profile IDs to keys and confirms the transfer separately. Reconnection is required when the approved program or policy changes. Back up the data before upgrading. An imported connection remains inactive until its owner confirms transfer. Optional writes remain off unless selected.


**External programs run with the server account’s permissions.** They can bypass the plugin’s network and file restrictions. A foreground `program` grant lists a name, repository and actions. Each matching host entry also needs `name`, `repository`, `action`, an absolute executable `path`, its independently verified lowercase `sha256`, fixed `args` and `allowUnrestrictedProcess` set to true. Provision the executable locally. Switchboard checks the bytes before launching a temporary copy. `ctx.program.run(name, action)` returns standard output. There is no shell argument field. Use only a trusted, standalone executable that can finish within four seconds.

Alternatively, replace `path` with `"release": {"tag": "v1.0.0", "asset": "worker-linux"}`. Obtain the SHA-256 digest independently. Run `npm run prepare:programs` with the instance data directory selected to download and verify the configured GitHub release assets. Repeat this step after clearing the cache.

For an ongoing task, set `"background": true` in both the program grant and the host entry. Use `await ctx.program.start(name, action)` and `await ctx.program.stop(name, action)`. Repeated starts reuse the same running action for that connection. Output is discarded. Switchboard stops the direct child on connection changes, access revocation or plugin unload. On macOS and Linux, Switchboard also stops processes in the same process group when the direct child stops. Independent descendants can survive, including children that start a new session. On Windows only the direct child is stopped. Switchboard watches the host policy and checks it every 250 milliseconds as a fallback. Removing or changing the matching approval stops the direct child. Stop the program first when you need it to exit before an edit.

#### Reviewed workflows

An optional program for an interactive browser lookup may use `"workflow":{"base":"/drafts"}`, `"background":true` and exactly `"actions":["preview","commit","cancel"]`. Put this program alone in its optional feature and require storage. The connection owner must opt in separately. The trusted executable receives **all approved lookup cookies**. It runs with the server account’s permissions. Do not approve it if it could log credentials, execute caller-provided code or leave detached processes. This mode is unavailable on Windows.

Provision one self-contained executable and add a single matching entry under `workflows` in the host policy. Supply `plugin`, `source`, `user`, `name`, `repository`, `base`, exact HTTPS `origin`, ordered `cookies`, absolute `path`, verified `sha256`, `allowUnrestrictedProcess: true` and `allowSessionTransfer: true`. No command arguments are accepted.

Use POST to the base followed by a UUID and the action, without query parameters. Call `ctx.program.workflow(name, stage, data)`. An empty preview request allows stage `preview` with a structured draft containing the exact `id`. This opens one session for up to five minutes. An empty cancel request allows `cancel`. Commit requires exactly `{"confirm": <preview>}` matching the trusted program’s preview. Inspect the current state via `inspect` and then call `commit` or `cancel` on that request. Only preview accepts data. Save the pending outcome before every irreversible step. Never replay a missing result. Review outstanding external state manually after a process exit, recovery or interruption.

The executable exchanges one line of JSON at a time over standard input and output. Every input includes version 1, a fresh nonce, stage and ID. Preview includes the origin, cookie pairs and draft data. Commit includes the confirmed preview. Reply within 20 seconds with a single line of at most 48 KiB containing the same nonce and a `value` object for the worker. Include a separate `preview` object only on preview. The executable must check the intended targets, show the complete preview, verify it again before submitting and stop when its input closes. Never return credentials. The host rejects a second preview or submission for the same ID using local private markers. These markers do not survive a fresh installation. Reconcile outstanding drafts before using restored data.


## Unrestricted plugin API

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

Use **Version & updates…** to select **Latest release**, **Pin a release**, or **Development branch**, and optionally change GitHub access. The release picker includes prereleases for explicit selection. A pin stores the reviewed commit as well as its release tag: ordinary updates keep that commit even if the tag moves. Select another version or Latest release to unpin. Branch updates follow the chosen ref (leave it empty for the repository default branch). Existing explicit refs keep their previous behavior; existing sources without a ref now follow stable releases. Changes are pinned to the previewed commits; previews expire after ten minutes or become stale when installed plugin code, settings or state changes. Connection records remain in place, but a change of sign-in method can require migration or a fresh sign-in. A failed activation restores every changed plugin's previous files and metadata, but cannot undo external side effects performed by plugin code.

### Preserve sign-ins during an upgrade

Back up the complete instance and its secret key before changing plugins. Review the source, paths and requested destinations. Switchboard stores retired settings separately in the encrypted settings record when an installation changes the source, drops a field, changes its type or moves to isolated access. New settings screens cannot display those values. This protection starts with upgrades performed by a server that supports it. An earlier upgrade may require a pre-upgrade backup.

For an independent HTTP connection moving to host-managed authentication, use an independently reviewed transition file only when the old and new packages, account identity and permitted destinations have been checked. The file pins the plugin ID, repository, folder, both commit hashes, the exact new permission declaration and the compatible method IDs. Never accept a file supplied by the new plugin without checking it against the previous release. Approval of a new network destination alone does not authorize credential transfer.

1. Approve the isolated update from the same repository and folder. Leave new application settings blank. Keep the old connection.
2. Stop the instance. Use its data directory and secret key. From the Switchboard installation run `node server/plugins/migrate-host.ts REVIEWED_FILE CONNECTION_ID`.
3. Check the displayed method, revisions and permissions. If they match your review, repeat the command with `--apply REVIEW_CODE`. Preview each connection separately just before applying it.
4. Restart the instance. Check a read-only request and any saved calls using the connection. A provider can still require a fresh sign-in if a token expired or was revoked.

The command keeps the connection ID and stored tokens. Shared credentials, active sign-in flows and connections with separate policy grants need individual review. If the check fails, keep the backup and old connection. Do not edit the database to force a match.

For a browser connection with an existing local profile and verified account ID, the reviewed file can use a `browser` section with the approved package `digest`, original `method`, exact HTTPS `origin`, saved session field `bundle` and its `format`. This requires a matching server approval and a compatible session containing the account and named cookies. The command keeps the original profile and stores the previous encrypted data with the connection until replacement or deletion. It cannot verify a session online. Reconnect with the original account to enable sharing or background renewal. No other plugin receives access during migration.

A checked browser sign-in may declare `passwordForm: true`. The owner enters a username and password. Switchboard stores them encrypted and fills one password form on the exact approved start URL. The page can read both values. Only use this for a trusted site with a single username field and a same-origin POST form in the top-level page. Background use requires a separate compatible permission for the same start URL and the owner’s renewal choice. To migrate stored credentials, pin the complete start URL as `browser.passwordPage` and verify the original username.

For an optional browser method, include its approved `feature` name in the `browser` section. To retain an existing password and authenticator setup key, use a `form` section instead. Alongside the package digest, method, origin, bundle, format and feature, pin the original `issuer`, any `relay`, the name of the credential object in `login` and the name of its authenticator key field in `setupKey`. Supply field names only. Never put passwords, setup keys or cookies in the policy file. The original login object must contain `username` and `password`. Switchboard checks the saved username, account, server and cookie names. No network request is made during conversion. Reconnect and explicitly approve the issuer before using the retained factors. Automatic sign-in and linked routes stay off until approved by the owner.

For a service that uses a temporary browser for operations, the offline migration also needs an encrypted snapshot prepared by a separately reviewed converter. Use the converter supplied for the exact old and new formats. The review binds the snapshot to the original connection, owner scope, server, page, subject and new package digest. Check the cookie names, local storage keys and record count. Existing records must match the complete snapshot or the migration stops. If interrupted, retry with the same snapshot. Keep the backup until the original account and outstanding operations have been verified. Optional permissions remain disabled.

To keep a local linked connection, migrate its sign-in connection first. Have the owner reconnect and explicitly approve each shared route. Stop the instance again. In the linked plugin’s transition file, the `linked` section pins its `digest`, original `method`, session `format`, `origin`, exact `pagePath` (omit it when both plugins use a fixed path), original configuration field for the source ID (`reference`), and the source plugin’s `provider` ID, `providerPath` and `providerDigest`. Both packages must be from the same repository and commit. Check the original `access` level against the reviewed `features` array. Use an empty array for `read`. Other levels require matching feature names in increasing order through the previous level. Use this only when each level grants exactly the same operations as before. Check every route in the preview. Switchboard retains the original connection ID and binds it to the same owner, account and specific source connection. Only the encrypted recovery snapshot retains the old cookie copy.

For a direct peer source, upgrade and share the sign-in device first and wait for its updated catalogue. Keep the same installed dependency and approval on the receiving device. Include a `peer` object in `linked` with `peer` set to the existing peer ID, `connection` to the remote connection ID and `revision` to its advertised HTTP binding. Verify all three against the owner’s current share. The offline tool checks the original reference and cached catalogue. Every use requires online verification of the same subject and approved routes. A mismatch requires a new review or reconnection.

For administrator-approved API profiles, first configure the destination profile on the upgraded instance. Use `apiProfile` with the reviewed package `digest`, the exact approved `profile` object and `method` set to `oauth`, `personal` or `service-account`. For both OAuth methods include the exact original granted scopes in `retained`. The requested scopes and any reference URL must match the old configuration. Compare the new destination and path with the original service before approving. Service account conversion checks the key, delegated user and issuer. Conflicting administrator client settings stop the conversion.

For a fixed OAuth access choice, use `fixedAccess` with the reviewed package `digest`, original `access` value, matching new `scope`, and the exact list of previously granted scopes in `retained`. Review every retained scope, including identity permissions. A refresh may keep those scopes. A new sign-in requests only the current choice. Use `application: "personal"` for a connection’s own client. To reuse an administrator application from a helper in the same repository, pin its `id`, `path` and `commit` in `application` before updating that helper. If it has already been updated, also supply `archivedBy` with the exact successor commit. Only the most recent encrypted archive from that same repository and folder is eligible, and its destination must still be installed. This copies its client settings into the destination’s host-managed application settings. Verify the client, issuer and destination before applying. Existing conflicting settings stop this conversion. Shared credentials require a separate `shared` declaration with the original credential ID, service, base URL, hosts, scopes, path, methods and read-only status. Verify these against the previous version. The destination must keep or narrow access.

For delegated connections use `"methods":["service-account"]` only after verifying that each previous access level corresponds to the same scope in the new declaration. The tool matches `readonly` or `full` to one unambiguous choice and verifies the stored subject and issuer. It cannot infer previous scopes from a private key. Compare the selected scope and token URL in the preview with the previous configuration.

#### Transfer a session to an isolated authentication adapter

For a device-pairing connection, replace `methods` with `pairing`. Supply the reviewed package SHA-256 `digest`, original `method`, existing device UUID as `clientId`, exact original server or account URL as `target`, and the corresponding `mode` (`account`, `approved`, `internet` or `local`). Verify the device identifier using the old installation's records. The migration leaves extra account subdomains off.

For a host-managed connection profile, replace `methods` with `profile`. Include the reviewed package SHA-256 `digest`, original `service` and `method` IDs, exact existing base URL including any context path as `target`, and the approved `mode` (`fixed`, `approved`, `internet` or `local`). For an existing named static credential, also provide its original ID as `shared`. Only the same owner, format and destination can retain this link. Verify the account check paths and any OAuth application endpoints with the owner before applying. The procedure retains encrypted credentials and rebinds approved connections one at a time.

Get the connection owner’s consent before sharing stored credentials with an adapter. Use the same offline procedure and independently verify the adapter code, credential keys and destinations first. Replace `methods` in the transition file with `adapter`. Supply the reviewed package SHA-256 `digest`, old `method`, exact HTTPS API origin as `target`, and the approved arrays of `credentials` and `config` keys. Check the contents of any nested values. For a redirect method, set `application` to true to preserve compatible client settings. Check the token endpoint before proceeding.

Use `options: []` to leave all optional routes off. A mapping such as `{"feature":"edit","enabledBy":"allowEdit"}` in this list can preserve an existing user choice if the old config value was true and the administrator approved that option. Check the preview for each connection. An unexpected credential key, tenant or package digest blocks the transfer.

#### Transfer a sign-in to an isolated worker

An isolated worker can read a transferred secret. Only use this option if the connection owner agrees and you have reviewed the worker code, including its storage and every permitted destination. The offline command above uses a separate transition file for each old method. Keep the same `id`, `repo`, `path`, `from`, `to` and `permissions` fields. Replace `methods` with a `worker` object containing the approved package SHA-256 `digest` and the old `method`.

For an anonymous connection, omit `worker.transfer`. For an account, specify the old credential field in `transfer.field`, the approved optional feature in `transfer.feature` and its single secret name in `transfer.secret`. The worker receives a JSON string containing `accountId` and `value` through the secret API. Verify that it checks the account before using renewed credentials. The command keeps other credentials out of the worker and leaves other optional features off.

Compare the connection ID, package digest, field mapping and effective permissions in the preview with your records before applying. A change to the active permissions of a worker with a transferred secret requires a new connection review. Keep the old connection until you have verified access.

### Installation API

`POST /api/admin/plugins/install/plan` accepts `{repo, channel?, ref?, path?, githubConnectionId?, expectedId?}`. `expectedId` checks that a single-plugin listing still points to the expected manifest. `POST /api/admin/plugins/update/plan` accepts `{updates: [{id, channel?, ref?, githubConnectionId?}]}` for one or multiple plugins. Both return `{planId, expiresAt, changes, affectedDependents, requiresReview}` without executing downloaded plugin code.

Apply the reviewed preview with `POST /api/admin/plugins/apply` and `{planId, approvals}`. For each change marked `approvalRequired`, include `{id, features: []}` with the selected optional feature IDs. For unrestricted execution, include `{id, features: [], unrestricted: true}` only after accepting the full-access warning. It returns `{ids, changes, plugins}`. The preview belongs to the requesting administrator and can be applied once. An expired or stale preview returns HTTP 409; request a new preview.

For `githubConnectionId`, a string explicitly selects your accessible local or shared peer GitHub connection, `null` uses automatic access, and omission on update prefers the remembered connection before falling back automatically. Set `channel` to `latest` (no ref), `release` (required published release tag in `ref`), or `branch` (optional ref). Omit both fields on updates to retain the saved policy. For compatibility, an explicit `ref` without `channel` selects development tracking; `null` selects the default branch. A pinned dependency is never silently upgraded; choose a compatible version explicitly first.

`POST /api/admin/plugins/releases` accepts `{repo?, path?, pluginId?, githubConnectionId?}` and returns published `{tag, name, prerelease, publishedAt, url}` entries. Use a plugin folder for component releases. `pluginId` can supply an installed plugin's repository/folder and remembered access. Drafts are excluded; older releases remain available for pinning.

The direct install/update endpoints retain their response shapes. If a direct operation needs permission approval or a shared dependency upgrade, they return HTTP 409 with `code: "plugin_review_required"` and the concrete `plan`; review it before sending its `planId` to the apply endpoint.

Use **Review access** to inspect the effective execution mode before enabling an installed plugin.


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

## Activity output previews

Activity previews are core-managed, short-lived representations of eligible local responses, not a way to export complete response bodies. HTTP capture accepts complete UTF-8 JSON and plain-text responses up to 1 MiB. Local MCP results, WebSocket commands and event pages, and contract results can also produce previews. Core sanitizes known secrets and bounds each serialized preview to 16 KiB. The preview is returned in the `preview` property of the owner-only, no-store JSON output endpoint. Structured JSON stays structured; string values are rendered as text. Binary bodies, interrupted responses, peer calls and HTTP bodies over 1 MiB are not captured.

Unknown secrets may remain, so previews can contain sensitive information and must be treated accordingly. Legacy selected-field `outputPreviews` declarations do not restrict capture.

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

### Browser accounts

Use one `network.http` rule with `webAccount` for a host-managed renewable account. Set the exact GET identity path and list its selected fields, accepted OAuth clients and web origins. Declare the issuer, tenant and subject claim names, token exchange paths beneath the tenant and exact renewal scopes. The first client signs in. Additional clients are for previously issued accounts.

The second required grant must be an interactive browser starting at a first-client origin. Optionally add one background browser grant with the same start URL. The connection owner must accept browser network access on the local device and can enable silent renewal separately. The browser has ordinary access to internet and local addresses.

Switchboard observes the token exchange in a temporary context, renews over HTTPS and verifies the subject with the identity API. The worker only describes the service. It cannot read credentials, cookies, browser commands or API responses. Sharing a connection alone does not grant a peer access to renewable credentials.

### Delegated APIs

A single required `network.http` rule with `webApi` lets Switchboard issue and renew delegated credentials. Choose a browser account with the same authority, client, identity endpoint and scope policy, or sign in with OAuth or a device code. A second API audience is available only if both the browser account and the service approve its exact origin and renewal scopes. The worker receives no credentials.

For an application shared by several services, put the settings on the owner and list the product IDs. Each product must declare its owner as a dependency in the same repository and use the same OAuth configuration. Specify the exact issuer, tenant-relative paths, accepted verification origins and base permissions. The connection owner can instead enter a personal client ID and secret. Device authorization never sends a client secret.

Set `access` to the available permission levels. Routes further restrict access by HTTP method, path and chosen permissions. A service with `custom` permissions accepts owner-selected delegated scopes and permits the full approved API path with OAuth. A browser account still enforces the route list. Use `reference` for the basename of a bundled JSON API description in the owner's `openapi/` directory. Declare additional reference names under `alternatives`.
