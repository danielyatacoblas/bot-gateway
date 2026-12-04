# Changelog

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versioning follows [SemVer](https://semver.org/).

## [Unreleased]

### Fixed

- CI now runs on pushes to `staging` and `develop` too, as documented; 0.1.0 only ran it on `main` and pull requests.

## [0.1.0] - 2026-12-04

### Added

- Core: normalized message with parts (text, image, audio, location, buttons), capability-based degradation, SQLite queue with exponential retries and per-event idempotency, per-conversation memory.
- Mandatory signature verification in every channel, enforced by the adapter contract.
- Channels: simulator (HMAC v1), Telegram (webhook with secret token, long polling), WhatsApp Cloud API (GET verification, `X-Hub-Signature-256`, 24-hour window, templates), Slack (Events API with `v0` signature, `block_actions`, Socket Mode envelope parser), Discord (Ed25519 interactions, deferred ack, 15-minute token), web channel with signed sessions, per-origin CORS and SSE.
- `<bot-gateway-chat>` web component with `mock`, `replay` and `live` modes.
- Simple agent with memory; providers: deterministic double, local Ollama, external HTTP agent and Claude (Haiku 5.5, off by default).
- Rate limits per contact and per channel, spend caps per conversation and per day, human handoff.
- Panel with conversations, cost, take over / release and human replies; JSONL export.
- Per-turn cost at list price with its source; equivalent cost for local runs.
- OpenTelemetry traces (`gen_ai.*`, metadata only) with memory, console and OTLP exporters.
- Interactive simulator (`pnpm sim`) and `pnpm demo:export` with an honest `source`.
- Docker image, local Compose stack and a Cloud Run Terraform template (not applied).
- CI with mocks only: lint, typecheck, tests, demo export and dependency audit.

### Security

- Web session rate limit by socket IP (or the last hop with `TRUST_PROXY`), SSE stream caps, panel cannot be framed and its API omits reply context, per-user conversations in groups.
- `@stablelib/ed25519` overridden to ≥ 2.1.0 (GHSA-x3ff-w252-2g7j, transitive dependency).

[Unreleased]: https://github.com/danielyatacoblas/bot-gateway/compare/v0.1.0...develop
[0.1.0]: https://github.com/danielyatacoblas/bot-gateway/releases/tag/v0.1.0
