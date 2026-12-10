## [2.0.1](https://github.com/CoCreateJS/coson/compare/v2.0.0...v2.0.1) (2026-12-10)


### Bug Fixes

* update dependencies and release automation ([7bdda09](https://github.com/CoCreateJS/coson/commit/7bdda09c11cbf1d24711823586699502df88121b))

# [2.0.0](https://github.com/CoCreateJS/coson/compare/v1.0.0...v2.0.0) (2026-12-04)


* feat!: use camelCase identity fields ([b2c6422](https://github.com/CoCreateJS/coson/commit/b2c642220079c3b9bcea72a81329be5f28eee6ea))


### Bug Fixes

* align CRUD methods with DB namespace ([aa0334b](https://github.com/CoCreateJS/coson/commit/aa0334b31e29ea01af007099bac9db4ca58f18f9))
* standardize execute database payloads ([7507709](https://github.com/CoCreateJS/coson/commit/7507709c14a028b676d6a46ee96cbfe4952d2801))


### Features

* **coson:** refine transport value encoding ([881ebea](https://github.com/CoCreateJS/coson/commit/881ebeafa168e1e7cec76d5b5bef070f80a48ea0))


### BREAKING CHANGES

* Replace organization_id and user_id contracts with organizationId and userId.

# 1.0.0 (2026-11-18)


### Features

* add symmetrical CoSON operator transport ([3d21965](https://github.com/CoCreateJS/coson/commit/3d21965a51c51791776a27e342c8f0a5fda9c203))
* initialize coson serialization module ([7223e4f](https://github.com/CoCreateJS/coson/commit/7223e4f5d8c5bb37bad1e28811fe231f3b76bc94))
* update CoSON serialization and benchmarks ([d86f544](https://github.com/CoCreateJS/coson/commit/d86f5447b0a05124583a53b6682274c3c56176a8))

# Changelog

## 1.0.0

- Initial COSON package with portable ESM encode/decode API.
- Added collision-safe structured operators and raw binary framing.
