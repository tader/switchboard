# Product and design context

Source: reviewed TDR-27 design attachment and architecture handoff, 29 November 2026. Audience: developers and agent users looking for one self-hosted place to hold service sign-ins; returning readers need direct documentation and plugin discovery. Primary journey: choose install → first administrator sign-in → GitHub read and access → MCP read → author a plugin. There is no hosted product or visitor sign-in on this public site.

Direction: follow the designer's split, product-led introduction. Alternatives considered were a documentation-first manual and a directory-first catalog; both bury the initial explanation and installation choice. The chosen opening pairs a clear offer with actual console evidence, then explains request flow, plugin availability and installation choices. Guides use a quiet reading measure and navigation; the registry uses comparable rows with source metadata rather than marketing cards.

Tokens follow the handoff: neutral `#fafafa` canvas, `#18181b` text, `#52525b` supporting text, `#4338ca` emphasis, 17px base text, system/Inter font stack without remote font requests. Small screens retain reading order, wrap metadata, and offer a native menu disclosure. Source, install prerequisites and permissions remain explicit. No testimonials, adoption metrics or cloud sign-up are invented.

Working implementation adjustments: use initial-letter icons for registry entries instead of requests to upstream icon hosts. Screenshots come from an isolated real console with synthetic public demo data. Native app first-run captures require a separate test installation; do not capture or reconfigure the owner's existing desktop instance.
