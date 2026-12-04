# Contributing to bot-gateway

Thanks for your interest. This is a small project with one maintainer: focused changes with tests get reviewed first.

## Setup

```bash
pnpm install
pnpm check        # lint (Biome) + typecheck (tsc) + tests (Vitest)
pnpm sim          # interactive simulator, no accounts, $0
```

Requirements: Node 24+ and pnpm 12. Tests use no network, accounts or paid LLMs: if a test needs an external API, use a fake `fetch` or a test double.

## Branches (Gitflow)

| Branch | Purpose | Merges into |
|---|---|---|
| `main` | Released code; every release is tagged (`v0.1.0`, …). | — |
| `staging` | Release candidate. | `main` |
| `develop` | Integration of finished work. | `staging` |
| `feature/<topic>` | One feature. | `develop` |
| `test/*`, `chore/*`, `docs/*` | Tests, tooling and CI, documentation. | `develop` |
| `hotfix/<topic>` | Urgent fix to released code; starts from `main`. | `main`, then `staging` and `develop` |

Every merge is a pull request merged with a merge commit, and CI runs on all of them.

## Commits

[Conventional Commits](https://www.conventionalcommits.org/): `feat(channel-slack): …`, `fix(core): …`, `docs: …`, `test: …`, `chore: …`. One commit, one intent.

## Pull requests

- Use the template. `pnpm check` must be green.
- New behavior means a new test. A new channel ships contract tests with payloads in `fixtures/<channel>/` (synthetic, or recorded and sanitized) and negative cases: bad signature, duplicate, invalid payload.
- No secrets or personal data in code, fixtures, logs or screenshots.

## Adding a channel

1. Package `packages/channel-<name>/` with a class implementing `ChannelAdapter` (`packages/core/src/contracts.ts`).
2. `verify` is mandatory and runs before anything else; compare in constant time.
3. `parse` validates the payload shape by hand and returns `InboundMessage[]` with a stable `id` (the idempotency key).
4. `send` throws on failure (the queue retries) and uses `PermanentError` when retrying cannot help.
5. Declare `capabilities`; the gateway degrades whatever the channel cannot show.
6. Export `<channel>FromEnv(env)` and a `make<Channel>Request` helper for tests and the demo.

See [docs/architecture.md](docs/architecture.md).
