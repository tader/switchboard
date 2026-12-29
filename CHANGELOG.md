# Changelog

## [0.34.2](https://github.com/tader/switchboard/compare/v0.34.1...v0.34.2) (2026-12-29)


### Bug Fixes

* keep peer sync alive when a shared sign-in provider is unavailable ([#176](https://github.com/tader/switchboard/issues/176)) ([4763191](https://github.com/tader/switchboard/commit/476319121d034cf393caa7b70244ba267f73d27a))

## [0.34.1](https://github.com/tader/switchboard/compare/v0.34.0...v0.34.1) (2026-12-29)


### Bug Fixes

* open schema 40 databases after returning to classic plugins ([#174](https://github.com/tader/switchboard/issues/174)) ([013a248](https://github.com/tader/switchboard/commit/013a2484ff9c9f3e1a5e22e87ed9a1a004c31534))

## [0.34.0](https://github.com/tader/switchboard/compare/v0.33.1...v0.34.0) (2026-12-29)


### Features

* restore the classic v0.25.0 runtime and plugin model ([#172](https://github.com/tader/switchboard/issues/172)) ([bf8d852](https://github.com/tader/switchboard/commit/bf8d8525e2a345ad6be6c104b785f9d686672dfe))

## [0.33.1](https://github.com/tader/switchboard/compare/v0.33.0...v0.33.1) (2026-12-28)


### Bug Fixes

* keep peer catalogue sync alive when a shared provider is unavailable ([#170](https://github.com/tader/switchboard/issues/170)) ([f592809](https://github.com/tader/switchboard/commit/f5928091bddae084ae30d4d0c1d114fa0b8f369b))

## [0.33.0](https://github.com/tader/switchboard/compare/v0.32.3...v0.33.0) (2026-12-27)


### Features

* guide plugin upgrades with connection impact, backups and staged migrations ([#168](https://github.com/tader/switchboard/issues/168)) ([4a63711](https://github.com/tader/switchboard/commit/4a6371122bf9d9650d0a761fcb5797b69065032b))

## [0.32.3](https://github.com/tader/switchboard/compare/v0.32.2...v0.32.3) (2026-12-27)


### Bug Fixes

* recover linked accounts independently of legacy credential formats ([#166](https://github.com/tader/switchboard/issues/166)) ([096129b](https://github.com/tader/switchboard/commit/096129bd2b3a787c0b115d553cea8141e04ab445))

## [0.32.2](https://github.com/tader/switchboard/compare/v0.32.1...v0.32.2) (2026-12-27)


### Bug Fixes

* verify the original account when switching legacy linked sessions ([#164](https://github.com/tader/switchboard/issues/164)) ([dc1be99](https://github.com/tader/switchboard/commit/dc1be99d2ff2f25fd6c60996f742f60841fd1ee1))

## [0.32.1](https://github.com/tader/switchboard/compare/v0.32.0...v0.32.1) (2026-12-27)


### Bug Fixes

* allow fresh sign-in for verified legacy session providers ([#162](https://github.com/tader/switchboard/issues/162)) ([a1c7027](https://github.com/tader/switchboard/commit/a1c7027b4ffc14066fbfbe65b44a4874e9eca2c9))

## [0.32.0](https://github.com/tader/switchboard/compare/v0.31.0...v0.32.0) (2026-12-27)


### Features

* simplify permission reviews and switch sign-in methods in place ([#160](https://github.com/tader/switchboard/issues/160)) ([a5f7441](https://github.com/tader/switchboard/commit/a5f7441f7981e2b27b0364d53808c8b0d07d9a54))

## [0.31.0](https://github.com/tader/switchboard/compare/v0.30.0...v0.31.0) (2026-12-27)


### Features

* choose a scoped HTTPS site once when linking sign-in connections ([#158](https://github.com/tader/switchboard/issues/158)) ([1a52322](https://github.com/tader/switchboard/commit/1a52322f9b8bf162df29f8e0da497a9a00d37f03))

## [0.30.0](https://github.com/tader/switchboard/compare/v0.29.0...v0.30.0) (2026-12-26)


### Features

* approve plugin changes in bulk and explain blocked updates ([#156](https://github.com/tader/switchboard/issues/156)) ([4cc7159](https://github.com/tader/switchboard/commit/4cc7159a680a6bad74eb875f6de8105bcbb9ef34))

## [0.29.0](https://github.com/tader/switchboard/compare/v0.28.0...v0.29.0) (2026-12-26)


### Features

* isolate delegated API operations and preserve reviewed account bindings ([#152](https://github.com/tader/switchboard/issues/152)) ([fe0906d](https://github.com/tader/switchboard/commit/fe0906d8282e8a4d97a0c43a55810200c2ed6e86))
* scope direct peer sessions, API profiles and isolated transfers ([#153](https://github.com/tader/switchboard/issues/153)) ([390c6fe](https://github.com/tader/switchboard/commit/390c6fee0127b43e4c5b01582972a35ed6987607))


### Bug Fixes

* preserve isolated desktop sessions and bounded response previews ([#155](https://github.com/tader/switchboard/issues/155)) ([81b7970](https://github.com/tader/switchboard/commit/81b79708f41f315a95ec53abadaff7ef5284f1ff))

## [0.28.0](https://github.com/tader/switchboard/compare/v0.27.0...v0.28.0) (2026-12-26)


### Features

* bind isolated service profiles and native programs to explicit approvals ([#150](https://github.com/tader/switchboard/issues/150)) ([2fefad4](https://github.com/tader/switchboard/commit/2fefad46359ad53e3b1dde7821f15b112dd3c5c8))
* isolate sign-in procedures and preserve approved session bindings ([#149](https://github.com/tader/switchboard/issues/149)) ([dcb0417](https://github.com/tader/switchboard/commit/dcb04178f4ce21ebe5f1108d47ebfbb84f575734))
* preserve reviewed OAuth and device sessions across isolated upgrades ([#151](https://github.com/tader/switchboard/issues/151)) ([f56d2ab](https://github.com/tader/switchboard/commit/f56d2ab251eaf68d93d3909743aa7cad3365a1ac))
* scope linked browser sessions and preserve verified accounts ([#147](https://github.com/tader/switchboard/issues/147)) ([038df7d](https://github.com/tader/switchboard/commit/038df7dc135d46f6a8feb27cbf7624e8baffd5bb))

## [0.27.0](https://github.com/tader/switchboard/compare/v0.26.1...v0.27.0) (2026-12-26)


### Features

* migrate isolated connections and support delegated service accounts ([#146](https://github.com/tader/switchboard/issues/146)) ([668dc4b](https://github.com/tader/switchboard/commit/668dc4b55dd7b6ec23c2148ba7b0c32c1f4abff0))
* preserve retired plugin settings and review sign-in migrations ([#143](https://github.com/tader/switchboard/issues/143)) ([7a6ab3a](https://github.com/tader/switchboard/commit/7a6ab3a4992cdcfff4b28c18899d9d285e6802b3))
* scope isolated worker routes by client method and query fields ([#144](https://github.com/tader/switchboard/issues/144)) ([c850c1d](https://github.com/tader/switchboard/commit/c850c1dec1c413bbd59e930fe0957b6af0a7f9cb))

## [0.26.1](https://github.com/tader/switchboard/compare/v0.26.0...v0.26.1) (2026-12-26)


### Bug Fixes

* reduce GitHub request bursts during plugin updates and installs ([#141](https://github.com/tader/switchboard/issues/141)) ([fa4ee65](https://github.com/tader/switchboard/commit/fa4ee65456ce70f606560ed675c241095cda7e82))

## [0.26.0](https://github.com/tader/switchboard/compare/v0.25.0...v0.26.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* require administrator approval before running installed plugins ([#138](https://github.com/tader/switchboard/issues/138))

### Features

* require administrator approval before running installed plugins ([#138](https://github.com/tader/switchboard/issues/138)) ([7185708](https://github.com/tader/switchboard/commit/7185708d3939257591031e9715b59fe64ef309f8))

## [0.25.0](https://github.com/tader/switchboard/compare/v0.24.0...v0.25.0) (2026-12-21)


### Features

* add batch actions for installed plugins ([#131](https://github.com/tader/switchboard/issues/131)) ([c75cbf5](https://github.com/tader/switchboard/commit/c75cbf512e41b599b1870bda5a146a88da703852))
* add responsive choice matrices, toolbars and file transfers to connection views ([#129](https://github.com/tader/switchboard/issues/129)) ([984b265](https://github.com/tader/switchboard/commit/984b2653b893eb0a3d37f3023c5391e244f4ec15))
* capture useful activity output previews ([#133](https://github.com/tader/switchboard/issues/133)) ([e8215de](https://github.com/tader/switchboard/commit/e8215de512dd0de46cf983e2b009844694ca8a06))
* expose connection-scoped client roles and toolbar selectors to plugins ([#132](https://github.com/tader/switchboard/issues/132)) ([68fa8da](https://github.com/tader/switchboard/commit/68fa8da83528c665f8ffbdb4166febe3ee46cb8e))
* run Compose without an updater and recover activity previews after restores ([#136](https://github.com/tader/switchboard/issues/136)) ([7bf68eb](https://github.com/tader/switchboard/commit/7bf68eb0c68cf985296b16ce8469ce2807e17c27))
* search connections in the console dropdown ([#137](https://github.com/tader/switchboard/issues/137)) ([7db45df](https://github.com/tader/switchboard/commit/7db45df5898c4cdc3a35721e348c60f5319c695e))
* share connection access across clients with reusable roles ([#130](https://github.com/tader/switchboard/issues/130)) ([1c6ba3b](https://github.com/tader/switchboard/commit/1c6ba3b506cedd5af88ec607c8d84057bab1cca8))


### Bug Fixes

* clear sign-in errors when a shared authentication source recovers ([#128](https://github.com/tader/switchboard/issues/128)) ([1d97fd2](https://github.com/tader/switchboard/commit/1d97fd2dd627ff44ff3f1f618f5935b72608b21d))
* prevent scrolling past the end of the page ([#126](https://github.com/tader/switchboard/issues/126)) ([b0fb4c6](https://github.com/tader/switchboard/commit/b0fb4c65006f5921285630ab9ef5995ce3a2e78a))
* show the refresh deadline for renewable API tokens ([#135](https://github.com/tader/switchboard/issues/135)) ([169f282](https://github.com/tader/switchboard/commit/169f282dbc7ce89ef98ecbb6ff774f7bda0dc6c5))
* use the HTTPS default port for pinned OAuth requests ([#134](https://github.com/tader/switchboard/issues/134)) ([4527e5d](https://github.com/tader/switchboard/commit/4527e5dbde8a6aba4a88c3ae2e07532aef69e8d7))

## [0.24.0](https://github.com/tader/switchboard/compare/v0.23.0...v0.24.0) (2026-12-17)


### Features

* expose scoped local plugin operations over REST and MCP ([#122](https://github.com/tader/switchboard/issues/122)) ([10462bf](https://github.com/tader/switchboard/commit/10462bf8ba581b779461f82ec9681a501ed68dbe))
* let plugins provide connection-scoped views and commands ([#119](https://github.com/tader/switchboard/issues/119)) ([6a4fcdd](https://github.com/tader/switchboard/commit/6a4fcddb724d305d74ea8b47782202e834d0f558))
* let users review and submit bug reports and feedback to GitHub ([#121](https://github.com/tader/switchboard/issues/121)) ([93fa127](https://github.com/tader/switchboard/commit/93fa127d238da70d8e52ccce0b5db1696c730dd5))


### Bug Fixes

* allow reviewed issue submission through shared GitHub connections ([#124](https://github.com/tader/switchboard/issues/124)) ([7d64330](https://github.com/tader/switchboard/commit/7d64330290445ff7eb7c9fead1fb4c1783093d9b))
* follow published development releases for managed Compose updates ([#125](https://github.com/tader/switchboard/issues/125)) ([c8f9d8d](https://github.com/tader/switchboard/commit/c8f9d8d160b4eca2da2d4bf90dc37997aeed0ff7))

## [0.23.0](https://github.com/tader/switchboard/compare/v0.22.1...v0.23.0) (2026-12-16)


### Features

* add copyable error reports and safe sign-in recovery ([#117](https://github.com/tader/switchboard/issues/117)) ([aac095f](https://github.com/tader/switchboard/commit/aac095f2debe16ec3800908fc1edc21a9efb2995))
* manage outbound HTTPS certificate authorities in Admin ([#116](https://github.com/tader/switchboard/issues/116)) ([50e31a0](https://github.com/tader/switchboard/commit/50e31a03ca5cc5026a88f1a5b14bba21d4c452a8))

## [0.22.1](https://github.com/tader/switchboard/compare/v0.22.0...v0.22.1) (2026-12-11)


### Bug Fixes

* issue expiring OAuth tokens with refresh support ([#112](https://github.com/tader/switchboard/issues/112)) ([17a9d38](https://github.com/tader/switchboard/commit/17a9d381763add51fae6bd558571ddb50bd6621e))

## [0.22.0](https://github.com/tader/switchboard/compare/v0.21.0...v0.22.0) (2026-12-11)


### Features

* **mcp:** keep truncated JSON responses valid ([#110](https://github.com/tader/switchboard/issues/110)) ([bda7404](https://github.com/tader/switchboard/commit/bda740442eba6407d139c07330e0a70c83709871))
* **mcp:** opt-in redirect following with credential-free download hosts ([#108](https://github.com/tader/switchboard/issues/108)) ([58d414b](https://github.com/tader/switchboard/commit/58d414bfb05ca735a5b78208305f2c9c6d147514))


### Bug Fixes

* **peers:** give imported connections deterministic names ([#109](https://github.com/tader/switchboard/issues/109)) ([f7dab1a](https://github.com/tader/switchboard/commit/f7dab1a59e27d34052c9a17f7d40b1f9e7b1f499))
* report sign-in-required connections in list_connections ([#107](https://github.com/tader/switchboard/issues/107)) ([b3790b3](https://github.com/tader/switchboard/commit/b3790b312f822049a42c29b881a28eb4354aa6f3))

## [0.21.0](https://github.com/tader/switchboard/compare/v0.20.0...v0.21.0) (2026-12-11)


### ⚠ BREAKING CHANGES

* GET/POST /api/connections/:ref/token is removed and clients must use the proxy.

### Features

* **mcp:** teach agents discovery, parameter mapping and limits ([#106](https://github.com/tader/switchboard/issues/106)) ([f7f4db9](https://github.com/tader/switchboard/commit/f7f4db9560b2dec35ad195a3853e79fe1c6c5e8e))
* stop returning provider credentials to API clients ([#104](https://github.com/tader/switchboard/issues/104)) ([4def7aa](https://github.com/tader/switchboard/commit/4def7aa9c089a069afb76e3d974facd82169e6a4))

## [0.20.0](https://github.com/tader/switchboard/compare/v0.19.0...v0.20.0) (2026-12-07)


### Features

* **contracts:** add filesystem v1 and provider conformance ([80fbd2a](https://github.com/tader/switchboard/commit/80fbd2a10dcc4d8521649b3fab2d913382054115))
* **contracts:** add filesystem v1 and reusable conformance checks ([a2f6185](https://github.com/tader/switchboard/commit/a2f6185116c3595c7dcb2914a0dc9f7e557085c7))


### Bug Fixes

* **contracts:** bound compiled schema retention across peer calls ([5c5cb3d](https://github.com/tader/switchboard/commit/5c5cb3ddb13ccf9a9853658ce97495ee2d904db2))
* **contracts:** validate filesystem ranges and directory children ([2d77c10](https://github.com/tader/switchboard/commit/2d77c1057b9b11c4853b6311c3ea8a7032476a23))

## [0.19.0](https://github.com/tader/switchboard/compare/v0.18.1...v0.19.0) (2026-12-01)


### Features

* add authenticated Cloudflare desktop sharing ([0181dee](https://github.com/tader/switchboard/commit/0181dee76d370bb18b50d6873927a92a3cad14ff))

## [0.18.1](https://github.com/tader/switchboard/compare/v0.18.0...v0.18.1) (2026-12-01)


### Bug Fixes

* reconcile legacy desktop update retention ([#86](https://github.com/tader/switchboard/issues/86)) ([dec148a](https://github.com/tader/switchboard/commit/dec148a741c9c01ff2a372855b7dcde4e6bc750c))

## [0.18.0](https://github.com/tader/switchboard/compare/v0.17.2...v0.18.0) (2026-11-30)


### Features

* support inbound MCP Tasks ([#84](https://github.com/tader/switchboard/issues/84)) ([7beb4f5](https://github.com/tader/switchboard/commit/7beb4f53bcf9e04044fc1f5a014f79e993779dbd))

## [0.17.2](https://github.com/tader/switchboard/compare/v0.17.1...v0.17.2) (2026-11-30)


### Bug Fixes

* show inline reconnect in compact connections ([#77](https://github.com/tader/switchboard/issues/77)) ([a91e04e](https://github.com/tader/switchboard/commit/a91e04ed21273c0bec84686a9860503d3b0033ed))

## [0.17.1](https://github.com/tader/switchboard/compare/v0.17.0...v0.17.1) (2026-11-27)


### Bug Fixes

* restore Activity output previews after desktop server updates ([#73](https://github.com/tader/switchboard/issues/73)) ([b3bc7bd](https://github.com/tader/switchboard/commit/b3bc7bd3cf1c4aafbf3432e9cff662eea420d274))

## [0.17.0](https://github.com/tader/switchboard/compare/v0.16.0...v0.17.0) (2026-11-26)


### Features

* add expiring redacted Activity output previews ([c4ff1ae](https://github.com/tader/switchboard/commit/c4ff1ae1f6d074f988b61af8257d0ac44221860c))


### Bug Fixes

* abbreviate credential method in activity table ([#69](https://github.com/tader/switchboard/issues/69)) ([0dbe759](https://github.com/tader/switchboard/commit/0dbe75976f42b8fa25d44d86b9229974e6aed004))

## [0.16.0](https://github.com/tader/switchboard/compare/v0.15.0...v0.16.0) (2026-11-25)


### Features

* add installation-only GitHub rate-limit token ([81fce24](https://github.com/tader/switchboard/commit/81fce2404ffcec83a53cc5b033c4f2c041124306))
* add installation-only GitHub rate-limit token ([#66](https://github.com/tader/switchboard/issues/66)) ([b005fa1](https://github.com/tader/switchboard/commit/b005fa18485ad6f317d68680e60a8533ea793a54))
* add native Windows runtime support ([#64](https://github.com/tader/switchboard/issues/64)) ([a945e28](https://github.com/tader/switchboard/commit/a945e28175fd8f421f8427b5b5f041428e44473b))


### Bug Fixes

* support scoped workplace certificates during MCP sign-in ([#65](https://github.com/tader/switchboard/issues/65)) ([df8b24f](https://github.com/tader/switchboard/commit/df8b24fddc211032b42014c1a726229f4f9ccdc0))

## [0.15.0](https://github.com/tader/switchboard/compare/v0.14.1...v0.15.0) (2026-11-24)


### Features

* support private local account setup and recovery ([#63](https://github.com/tader/switchboard/issues/63)) ([cab69c5](https://github.com/tader/switchboard/commit/cab69c581bd14fbcc7e5a6b780f52d71041fffcf))


### Bug Fixes

* report updater preflight failures and cancel queued jobs ([#61](https://github.com/tader/switchboard/issues/61)) ([87a475c](https://github.com/tader/switchboard/commit/87a475c1288ba6198c4194c55f65e7b92010f1c7))

## [0.14.1](https://github.com/tader/switchboard/compare/v0.14.0...v0.14.1) (2026-11-12)


### Bug Fixes

* clarify server updates and simplify updater setup ([#59](https://github.com/tader/switchboard/issues/59)) ([1351f36](https://github.com/tader/switchboard/commit/1351f366ef194408158db011cb773283b115ceab))

## [0.14.0](https://github.com/tader/switchboard/compare/v0.13.0...v0.14.0) (2026-11-12)


### Features

* add managed Compose stacks and prepared desktop runtimes ([3473574](https://github.com/tader/switchboard/commit/3473574db518ff2230d61ffc23eb9553a84d57e0))
* complete managed Compose setup and prepared desktop runtimes ([35bd234](https://github.com/tader/switchboard/commit/35bd234e0631cccf3b22c741013dee7c0c8e8825))

## [0.13.0](https://github.com/tader/switchboard/compare/v0.12.0...v0.13.0) (2026-11-12)


### Features

* add managed server updates with staged upgrades and recovery ([f4e5126](https://github.com/tader/switchboard/commit/f4e51267b364c141d599fec3b812b7c3612aca59))
* add managed server upgrades and version checks ([98b60c1](https://github.com/tader/switchboard/commit/98b60c184aefe5f39ef5162e399b6adce09dafc5))
* allow local names for incoming peer connections ([5fb2f3c](https://github.com/tader/switchboard/commit/5fb2f3cf49f96253408c979f3334049925142c7a))
* allow local names for incoming peer connections ([8211373](https://github.com/tader/switchboard/commit/8211373bd89ecabf74f5ecc456cce08b21ce7fc5))


### Bug Fixes

* wait for socket readiness before announcing startup ([0a7da2b](https://github.com/tader/switchboard/commit/0a7da2bbf49ead7e7c07e972f60022d7adf2f07b))
* wait for the listening socket before announcing readiness ([3013faf](https://github.com/tader/switchboard/commit/3013faf1121fb43356cf67135f7e801e19424bf6))

## [0.12.0](https://github.com/tader/switchboard/compare/v0.11.0...v0.12.0) (2026-11-11)


### Features

* share browser profiles across authentication connections ([4ea7b70](https://github.com/tader/switchboard/commit/4ea7b70bd04dbc4c0783e6af3689c1510a6adbe2))
* share browser profiles across authentication connections ([#48](https://github.com/tader/switchboard/issues/48)) ([5b19e3e](https://github.com/tader/switchboard/commit/5b19e3e72d210a4f29997556caf9760609e5ea44))


### Bug Fixes

* reap authentication browsers after host crashes ([1124d23](https://github.com/tader/switchboard/commit/1124d2325cc7fd98af64a62043d2e06e8d7901a7))

## [0.11.0](https://github.com/tader/switchboard/compare/v0.10.1...v0.11.0) (2026-11-10)


### Features

* describe reaction users in messaging contracts ([#46](https://github.com/tader/switchboard/issues/46)) ([b4d07f8](https://github.com/tader/switchboard/commit/b4d07f88a6dae7dad016a4ad77eef9bdaaec9961))

## [0.10.1](https://github.com/tader/switchboard/compare/v0.10.0...v0.10.1) (2026-11-10)


### Bug Fixes

* remember plugin update access while retaining review ([#44](https://github.com/tader/switchboard/issues/44)) ([7ad226a](https://github.com/tader/switchboard/commit/7ad226af6da65d139025e195ef4b38c6c4833ff2))

## [0.10.0](https://github.com/tader/switchboard/compare/v0.9.0...v0.10.0) (2026-11-05)


### Features

* **messaging:** support sender display names ([#42](https://github.com/tader/switchboard/issues/42)) ([ee01ae8](https://github.com/tader/switchboard/commit/ee01ae85f0574d582eb5cab57f5f7cda95e2021c))

## [0.9.0](https://github.com/tader/switchboard/compare/v0.8.3...v0.9.0) (2026-11-04)


### Features

* stage shared contracts and activity-backed change delivery ([#40](https://github.com/tader/switchboard/issues/40)) ([344b159](https://github.com/tader/switchboard/commit/344b159a4a1771cf3cd83e612b948fa1a2b9ca25))

## [0.8.3](https://github.com/tader/switchboard/compare/v0.8.2...v0.8.3) (2026-10-30)


### Bug Fixes

* clear stale connection errors after confirmed recovery ([#38](https://github.com/tader/switchboard/issues/38)) ([5b2be0b](https://github.com/tader/switchboard/commit/5b2be0b5c9957dea9a3d7c75f916c1083f24028c))

## [0.8.2](https://github.com/tader/switchboard/compare/v0.8.1...v0.8.2) (2026-10-23)


### Bug Fixes

* dispose plugin instances after rejected setup ([#36](https://github.com/tader/switchboard/issues/36)) ([c8efbfb](https://github.com/tader/switchboard/commit/c8efbfbc9c09ff3e44527ff69bc38e723e916e0b))

## [0.8.1](https://github.com/tader/switchboard/compare/v0.8.0...v0.8.1) (2026-10-23)


### Bug Fixes

* strengthen authentication and credential boundaries ([#34](https://github.com/tader/switchboard/issues/34)) ([6c68e90](https://github.com/tader/switchboard/commit/6c68e90bb2f50d9e4a38c41e67b527f544ed7657))

## [0.8.0](https://github.com/tader/switchboard/compare/v0.7.2...v0.8.0) (2026-10-22)


### Features

* support browser sign-in and rotating QR presentations ([#33](https://github.com/tader/switchboard/issues/33)) ([1db4d3d](https://github.com/tader/switchboard/commit/1db4d3dbd4b6843df4be6bd7a541a363c8e8afb3))
* support QR device pairing and Debian-based containers ([#31](https://github.com/tader/switchboard/issues/31)) ([8a09c51](https://github.com/tader/switchboard/commit/8a09c51d833ced905290eda600feb6ca93c599f6))

## [0.7.2](https://github.com/tader/switchboard/compare/v0.7.1...v0.7.2) (2026-10-20)


### Bug Fixes

* allow local removal of stale peer connections ([04a976e](https://github.com/tader/switchboard/commit/04a976e849e0becc3b50bd21b79e7c1ccb16700b))
* allow local removal of stale peer connections ([d96d95d](https://github.com/tader/switchboard/commit/d96d95df18a88af1d32be6e0c492aa523314e7b8))

## [0.7.1](https://github.com/tader/switchboard/compare/v0.7.0...v0.7.1) (2026-10-19)


### Bug Fixes

* allow shared authentication sources to recover from errors ([0015192](https://github.com/tader/switchboard/commit/0015192811adc7c78e2f78f97c677abfc0f00810))
* recover errored peer authentication sources ([4a7932a](https://github.com/tader/switchboard/commit/4a7932ab0461055c8984512be3c9bb3747879b3a))

## [0.7.0](https://github.com/tader/switchboard/compare/v0.6.1...v0.7.0) (2026-10-16)


### Features

* hide legacy sign-in choices without breaking connections ([177366d](https://github.com/tader/switchboard/commit/177366dd824b2b1aebbddc7fed7a2e1bf0a3c52e))
* retain legacy auth handlers without offering them in setup ([771c9e9](https://github.com/tader/switchboard/commit/771c9e976da2fd7df7a4b38f6bea0b2a63157c1d))

## [0.6.1](https://github.com/tader/switchboard/compare/v0.6.0...v0.6.1) (2026-10-16)


### Bug Fixes

* retry community catalogs with GitHub connections ([1cdb959](https://github.com/tader/switchboard/commit/1cdb9598327087d6909cac557eb311da5eaf5b41))
* retry community catalogs with GitHub connections ([4faeffc](https://github.com/tader/switchboard/commit/4faeffcb96fba2f75175a2baf4c93388baab2862))

## [0.6.0](https://github.com/tader/switchboard/compare/v0.5.0...v0.6.0) (2026-10-16)


### Features

* batch install community plugins and manage curated lists ([a01c293](https://github.com/tader/switchboard/commit/a01c29388aea97e09732cecf09a55d973abaace0))
* share authentication sources with local and peer connections ([2d3607a](https://github.com/tader/switchboard/commit/2d3607a1b8b8e5dc2d063e5c94346c769d35b06b))
* share authentication sources with local and peer consumers ([ec16817](https://github.com/tader/switchboard/commit/ec168176e88ae080d1f74e0d765fea166fb15256))

## [0.5.0](https://github.com/tader/switchboard/compare/v0.4.1...v0.5.0) (2026-10-16)


### Features

* polish management views and unify protocol consoles ([eb21dd6](https://github.com/tader/switchboard/commit/eb21dd68bedd1c3028c29781e222b12e121f0d24))

## [0.4.1](https://github.com/tader/switchboard/compare/v0.4.0...v0.4.1) (2026-10-15)


### Bug Fixes

* allow shared peer GitHub connections for plugin updates ([8922fab](https://github.com/tader/switchboard/commit/8922fab3bd6ba3a010af31d91466c9645caa8b90))
* use shared peer GitHub connections for plugin updates ([41a883b](https://github.com/tader/switchboard/commit/41a883b909479efaf12742a235e4896f4fa5d087))

## [0.4.0](https://github.com/tader/switchboard/compare/v0.3.0...v0.4.0) (2026-10-15)


### Features

* add authenticated WebSocket proxy and plugin REST bindings ([5a60734](https://github.com/tader/switchboard/commit/5a6073442a7b49817a0de2651fa5dba82ad46822))
* add authenticated WebSocket proxy and plugin REST bindings ([fe73a47](https://github.com/tader/switchboard/commit/fe73a47d88f40d3f4b8ced6d4c966817b8ca7a89))
* include WebSocket operations in the API reference ([44ccedd](https://github.com/tader/switchboard/commit/44ccedddc49bb5bf5c1bee656ebbaac5ae88ec50))
* install and update plugins from published releases ([27bd1c4](https://github.com/tader/switchboard/commit/27bd1c464e3db6c1b2eb3e44206369904b9d72ed))
* share reusable credentials across connections ([14fc8cb](https://github.com/tader/switchboard/commit/14fc8cb47e7df88b811a68550926812d80291859))
* share reusable credentials across connections ([7bb85bb](https://github.com/tader/switchboard/commit/7bb85bb925491babfc167eb3b41a108e52929d18))
* track plugin releases with version pins and development branches ([735f719](https://github.com/tader/switchboard/commit/735f71932d114e7a26c84d63b67170cbb6cc12cb))

## [0.3.0](https://github.com/tader/switchboard/compare/v0.2.0...v0.3.0) (2026-10-13)


### Features

* add managed WebSocket plugin operations ([8884869](https://github.com/tader/switchboard/commit/8884869e460eac41f03f3458d3cef835b3a2e4f7))
* add managed WebSocket plugin operations ([4f576c0](https://github.com/tader/switchboard/commit/4f576c069701404e13ca3ce7aa46978893a80b1d))

## [0.2.0](https://github.com/tader/switchboard/compare/v0.1.3...v0.2.0) (2026-10-09)


### ⚠ BREAKING CHANGES

* replace satellites with bidirectional peers and sharing matrix
* add live plugin catalog and satellite-owned sharing

### Features

* add live plugin catalog and satellite-owned sharing ([c9c0982](https://github.com/tader/switchboard/commit/c9c09823a3f398a443095e22187d0450dd22c9bb))
* replace satellites with bidirectional peers and sharing matrix ([af63576](https://github.com/tader/switchboard/commit/af63576e704934310797cdf00a19c870ef5671f9))


### Bug Fixes

* fetch current community catalog without stale CDN listings ([b22a3f8](https://github.com/tader/switchboard/commit/b22a3f871567757d673c126dd70c82307b8c54f8))
* fetch current community catalog without stale CDN listings ([cb876a3](https://github.com/tader/switchboard/commit/cb876a389d7997e94fa787070f0aab506323f0b2))
* keep community actions visible and simplify page guidance ([80dd590](https://github.com/tader/switchboard/commit/80dd59066f57a485ad188108363628fb2a7d0b13))
* preserve version baselines for initial releases ([554dcb7](https://github.com/tader/switchboard/commit/554dcb7585214182028c388e059a42d4e3b3beac))
* render shared connection icons and simplify matrix headings ([5689f25](https://github.com/tader/switchboard/commit/5689f256683cdf523e63fc7a721453d0eda1cb00))
* show community repository below plugin description ([7ff6275](https://github.com/tader/switchboard/commit/7ff6275df6dd2d1af3da23fc3b341e4f33ec7e8f))
