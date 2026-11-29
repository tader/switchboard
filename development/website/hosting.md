# Hosting proposal — approval required

Owner: Mika coordinates independent review, then asks Thomas to confirm the reviewed commit and concrete hosting/DNS diff. No Pages setting, domain binding, DNS record or repository publication variable was changed during implementation.

## Reviewable deployment

- Repository: `tader/switchboard`; independent static output: `site/dist/`.
- Initial origin: `https://sb.tader.nl`, base path `/`. A later domain move changes `SITE_ORIGIN` in the manual dispatch, not application code. Project Pages uses `https://tader.github.io` with `/switchboard/`.
- Deploy only a reviewed full SHA present on main. The manual workflow builds the checked-in registry snapshot at that SHA; it never refreshes or deploys different registry content silently.
- Build CI has read-only repository access and uploads an artifact. Daily/on-demand refresh creates a candidate artifact; failed refresh exits nonzero before replacing the snapshot and cannot affect the existing deployment. Maintainers review and commit accepted registry updates. This review gate means daily refresh is not automatic daily publication.
- `site-deploy.yml` is workflow-dispatch only, requires `SITE_PUBLICATION_APPROVED=true`, confirmation text `publish-reviewed-site`, a reviewed SHA, and a `github-pages` environment. It never changes DNS or enables Pages.
- Before enabling the variable, Thomas must approve hosting, and a maintainer must configure required reviewers for the environment, including Thomas. Keep a draft implementation PR to avoid the repository's automatic merge until review is complete.

## DNS and HTTPS change to confirm

Architecture observed Cloudflare wildcard-like answers and HTTPS 404 on 29 November 2026. This is historical evidence, not a zone inventory. Before approval, the zone owner must export the current explicit `sb` record if any, wildcard inheritance, proxy mode and TTL, and confirm no service currently owns this hostname.

Proposed diff after that check:

1. Enable GitHub Pages with GitHub Actions as its build source on `tader/switchboard`.
2. Verify `tader.nl` ownership for the GitHub owner if required, using GitHub's exact supplied TXT value. Preserve existing TXT records.
3. Bind `sb.tader.nl` as the repository Pages custom domain.
4. Create/replace only explicit `sb` with CNAME `tader.github.io.`, DNS-only, TTL 300 seconds. Remove conflicting explicit A/AAAA only if present and confirmed. Leave wildcard and sibling names unchanged.
5. Set the approval variable, dispatch the reviewed SHA with the approved origin/base, approve the environment deployment, wait for a valid Pages certificate, and enable Enforce HTTPS.

The confirmation request must include the actual reviewed SHA, artifact/PR, exact before/after zone records, ownership TXT if needed, proxy change and TTL. This file is a proposal; it does not authorize those changes.

## Launch verification and rollback

Check authoritative and public DNS; verify certificate name, chain and expiry; confirm HTTP redirects to HTTPS. Externally load home, plugins, every direct guide, images, code copy, search and a missing URL. Confirm no mixed content, internal instance URLs mistaken for the public domain, or token-bearing assets.

For a content regression redeploy the previous reviewed SHA. For failed DNS/TLS cutover restore the exported records, proxy mode and TTL, or remove the new explicit record if the prior state was wildcard inheritance. Verify prior behavior after propagation before releasing the Pages domain binding. Keep the previous site/domain serving through a later domain move and redirect it only after the replacement works.

## License

The core license source is unresolved. Copy currently says self-hosted and source available; it does not claim an open-source license. Thomas must identify/add the intended license and Mika must verify it before changing that claim. This remains an acceptance gap.

Primary hosting references: [custom Pages workflows](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages), [domain verification](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/verifying-your-custom-domain-for-github-pages), [domain configuration](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site), [HTTPS](https://docs.github.com/en/pages/getting-started-with-github-pages/securing-your-github-pages-site-with-https).
