# Independent review corrections

Baseline: PR #75 at `3940b9e`. Scope: the UI Designer's four findings and the technical review's macOS setup troubleshooting finding on TDR-27. Apply these corrections on the existing PR; independent retest and Pages publication remain with Mika.

## Reproduction and corrections

- At 320 CSS px, focus Copy in the GitHub curl example, then scroll its code to the right edge. Before correction the button moved from x=193.42 to x=-109.58 while retaining focus. Copy now lives in a separate toolbar above the independently focusable code scroller; its x=197.83 position stays unchanged. Activation still copies the code, announces success and retains button focus. The authored focus outline is `#c7d2fe` against the actual `#18181b` panel: 11.88:1 contrast. The code scroller has the same high-contrast focus treatment.
- Set Chromium's viewport to 320px and root font to exactly 34px. Before correction document widths were 332px for Plugins and 350px for License on this machine. Long words now wrap in directory and license content, footer links wrap when needed, and the enlarged wordmark wraps as complete flex items. Every one of the 12 pages now measures exactly 320px document width in that stress case. This CSS text-resize test does not substitute for native browser zoom or assistive technology testing.
- At 320, 390, 768 and 1024px, GitHub's On this page disclosure is visible and initially collapsed. Enter opens it and its rate-limit link works by keyboard. At 1440px the same disclosure is expanded in the contents rail. Below the rail breakpoint it appears before the article in DOM/reading order; a media-query listener keeps the presentation appropriate across the breakpoint.
- Recaptured Community on a fresh isolated instance **before** installing GitHub. The row is Available and its row-level Install action is present. The 390px table capture shows the row's download icon; caption and alt text now identify that action correctly. Connections also has an actual 390px capture. Both figures use responsive picture sources with intrinsic dimensions, and the link checker now validates those source paths.
- Added macOS release-lookup troubleshooting for exhausted anonymous GitHub quota (HTTP 403): retry Set Up Switchboard after reset, or save the optional token in Settings → Updates and retry setup. The guide distinguishes quota exhaustion from assets still being published. This behavior and reset recovery were independently reproduced by the technical reviewer; this correction did not rerun native setup or change the desktop app.

## Evidence and retest

`evidence/review-fixes-before.json` and `evidence/review-fixes-after.json` record matching geometry, computed colors, narrow navigation states and text-resize results. The after check covers all 12 routes at 34px root text and five widths for contents navigation. Corrected narrow captures were visually inspected for the action, readable controls and private data. Default-width and interaction regression evidence is recorded separately in `evidence/browser-review-fixes.json`.

Reviewer reproduction:

1. Build with `npm --prefix site run build`, then `npm --prefix site run preview`; open its `/switchboard/` URL.
2. At 320px open GitHub, focus Copy in the curl block, scroll the code to its right edge, and activate Copy. Confirm the button stays visible, outlined and focused after success. Tab into the code region and scroll it by keyboard.
3. At 320px set the root font to 34px, visit Plugins and License, and confirm the document has no horizontal overflow and all text remains available. Repeat the stress case on other routes.
4. At 390 and 768px open On this page by keyboard and follow Check rate limits. At desktop width confirm the contents rail remains usable. Resize across the rail breakpoint.
5. At 390px inspect the GitHub row: Available and the row-level download action must be visible. Open the full-size image to check the desktop Install action. Check the mobile Connections image on Home.

The prior native, non-Chrome, screen-reader, private-repository, interactive OAuth and live Pages coverage limits still apply. No publication or DNS settings were changed.
