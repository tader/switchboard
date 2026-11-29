# Switchboard public site

Independent static build. No Switchboard server, visitor token or API is required.

```sh
cd site
npm ci
npm run build
npm run check
npm run preview
```

`SITE_ORIGIN` defaults to `https://sb.tader.nl`. Set `SITE_BASE_PATH=/switchboard/` and `SITE_ORIGIN=https://tader.github.io` to verify project Pages. Base paths require leading and trailing slashes. `dist/` is disposable output; each guide has its own HTML route.

Edit articles in `content/`. Public registry entries are text-escaped and rendered in HTML before optional client-side filtering. The script preserves `?q=` and offers no-match recovery. Initial-letter icons avoid third-party image requests. Refresh with `npm run refresh`: it resolves official registry main to one SHA, validates schema v1, then atomically replaces the snapshot only after success. An optional `GH_TOKEN` raises API limits; no token enters output.

CI builds on site changes and checks both root and project paths. A daily/on-demand job refreshes a candidate artifact. The reviewed source snapshot remains the last known good until a maintainer reviews and commits the new snapshot. The UI shows provenance and warns after two days. No scheduled job deploys publicly. To accept a candidate, run refresh locally, review the diff, commit the snapshot, and request a reviewed deployment.

Publication is intentionally disabled until hosting approval. See `development/website/hosting.md` for the exact confirmation, environment gate, domain and rollback steps. No license has been verified for the core repository; public copy makes no open-source license claim.
