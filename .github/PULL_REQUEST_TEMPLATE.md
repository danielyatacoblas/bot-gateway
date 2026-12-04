## What changes

<!-- One or two sentences: what this PR does and why. -->

## Type

- [ ] feature
- [ ] fix / hotfix
- [ ] docs
- [ ] test
- [ ] chore / refactor

## How it was tested

- [ ] `pnpm check` (lint + typecheck + tests) is green
- [ ] New or updated tests for the changed behavior
- [ ] If it touches a channel: contract test with a payload in `fixtures/<channel>/`

## Security

- [ ] No secrets, tokens or personal data in code, fixtures, logs or screenshots
- [ ] If it touches a webhook: signature verification still runs before parsing
- [ ] No calls to paid services in tests or CI

## Branch

`feature/*`, `test/*`, `chore/*`, `docs/*` → `develop`. `develop` → `staging` → `main` for releases. `hotfix/*` starts from `main`.
