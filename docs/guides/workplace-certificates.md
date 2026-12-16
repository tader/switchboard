---
title: Workplace certificates
order: 90
---

# Workplace certificates

## Trust a CA for outbound HTTPS

An administrator can add a workplace certificate authority (CA) under **Admin → Certificates → Trust a CA**. Only approve a CA your organization authorizes to authenticate servers across **all destinations and users** of this Switchboard instance. A URL used for inspection does not restrict that authority to one site.

1. Ask IT for the public CA certificate and its SHA-256 fingerprint through an independent, trusted channel. Never paste a private key.
2. Choose **Paste certificate** and enter one PEM certificate, then choose **Review certificate**. Alternatively, choose **Inspect URL** and enter a public HTTPS URL on port 443. **Inspect chain** makes TLS handshakes from the Switchboard server without sending an HTTP request. Paths and queries are ignored.
3. Check the subject, issuer and expiry. You can change the selected issuer. Selecting an intermediate makes it a trust anchor in its own right. If the intended CA is missing, paste the approved public certificate from IT. Servers often omit the root.
4. Compare the entire SHA-256 fingerprint with IT's copy. If it matches, check the acknowledgement and choose **Trust this CA**. If it differs, cancel and contact IT. Reviews expire after five minutes.

**Remove trust** withdraws an approval. Either change takes effect immediately for new requests and may interrupt active connections. Removing a CA can break connections that require it. A chain that verifies independently will keep working. If managed HTTPS pauses after a change, check the saved list and choose **Retry activation**. The saved change survives restart. Check the outcome of interrupted operations before repeating them.

### Coverage and deployment

The instance stores approvals in its own database. They apply to default Node fetch in the server and in-process plugins, including service proxy calls, sign-in exchanges and server-side downloads, and to core DNS-pinned HTTPS discovery. Hostname, expiry and chain verification remain in force. Separate instances, browsers, the standalone updater, workers, subprocesses, custom dispatchers, raw HTTPS and WebSocket clients have separate trust settings. System and browser trust stores are unchanged.

Use one server process per data directory. Configure proxies before startup. In mandatory-proxy deployments set `SWITCHBOARD_CA_INSPECTION=disabled`. The default `auto` also disables direct inspection when a proxy endpoint is configured, even with a `NO_PROXY` match. Use paste for proxy-only networks or private destinations. These settings control inspection only. When Node environment proxy routing is enabled, pinned discovery tunnels to the checked numeric address. If the proxy refuses that route, discovery fails.

If a launcher installs a custom fetch dispatcher or an unrecognized TLS policy, Switchboard preserves that dispatcher and disables additional trust and inspection. Pinned discovery returns a temporary service error when it cannot safely reproduce the policy. Configure the launcher before starting Switchboard and use the packaged Node proxy settings for managed trust.

### Temporarily disable outbound trust

Set `SWITCHBOARD_OUTBOUND_CA=disabled` and restart the current Switchboard version. This retires existing connections, returns managed HTTPS to baseline authorities and makes outbound approvals read-only. Check **Admin → Certificates** for the inactive notice. Existing OAuth metadata exceptions still apply to their own origins. The database retains the saved approvals and audit history.

Remove the setting or set it to `enabled` and restart to apply the saved approvals again. Keep the current database and binary together. Older binaries cannot open the upgraded schema.

## OAuth metadata exceptions

If MCP sign-in reports **Switchboard doesn’t trust this certificate**, your workplace may inspect HTTPS traffic using a company certificate authority. Switchboard uses the operating system’s trusted authorities when fetching OAuth client metadata.

If the error remains, sign in to Switchboard as an administrator and choose **Review certificate** on the error page. Verify the SHA-256 fingerprint with your IT team, confirm the checkbox, then choose **Trust for this host and retry**. Normal account consent follows separately.

Approval trusts the displayed authority only for OAuth client metadata on that exact host and port. It does not change Windows trust or other Switchboard traffic. Normal website certificate renewal under that authority continues working. A genuinely self-signed website certificate is trusted individually and must be reviewed again when replaced.

Manage and remove exceptions under **Admin → Certificates → OAuth metadata exceptions**. Wrong hostnames and expired certificates cannot be approved. If the server does not supply a usable issuing certificate, contact IT. When Switchboard runs remotely, certificate trust is evaluated on its server, not on the computer displaying the page.
