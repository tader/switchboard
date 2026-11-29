# GitHub Pages — publish after independent review

Thomas approved GitHub Pages at its default project URL on 29 November 2026. Production is `https://tader.github.io/switchboard/`, with origin `https://tader.github.io` and base path `/switchboard/`. The earlier custom-domain/DNS proposal is superseded; no DNS or custom-domain work remains in scope.

Mika coordinates independent review of the draft PR and final commit. This implementation does not enable Pages or deploy before that review.

## Deployment

1. Complete independent review, accept the PR, and merge the reviewed code to main.
2. Enable Actions-based GitHub Pages for `tader/switchboard`. Use the default project URL; do not configure a custom domain.
3. Configure the `github-pages` environment with required independent reviewers. Set repository variable `SITE_PUBLICATION_APPROVED=true` only after review.
4. Dispatch `site-deploy.yml` from main with the full reviewed SHA and the default origin/base. The workflow verifies that SHA is an ancestor of main and builds the checked-in registry snapshot. It never refreshes registry content during deployment.
5. An independent reviewer approves the environment deployment. No additional hosting/DNS confirmation is needed: Thomas has already approved this hosting target.
6. Verify the returned deployment URL is `https://tader.github.io/switchboard/`. Check HTTPS, home, Plugins, every direct installation/guide URL, images, search, copy, fragments and 404 behavior under `/switchboard/`. Record the deployed SHA and results on TDR-27.

Read-only site CI builds both root and production project paths. Daily/on-demand registry refresh uploads a validated candidate; it cannot deploy. Maintainers review and commit the accepted snapshot before publishing it. Failed refresh leaves the checked-in snapshot and live deployment untouched. The UI shows provenance and warns if stale.

For a regression, dispatch the previous reviewed main SHA with the same origin/base and independently approve that deployment. A later domain move remains configurable using `SITE_ORIGIN` and `SITE_BASE_PATH`, but is outside this delivery.

## License

Thomas approved standard MIT. The root `LICENSE` uses copyright 2026 Thomas A. de Ruiter (the public owner profile); first repository commits are from 2026. Core, web and site package/lockfile metadata declare MIT, without changing third-party package notices. The site renders the exact root license text and links a plain-text copy. Public plugin licensing is separate work under TDR-28; no blanket plugin license claim is made.

Primary references: [custom Pages workflows](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages), [Pages HTTPS](https://docs.github.com/en/pages/getting-started-with-github-pages/securing-your-github-pages-site-with-https), [standard MIT text](https://opensource.org/license/mit).
