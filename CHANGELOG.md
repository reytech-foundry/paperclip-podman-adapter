# Changelog

## [1.3.1](https://github.com/reytech-foundry/paperclip-podman-adapter/compare/v1.3.0...v1.3.1) (2027-01-01)


### Bug Fixes

* **helper:** sync keycloak-mcp-helper 1.2.0 ([bc37d66](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/bc37d66e241af424deeecd74e2a9cd424c76f5b7))
* **helper:** sync keycloak-mcp-helper 1.2.0 ([a6f05e7](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/a6f05e77ec7e5a29a5887659e7ad8f0f24ca10b4))


### Tests

* **acceptance:** add GAP-11 adapter generic-contract checks (REYA-589) ([718a634](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/718a6344a347aaad56c5621759aca8acf213a6bb))
* **acceptance:** add GAP-11 adapter generic-contract checks (REYA-589) ([6e29673](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/6e2967325895e6b12b264c5a93d4623d5c86a517))
* **acceptance:** keep adapter acceptance test discoverable by npm test (REYA-589) ([661f1f0](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/661f1f0c4e38287568c8290f287275f2d3e3f20b))

## [1.3.0](https://github.com/reytech-foundry/paperclip-podman-adapter/compare/v1.2.0...v1.3.0) (2027-01-01)


### Features

* **security:** add future-change publication gate (REYA-591) ([0bfd1fc](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/0bfd1fc23bb44f0ca1eafbec2fcdff98c230fe0a))


### Bug Fixes

* **image:** pre-create resolv.conf so apk layer is reproducible (REYA-582) ([1b48d2f](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/1b48d2f9358c4c9095bf3b24a66f89bba2b8e0c8))
* **image:** pre-create resolv.conf so the apk layer is reproducible ([b4a8943](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/b4a8943c40e9314cfa799ab257aad81e8bbf7a7b))
* **security:** exempt systemd unit paths from email scan ([d5edb04](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/d5edb04c84f6f2b1d29f294c56d68077289aa831))
* **security:** exempt systemd unit paths from email scan (REYA-582) ([ec2f9b4](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/ec2f9b4054237f2333952f759a76899f6da546cd))


### Code Refactoring

* **security:** drop publication denylist secret for built-in tenant rules (REYA-591) ([6ebb93f](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/6ebb93ffaf24de05405e15c04f3745d3435d855c))


### Continuous Integration

* **security:** remove publication denylist secret handoff (REYA-591) ([2d1a0c5](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/2d1a0c55416da441f15b3c67fa575e2f1d5f95dc))
* **security:** run publication gate tests in dedicated step (REYA-591) ([f4fbfb6](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/f4fbfb62f35b07d7b9fc7d6dc0d8a952ea99b2cb))

## [1.2.0](https://github.com/reytech-foundry/paperclip-podman-adapter/compare/v1.1.4...v1.2.0) (2027-01-01)


### Features

* **opencode:** allow authorized alias model overrides ([f841c4b](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/f841c4b8e648bcac6dcccc36117016c673750b31))
* **opencode:** allow authorized alias model overrides (REYA-582) ([c55a859](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/c55a859a543b7df982bca0c5d197f7acaad6c409))
* **tools:** add tool-release promotion workflow (REYA-587) ([7dfd17c](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/7dfd17c94443203ee6fb52aed54d0b5811b3d156))
* **tools:** declarative runtime tools and tool-release promotion (REYA-587) ([70f1d7e](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/70f1d7e0c64e672c51c4be7ef6280fbbfb4c57e0))
* **tools:** declarative runtime tools and tool-release promotion (REYA-587) ([9ba492a](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/9ba492a2a86821197143c3a8f62b9cd16368e8ad))
* **tools:** declarative runtime tools and tool-release promotion (REYA-587) ([50ad5ba](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/50ad5ba5dfa41a43e57b73744006b7f0e0a10b48))


### Bug Fixes

* **tools:** preserve release-please lock markers and guard upstream reads (REYA-587) ([5940d47](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/5940d47bdf8496485929edb1c75a1e6deae1d82e))
* **tools:** read public upstream releases unauthenticated and restore lock markers (REYA-587) ([2c1757e](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/2c1757e4d41fd50445a2cf40d263e66fa2123891))


### Continuous Integration

* **tools:** run tool-release-tools tests (REYA-587) ([0356b87](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/0356b878058eb6abca878ddf9608d9729481232a))

## [1.1.4](https://github.com/reytech-foundry/paperclip-podman-adapter/compare/v1.1.3...v1.1.4) (2026-12-30)


### Bug Fixes

* **helper:** sync keycloak-mcp-helper 1.1.2 ([6e1c233](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/6e1c2336699ea54d687a4582ec2a91a140648aaa))
* **helper:** sync keycloak-mcp-helper 1.1.2 ([1fd043c](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/1fd043c484f63475e2666fd0902227c18fd8692c))

## [1.1.3](https://github.com/reytech-foundry/paperclip-podman-adapter/compare/v1.1.2...v1.1.3) (2026-12-30)


### Bug Fixes

* **helper:** sync keycloak-mcp-helper 1.1.1 ([2c03862](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/2c03862d7ec60c539a361cf71213f56c1ba68e50))
* **helper:** sync keycloak-mcp-helper 1.1.1 ([d0883a3](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/d0883a3a03e1d09cd8c151f2d7a8ad581d67cbcf))

## [1.1.2](https://github.com/reytech-foundry/paperclip-podman-adapter/compare/v1.1.1...v1.1.2) (2026-12-27)


### Miscellaneous Chores

* **deps:** bump actions/checkout from 4.2.2 to 7.0.1 ([ae96ded](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/ae96ded916f99fc3b88ebd6e8a297a4fcd73970f))
* **deps:** bump actions/setup-node from 4.4.0 to 7.2.0 ([9576913](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/95769131c7df1f0393d5d3c6bc665c3166a27fd1))

## [1.1.1](https://github.com/reytech-foundry/paperclip-podman-adapter/compare/v1.1.0...v1.1.1) (2026-12-26)


### Bug Fixes

* **helper:** sync keycloak-mcp-helper 1.1.0 ([8c01166](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/8c01166b33b9b575d46f59495ba100b583594b64))
* **helper:** sync keycloak-mcp-helper 1.1.0 ([2c01e2d](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/2c01e2d3a1c8b7e8ca88a664b1fabec56ca136e5))

## [1.1.0](https://github.com/reytech-foundry/paperclip-podman-adapter/compare/v1.0.5...v1.1.0) (2026-12-26)


### Features

* **opencode:** reconcile managed model enrollment across both config layers ([68f646a](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/68f646a111e7b4adb49272dae1c5428f857bf07d))
* **opencode:** reconcile managed model enrollment across both config layers (REYA-446) ([61d3b1b](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/61d3b1b010d20bd7b9a2193ab28ab14dc14e16a3))


### Bug Fixes

* **opencode:** preserve staging CA trust for managed provider requests ([2c5158d](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/2c5158d3becc374e0bbdc5187ea735137c55c7a2))
* **opencode:** reconcile config precedence, aliases and aux calls (REYA-451) ([a98c9c7](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/a98c9c79f469fcccab4dc19457959b1ad947e6cd))


### Tests

* **opencode:** include model enrollment doc in public-tree check (REYA-447) ([0b65c26](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/0b65c2693c74352db2434dbbe7c4d7ca6f0fb66b))

## [1.0.5](https://github.com/reytech-foundry/paperclip-podman-adapter/compare/v1.0.4...v1.0.5) (2026-12-21)


### Bug Fixes

* **bridge:** wire managed OpenCode MCP config and keep-id credentials ([ffb548b](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/ffb548bc303bfe2bce1fad1c59c107a33879691a))
* **bridge:** wire managed OpenCode MCP config and keep-id credentials ([7532bbe](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/7532bbe6699ea8ad1d966d8eebdd8fc26757dd76))

## [1.0.4](https://github.com/reytech-foundry/paperclip-podman-adapter/compare/v1.0.3...v1.0.4) (2026-12-20)


### Bug Fixes

* **helper:** sync keycloak-mcp-helper 1.0.1 ([933a323](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/933a323acc2f32949edc3c9d361dd406b1d79233))
* **helper:** sync keycloak-mcp-helper 1.0.1 ([9d5d264](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/9d5d264680bdc42b471972de18c46f111a155eff))

## [1.0.3](https://github.com/reytech-foundry/paperclip-podman-adapter/compare/v1.0.2...v1.0.3) (2026-12-20)


### Bug Fixes

* **release:** decouple helper promotion from adapter release version ([8e2c49d](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/8e2c49d667586cb4d650bbc8357e08772fbdd24c))
* **release:** decouple helper promotion from adapter release version ([8e2454c](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/8e2454c9ce56afc71a2eb450856506f806ac5cd6))

## [1.0.2](https://github.com/reytech-foundry/paperclip-podman-adapter/compare/v1.0.1...v1.0.2) (2026-12-20)


### Bug Fixes

* **release:** keep runtime image config release-version invariant ([5d6f358](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/5d6f358b15216ac8bb03e233048c23cd768acb48))
* **release:** keep runtime image config release-version invariant ([ac260d2](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/ac260d22d9bc54da18c23eaf59edaf642556abb7))


### Miscellaneous Chores

* **release:** keep 1.0.1 baseline for fresh 1.0.2 candidate ([fa664f0](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/fa664f00dfb0b333828d42b00655d3cd5a642e07))

## [1.0.1](https://github.com/reytech-foundry/paperclip-podman-adapter/compare/v1.0.0...v1.0.1) (2026-12-20)


### Bug Fixes

* **ci:** derive plugin archive name from package version ([432f8a5](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/432f8a54d64009d23f817469f5d4e77ac881eabe))
* **ci:** restore pinned setup-node SHA while deriving archive name ([5304ca1](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/5304ca187bf06579ef657ab33e97f3fa2284b261))
* **release:** complete Dependabot proof, upgrade docs, and draft digests ([7b1c647](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/7b1c64731168658bda6ac8720fa80cd1deadad43))
* **release:** complete Dependabot proof, upgrade docs, and draft digests ([684e88e](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/684e88e78b1cdba74c4bc47711e44443327705ed))
* **release:** sync runtime manifest and image version labels with release ([ce8aaef](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/ce8aaefc00bb9dc03387d4d8d210d756561c9fbc))
* **release:** sync runtime manifest and image version labels with release ([08127f8](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/08127f8d0f84ab20fc9b263a72dadcfc9f3d993d))


### Miscellaneous Chores

* **main:** release 1.0.0 ([a0765bd](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/a0765bd780797c39aecdecc639625138e3e81c3c))
* **main:** release 1.0.0 ([ac0b298](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/ac0b298f4d66634a8b8e0eac61dce2077a2562f1))

## 1.0.0 (2026-12-20)


### Features

* **release:** add adapter release automation configuration and notification ([85d5d23](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/85d5d23ba2a24f4a186f9e7601d1fa6e56e523b7))
* **release:** add adapter release packaging, verification and helper synchronization tooling ([22f450c](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/22f450ce41d2daa6097e76cb05fed0c7c4b3d12c))
* **release:** add helper published-release receiver and reviewed sync PR flow ([e682379](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/e68237919ae3fc5c6f873ea2a4d329b9d3db9a95))
* **release:** implement adapter and runtime-image release pipeline ([3fcb083](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/3fcb083c8b964f67c4c541c584328d5f2b70a572))
* **release:** implement seven-asset tag-driven adapter release pipeline ([9679fda](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/9679fdaab0c458c786f54f6211820456468c065a))
* **release:** make base reference Dependabot-visible and add adapter release scan tooling ([2bcaffc](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/2bcaffc8c2bd2c5f96cf5794ed9eed8944f28658))
* **release:** make runtime image workflow a reusable signed digest stage ([4a2661c](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/4a2661cf078589adaa8a4152ea776b1086488303))
* **release:** update image offline checks for key-based signing and Dependabot-visible base ([1a7b617](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/1a7b6171519406f74124805d0c21f74f582c3fa2))


### Bug Fixes

* **helper:** sync keycloak-mcp-helper 1.0.0 ([14b8568](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/14b85689e91ef10c2cb73edddce8737b707caabd))
* **helper:** sync keycloak-mcp-helper 1.0.0 ([5df91e0](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/5df91e0f3b2618234cfc3dd528d21f936e86566e))
* **image:** load pins before pin-profile uses IMAGE_REPO ([02f8a21](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/02f8a21ef0d5592ce2ffc03ce74da9617ba2133b))
* **image:** load pins for --pin-profile in helper promotion ([0a0c24d](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/0a0c24d0faa000a45f3d29232c919e05ca02f3ed))
* **release:** complete Dependabot proof, upgrade docs, and draft digests ([7b1c647](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/7b1c64731168658bda6ac8720fa80cd1deadad43))
* **release:** complete Dependabot proof, upgrade docs, and draft digests ([684e88e](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/684e88e78b1cdba74c4bc47711e44443327705ed))
* **release:** extract version fields in assertReleaseState ([ee93bca](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/ee93bca748dafef5e1b284ec08ad748a0cb880c9))
* **release:** keep draft notes out of the seven-asset upload set ([67f90fe](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/67f90fe83f906e3e2630e4ea716a0869012f8e39))
* **release:** keep draft notes outside the seven-asset upload set ([356b352](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/356b3525ed202c1ec98654933b9d7b7556835372))
* **release:** make runtime image reproducible and fix SBOM scan ([4c18b21](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/4c18b21cefc1a435ed0aa8939e978d899cae8ed7))
* **release:** make runtime image reproducible and SBOM scan compatible ([920f42a](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/920f42aa010f3226e812b7deda30587de0a27e11))
* **release:** pass signing password and re-pin runtime image digest ([93fe6da](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/93fe6da407dd7e18c3d28404a6268fe8fcbb45d8))
* **release:** pass signing password to image cosign steps ([54e4efe](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/54e4efe3b48856fe83793bf17085c264e31ff822))
* **release:** re-pin runner-verified image digest and correct lock inventory ([a265efd](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/a265efd567d40f107042c59913f55fc8944671bf))
* **release:** re-pin runner-verified image digest and reset unpublished v1.0.0 state ([89f84ae](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/89f84ae09693d37c7f6914f8cd50616f3d5d0d74))
* **release:** read version fields in release state checks ([96a0bc0](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/96a0bc0ba8a46482a989fc7437aa67192c36e885))
* **release:** read version fields in release state checks ([060c577](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/060c57708bc8b34055eafb97e15713e28e84db20))
* **release:** request attestations read permission for helper promotion ([f309122](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/f3091227a29e46c716ca0ed391c45ac5204ce4ca))
* **release:** request attestations read permission for helper promotion ([8afe721](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/8afe721f7962b57db51b870366d4c935ee533259))
* **release:** use helper bundle path variable in verifier ([fdf732b](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/fdf732baf664f611e2794f947b605dfa648ad5a1))
* **release:** use supported syft scan and auth configuration ([6049621](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/6049621dd5e2fe221ff2b1c55007d5bdf4fa944d))
* **release:** warm npm cache before offline plugin packaging ([a84f95b](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/a84f95b611dc974e23a1eba6e767d05f2504a55f))
* **release:** warm npm cache before offline plugin packaging ([1b1bd43](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/1b1bd43ac96b08ba66a111b2733dcbe3b30c1bea))
* **release:** warm npm cache before offline plugin packaging ([aaf8a66](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/aaf8a667df032d4481e0326204be23ae72abf4a6))
* **release:** write draft notes outside the seven-asset directory ([236e6e7](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/236e6e70870920d639a42471474bb6c12645811d))
* **test:** derive pinned image fixture from config pin ([0f96800](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/0f96800815ccea80bf87dc61495c48face81978a))
* **test:** derive pinned image fixture from config pin ([bf11df6](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/bf11df65c290ff7b36c128d2cc19a8d156edccf6))


### Documentation

* **release:** document adapter draft, image signing, Dependabot and helper promotion ([6b02c68](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/6b02c6864b99953c37d127a34017f2288265a993))
* **release:** document attestations read permission for helper promotion ([c7068e7](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/c7068e77b0ef03804397d59e527e5e994a0bc6af))


### Tests

* **image:** cover build.sh --pin-profile in a clean environment ([9310591](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/93105915965692b949b50363d6a1b3322057e4c9))
* **release:** accept pinned cosign binary path in SLSA workflow assertions ([2093ba9](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/2093ba92234ca21e37b7e379277850c8b0a37687))


### Miscellaneous Chores

* **main:** release 1.0.0 ([c7c9c06](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/c7c9c06e9a32a511fc6af2cd68953820510e3aab))
* **main:** release 1.0.0 ([6a43390](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/6a433908b27cae06f17cc3a93cb3a802d9a0393b))
* **main:** release 1.0.0 ([50d5d87](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/50d5d87bc99a7efdc361fecdefab0277ce80d6d7))
* **main:** release 1.0.0 ([06c58cd](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/06c58cd82009c44eb856ee635df3bbf4377db4ea))
* **main:** release 1.0.0 ([2aacf3e](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/2aacf3e9834751b8b441baa2e43629cbe0d03c0f))
* **main:** release 1.0.0 ([fa2363b](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/fa2363b6b516c57cee34e40d7671183f769f1d99))
* **main:** release 1.0.0 ([177efa9](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/177efa9437034ea775dd2434ff10d8cf5c116b07))
* **main:** release 1.0.0 ([34289db](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/34289dbbcf60d8788bd4966eeb15bd54d4e55327))
* **main:** release 1.0.0 ([bcfdf16](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/bcfdf16d8ddebb7e660f045eabc92fa103b9c652))
* **main:** release 1.0.0 ([4d5b42f](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/4d5b42f02559aed3fbace47b3d0420a7eef9984f))
* **release:** establish release-automation foundation ([b8cd39d](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/b8cd39df35d6099882fc574777cffb368caa6a57))
* **release:** establish release-automation foundation ([d221667](https://github.com/reytech-foundry/paperclip-podman-adapter/commit/d221667eb93e6248bb71db9970f0c0b55e5d9d56))

## 1.0.0

- Paperclip environment plugin `paperclip-podman-environment` with provider
  `paperclip-podman`, targeting stock Paperclip host `2026.1214.0` and plugin
  SDK `2026.1214.0`.
- Event-driven cancellation cleanup via `events.subscribe` (per-company
  subscription, idempotent cleanup by `io.paperclip.podman.run` label).
- Multi-company configuration support (`multiCompanyConfig: true`).
- Default `networkMode: none` and opt-in `restricted_egress` profile with
  per-attempt bridge, short-lived token, single-attempt serialization and
  idempotent teardown.
- Per-agent read-only credential/config activation binds (one sandbox exposes
  only its own agent's tree).
- Runtime image `ghcr.io/reytech-foundry/paperclip-podman-runtime` pinned by
  digest, with GNU tar 1.35, OpenCode 1.18.34, Node.js 24 and verified
  keycloak-mcp-helper 1.0.0 installed only at `/opt/keycloak-mcp-helper/`.
- Checked-in plugin lockfile constructing the dependency closure from reviewed
  packages, plus deterministic release archive and worker-load verification.
