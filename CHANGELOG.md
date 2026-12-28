# Changelog

## [0.6.1](https://github.com/guneet-xyz/dockyard/compare/v0.6.0...v0.6.1) (2026-12-28)


### Bug Fixes

* require a choice before extending a key to no expiration ([#51](https://github.com/guneet-xyz/dockyard/issues/51)) ([332b2db](https://github.com/guneet-xyz/dockyard/commit/332b2db3ef45769e4bd4b97b32cd3ea254964dce)), closes [#48](https://github.com/guneet-xyz/dockyard/issues/48)

## [0.6.0](https://github.com/guneet-xyz/dockyard/compare/v0.5.1...v0.6.0) (2026-12-26)


### Features

* extend automation key expiry with optional rotation ([#46](https://github.com/guneet-xyz/dockyard/issues/46)) ([beac64a](https://github.com/guneet-xyz/dockyard/commit/beac64a6a9c0dd3b2bcce6ae9915dc302b3688ef))

## [0.5.1](https://github.com/guneet-xyz/dockyard/compare/v0.5.0...v0.5.1) (2026-12-22)


### Bug Fixes

* match the in-app logo to the new favicon ([#40](https://github.com/guneet-xyz/dockyard/issues/40)) ([a9f9e38](https://github.com/guneet-xyz/dockyard/commit/a9f9e383c3be3dbae52f0400e6ad23f3b0c8103b))
* match the login illustration to the new logo ([#43](https://github.com/guneet-xyz/dockyard/issues/43)) ([f48695f](https://github.com/guneet-xyz/dockyard/commit/f48695fb45dff6a2127951bede0cd5eb2572c054))

## [0.5.0](https://github.com/guneet-xyz/dockyard/compare/v0.4.2...v0.5.0) (2026-12-15)


### Features

* update favicon and icon kit from Sigil ([#37](https://github.com/guneet-xyz/dockyard/issues/37)) ([e9efa24](https://github.com/guneet-xyz/dockyard/commit/e9efa24d41f49c1cd934d45f61a60b7b1ea864e2))

## [0.4.2](https://github.com/guneet-xyz/dockyard/compare/v0.4.1...v0.4.2) (2026-12-15)


### Bug Fixes

* **security:** add IP login throttling, trusted proxy support, and cleanup ([#34](https://github.com/guneet-xyz/dockyard/issues/34)) ([7d8515e](https://github.com/guneet-xyz/dockyard/commit/7d8515e7ceae224a8b4c5f30798c1448fd1848c1))
* **security:** enforce streaming request body byte limits ([#30](https://github.com/guneet-xyz/dockyard/issues/30)) ([4cf4f1e](https://github.com/guneet-xyz/dockyard/commit/4cf4f1e198f58dffff2799cc2e78bb94c505220c))
* **security:** isolate JWT signing key from non-root registry ([#31](https://github.com/guneet-xyz/dockyard/issues/31)) ([492f0cd](https://github.com/guneet-xyz/dockyard/commit/492f0cd8489d7d1e0a76ee3c278c414dddc9f653))


### Performance Improvements

* cache registry catalog summaries, popular overview, and service JWTs ([#33](https://github.com/guneet-xyz/dockyard/issues/33)) ([573d17c](https://github.com/guneet-xyz/dockyard/commit/573d17c6743db8e3f26e5b3f6765d1c3f8af1c3e))
* move Distribution HTTP calls outside PostgreSQL transactions and advisory locks ([#36](https://github.com/guneet-xyz/dockyard/issues/36)) ([4941e4d](https://github.com/guneet-xyz/dockyard/commit/4941e4dd53d35e5060bf3ae0a212b4d992ba79dd))
* prune expired registry pull event receipts with received_at index ([#35](https://github.com/guneet-xyz/dockyard/issues/35)) ([81e7396](https://github.com/guneet-xyz/dockyard/commit/81e73963d765441ed21bb7e5a6cd54608e973eb4))

## [0.4.1](https://github.com/guneet-xyz/dockyard/compare/v0.4.0...v0.4.1) (2026-12-10)


### Bug Fixes

* **deps:** patch dependency vulnerabilities across Next.js, Zod, and dev tooling ([#21](https://github.com/guneet-xyz/dockyard/issues/21)) ([f670bfe](https://github.com/guneet-xyz/dockyard/commit/f670bfe34d8bc1605eadf088efa37425010dd70d)), closes [#20](https://github.com/guneet-xyz/dockyard/issues/20)

## [0.4.0](https://github.com/guneet-xyz/dockyard/compare/v0.3.1...v0.4.0) (2026-11-20)


### Features

* show automation keys in a searchable, sortable table ([#18](https://github.com/guneet-xyz/dockyard/issues/18)) ([2226afe](https://github.com/guneet-xyz/dockyard/commit/2226afe53d767b63ec0d532e2acd199344e3e407)), closes [#17](https://github.com/guneet-xyz/dockyard/issues/17)

## [0.3.1](https://github.com/guneet-xyz/dockyard/compare/v0.3.0...v0.3.1) (2026-11-14)


### Bug Fixes

* do not count a publisher's tag lookup right before its push as a pull ([#15](https://github.com/guneet-xyz/dockyard/issues/15)) ([a84512a](https://github.com/guneet-xyz/dockyard/commit/a84512a9fb82e92f54e5bc0f02d58553c88fd760)), closes [#14](https://github.com/guneet-xyz/dockyard/issues/14)

## [0.3.0](https://github.com/guneet-xyz/dockyard/compare/v0.2.0...v0.3.0) (2026-11-13)


### Features

* show the running version and notify admins about newer releases ([#13](https://github.com/guneet-xyz/dockyard/issues/13)) ([70dc405](https://github.com/guneet-xyz/dockyard/commit/70dc405b975187d758b0985bb7053eaf1aca381f)), closes [#12](https://github.com/guneet-xyz/dockyard/issues/12)


### Bug Fixes

* count Docker and containerd pulls that resolve tags with HEAD ([#6](https://github.com/guneet-xyz/dockyard/issues/6)) ([7cbc9ce](https://github.com/guneet-xyz/dockyard/commit/7cbc9cea350387851fcc76ee30418d5f2da17b8a)), closes [#5](https://github.com/guneet-xyz/dockyard/issues/5)

## [0.2.0](https://github.com/guneet-xyz/dockyard/compare/v0.1.0...v0.2.0) (2026-11-08)


### Features

* delete image repositories and projects with typed confirmation ([02831c6](https://github.com/guneet-xyz/dockyard/commit/02831c6b261e5607a2235f5e6817a28749d2fec0))
* showcase popular public projects and images on the homepage ([#4](https://github.com/guneet-xyz/dockyard/issues/4)) ([a827f06](https://github.com/guneet-xyz/dockyard/commit/a827f06b5ce265f0116fb6589f31e6cbb9bc85c2)), closes [#3](https://github.com/guneet-xyz/dockyard/issues/3)
* track and display image and tag pull counts ([bd2d60c](https://github.com/guneet-xyz/dockyard/commit/bd2d60c0d65b6b8d25805fe8efe9500e58090670))
* upload container image archives and edit multiline descriptions ([7f20c93](https://github.com/guneet-xyz/dockyard/commit/7f20c93bb7dce16dae44713b895b30a811c057f1))


### Bug Fixes

* **ci:** bind publishing credentials directly to release environment ([d830468](https://github.com/guneet-xyz/dockyard/commit/d8304687983385a061174682638ab4ee40386c15))
* **ci:** declare release environment credentials in reusable publisher ([c2fe59c](https://github.com/guneet-xyz/dockyard/commit/c2fe59c8e257a424adfe2ad731ece9803516e302))
* **ci:** generate release metadata from the explicit source SHA ([be2f771](https://github.com/guneet-xyz/dockyard/commit/be2f771fa97f93953b927f758855c64d7a75aec4))
* **ci:** verify scoped push permissions before building images ([6985716](https://github.com/guneet-xyz/dockyard/commit/6985716d77cc6287fb2c2597c821460a1b5c4523))
* hide administration navigation from non-admin users ([b3f1753](https://github.com/guneet-xyz/dockyard/commit/b3f175385aa4377267b3892c367c4225f093f232))
* replace archive uploads with project and repository photos ([085322a](https://github.com/guneet-xyz/dockyard/commit/085322a8e111f21f9f3c1c8b56ddb9ce64d24ff4))

## 0.1.0 (2026-10-03)


### Features

* add projects and two-level image namespaces ([0f4b76f](https://github.com/guneet-xyz/dockyard/commit/0f4b76f5c1a6ac0f7a6495b3fdbe0aef77a8daa1))
* add scoped automation keys for projects and images ([5e4fce9](https://github.com/guneet-xyz/dockyard/commit/5e4fce9610418de6ffd066164788a63106423bef))
* add single-endpoint ingress for web and registry ([0a93c08](https://github.com/guneet-xyz/dockyard/commit/0a93c08e6677a3adfe8a9e989d1dfa61eefca85b))
* build Dockyard registry with RBAC and Docker Compose deployment ([7b48b17](https://github.com/guneet-xyz/dockyard/commit/7b48b174af000c538a576977728ca050ded278e2))
* **ci:** publish multi-arch images and automate conventional releases ([f2fece9](https://github.com/guneet-xyz/dockyard/commit/f2fece90da62bbfc723487d22daff7f879a413cb))
* download one-time automation key credentials as JSON ([f50aa6f](https://github.com/guneet-xyz/dockyard/commit/f50aa6faac9a4ec7c2d06b65788ea30387f9da5a))
* generate ingress configuration from environment URLs ([49ea4b6](https://github.com/guneet-xyz/dockyard/commit/49ea4b6d2f97beb909448260128a1f147ccc4c73))
* rotate automation key secrets in place ([ae5dc22](https://github.com/guneet-xyz/dockyard/commit/ae5dc225aa6bf74caa03425ba6ce649a7157beba))
* select automation key projects and images from dropdowns ([e2bd1d7](https://github.com/guneet-xyz/dockyard/commit/e2bd1d71ae55fd31d283ae37ada4f68e2fd613dc))


### Bug Fixes

* **ci:** bootstrap 0.1.0 and unblock release validation ([986f1bf](https://github.com/guneet-xyz/dockyard/commit/986f1bf3d48a78896a5e2b84faa41a93f53dfc76))
* contain automation key credentials within save dialog ([c9f3131](https://github.com/guneet-xyz/dockyard/commit/c9f31318c33a73411eb04c99b43acebae34e26b2))
* keep Compose ingress HTTP behind TLS proxies ([6c019d7](https://github.com/guneet-xyz/dockyard/commit/6c019d7b00979659b071cb0a443dea0452b25707))
