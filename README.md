<div align="center">

# bot-gateway

**One AI agent, many channels: signed webhooks, an idempotent queue, human handoff and cost per conversation.**

[![CI](https://github.com/danielyatacoblas/bot-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/danielyatacoblas/bot-gateway/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/danielyatacoblas/bot-gateway?include_prereleases&label=release)](https://github.com/danielyatacoblas/bot-gateway/releases)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node 24](https://img.shields.io/badge/Node-24-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
![Tests](https://img.shields.io/badge/tests-319%20passing-brightgreen)
![Demo cost](https://img.shields.io/badge/demo%20cost-%240-black)

![bot-gateway: six channels side by side, the web widget and the panel](docs/showcase.png)

<img src="docs/media/demo.gif" alt="Demo: the same agent answering on six channels, the web widget remembering a name" width="860">

<sub><a href="docs/media/demo.mp4">Full demo video (MP4, 70 s)</a> · live demo on the portfolio platform: coming soon</sub>

</div>

> Portfolio project by [danielyatacoblas](https://github.com/danielyatacoblas). Every message in the screenshots and video is demo data; inbound payloads are synthetic and outbound calls were recorded, not sent.

**Contents:** [Problem](#1-the-problem) · [Purpose](#2-purpose--objective) · [Solution](#3-the-solution) · [Who it's for](#4-who-its-for) · [Value](#5-why-it-matters) · [Architecture](#6-architecture--tech) · [Infrastructure](#7-infrastructure) · [Quality](#8-quality) · [Try it](#9-try-it) · [Roadmap](#10-roadmap) · [Gitflow](#branching-strategy-gitflow) · [License](#11-license-credits--author) · [Español](#resumen-en-español)

---

## 1. The problem

Putting one AI agent on several messaging channels means solving the same problems five times:

- Every platform **signs webhooks differently** (HMAC with a timestamp, a shared token, Ed25519) and an unverified webhook is an open door.
- Every platform **retries differently**: Meta retries for up to 7 days, Slack resends with `x-slack-retry-num`. Without idempotency, users get the same answer twice.
- Deadlines differ: **Discord requires an answer within 3 seconds**, far less than an LLM call.
- Each channel **shows different things**: buttons, images, text limits from 2,000 to 40,000 characters.
- Nobody sees **what each conversation costs** until the bill arrives.

## 2. Purpose & objective

Build the layer between an agent and the channels once, with production habits from day one:

- Verify every webhook before reading it, and make that impossible to turn off.
- Reply exactly once per event, whatever the platform retries.
- Let a person take over a conversation, and cap spend before it happens.
- Prove all of it with tests and a demo that run with no accounts and no cost.

## 3. The solution

The agent receives one normalized message and answers once. The gateway verifies, deduplicates, queues, degrades the answer to what each channel supports and delivers it.

| ![Six channels](docs/screens/channels.png) | ![Signed webhooks](docs/screens/signed-webhooks.png) | ![Traces and cost](docs/screens/traces-cost.png) |
|---|---|---|
| **Same agent, six channels:** simulator, Telegram, WhatsApp, Slack, Discord and web run the same four turns: greeting, name, memory and a request for a person. | **Signed webhooks:** each request shows its verified signature, the acknowledgement (`{type:5}` for Discord), the normalized message and the recorded outbound API call. | **Traces and cost:** steps, tokens and latency per channel; $0 cost and the estimated equivalent if it were Claude Haiku 5.5, with its price source. |
| ![Web widget](docs/screens/widget.png) | ![Panel](docs/screens/panel.png) | ![Human handoff](docs/screens/panel-handoff.png) |
| **`<bot-gateway-chat>`:** a dependency-free web component; mock, replay and live modes. | **Panel:** conversations with turns, cost and mode. | **Human handoff:** take over a conversation, reply as a person, hand it back to the bot. |

| ![Simulator CLI](docs/screens/simulator-cli.png) | ![Architecture](docs/screens/architecture.png) |
|---|---|
| **Simulator CLI:** chat through the real signed webhook route; `/repetir` resends the last event and the gateway ignores the duplicate. | **Architecture:** webhook → verify → parse → idempotent queue → worker → agent → degrade → channel API. |

### What it does

- **Six channels with mandatory signatures:** simulator (HMAC v1), Telegram (secret token, webhook or long polling), WhatsApp Cloud API (`X-Hub-Signature-256`, 24-hour window, templates), Slack (`v0` signature, Events API, Socket Mode envelopes), Discord (Ed25519 interactions, deferred ack), web (signed session, per-origin CORS, SSE).
- **Exactly one reply per event**, idempotency stored in the same transaction as the queue entry.
- **Retries with backoff** and permanent errors that do not waste retries (expired Discord token, closed WhatsApp window).
- **Memory per conversation** (per user inside groups) and **capability-based degradation**: buttons become a numbered list, long text is split at the channel's limit.
- **Human handoff**, **rate limits** per contact and per channel, **spend caps** per conversation and per day.
- **Cost per turn** at list price with its source, and **OpenTelemetry** `gen_ai.*` spans without message text.
- **Providers:** deterministic double, local Ollama, external HTTP agent, and Claude (off unless explicitly allowed).

## 4. Who it's for

- **Small teams and agencies** that want an agent on several channels without paying for a bot platform.
- **Developers** who want to try a bot without creating accounts: the simulator speaks to the real webhook route.
- **Teams with their own agent** (any HTTP service) who need the channel layer, the queue and the human inbox around it.

## 5. Why it matters

- **Trust:** a forged webhook cannot reach the agent; a platform retry cannot double-charge an LLM call or confuse a user.
- **Control:** a person can step in at any time, and spend has a ceiling before it is spent.
- **Speed to channel:** a new channel is one adapter with `verify`, `parse` and `send`; the agent does not change.

### Costs

| Item | Cost | Source |
|---|---|---|
| Demo, tests and CI | $0 | deterministic double, no network |
| One turn with local Ollama | $0 (the Claude Haiku 5.5 equivalent is stored separately, as an estimate) | — |
| One turn with Claude Haiku 5.5 | $0.10 / MTok input, $0.50 / MTok output | [API pricing](https://platform.claude.com/docs/en/about-claude/pricing), checked 2026-11-03 |
| Demo conversation (4 turns) if it were Haiku 5.5 | ≈ $0.00004, estimate | same prices, approximate tokens |
| Telegram, Slack, Discord | $0 platform cost | each platform's documentation |
| WhatsApp | per delivered message by country; the first 1,000 service messages per month per number are free | [WhatsApp pricing](https://developers.facebook.com/docs/whatsapp/pricing), checked 2026-12-03 |

With `LLM_PROVIDER=claude` the gateway applies default caps: USD 0.05 per conversation and USD 1 per day.

## 6. Architecture & tech

```mermaid
flowchart LR
  P["Platforms<br/>sim · Telegram · WhatsApp · Slack · Discord · web"] -->|signed webhook| V[verify]
  V -->|PING / challenge| CT[control]
  V --> PA[parse to normalized message]
  PA --> ID[(idempotency + queue<br/>SQLite, one transaction)]
  ID -->|200 in ms| P
  ID --> W[worker]
  W --> R{human mode? handoff?<br/>rate limit? spend cap?}
  R -->|yes| SYS[system reply<br/>no LLM]
  R -->|no| AG[agent + memory]
  AG --> LLM{{fake · Ollama · Claude · HTTP}}
  AG --> CO[cost + turns + outbound<br/>one transaction]
  SYS --> CO
  CO --> DG[degrade to channel capabilities]
  DG --> AD[adapter.send] --> P
  W -.-> OT[OTel gen_ai.*]
  PN[panel] --> W
```

Sequence diagram and decision table: [`docs/architecture.md`](docs/architecture.md).

### Modules

| Module | Path | Responsibility |
|---|---|---|
| Core | `packages/core/` | Normalized message, contracts, signatures, SQLite Store/Queue, Gateway, rate limits, cost |
| Agent | `packages/agent/` | Simple agent with memory; fake, Ollama, Claude and external HTTP providers |
| Channels | `packages/channel-{sim,telegram,whatsapp,slack,discord,web}/` | Verify, normalize, send and declare capabilities for each platform |
| Panel | `packages/panel/` | Conversations, cost, take over / release, human replies, JSONL export |
| Traces | `packages/otel/` | OpenTelemetry provider (memory, console, OTLP) |
| Server | `packages/server/` | Hono app, environment configuration, startup |
| Simulator | `packages/simulator/` | Signed client and interactive CLI |
| Demo | `packages/demo/` | `demo export` for the portfolio |

### Repository layout

```
packages/
  core/              types, signatures, SQLite, gateway, limits, cost
  agent/             simple agent and LLM providers
  channel-sim/       simulator channel (HMAC v1)
  channel-telegram/  Bot API: webhook and long polling
  channel-whatsapp/  Cloud API: verification, signature, 24-hour window
  channel-slack/     Events API and Socket Mode envelopes
  channel-discord/   Ed25519 interactions
  channel-web/       session, SSE and the <bot-gateway-chat> web component
  panel/             human inbox and cost
  otel/              OpenTelemetry traces
  server/            Hono server and configuration
  simulator/         signed client and CLI
  demo/              demo export
fixtures/            synthetic payloads per channel (contract tests)
demo/                site/ (demo page) and export/ (generated data)
infra/               Dockerfile, Compose, Cloud Run Terraform template
docs/                architecture, screenshots, media, release notes
scripts/             video recording and screenshot capture
.github/             CI, pull request and issue templates
```

### Stack

| Layer | Choice |
|---|---|
| Runtime | Node 24, TypeScript 7, ESM, pnpm 12 workspaces |
| HTTP | Hono 4 with `@hono/node-server` |
| Storage | SQLite through `node:sqlite` (no native build) |
| LLM | Anthropic SDK for Claude; HTTP for Ollama and external agents |
| Observability | OpenTelemetry API + SDK, OTLP exporter |
| Quality | Vitest 5, Biome 2, `tsc`, GitHub Actions |
| Demo | Playwright (`playwright-core`) and ffmpeg for screenshots and video |

### Key decisions

- **Signature verification is part of the adapter contract**, not an optional middleware: a channel cannot be registered without `verify`, and it runs before the body is parsed.
- **Acknowledge fast, reply later:** the LLM call does not fit in Discord's 3 seconds and must not be repeated when Meta retries.
- **SQLite through `node:sqlite`:** zero native dependencies and a one-command demo; `Store` and `Queue` are interfaces ready for Postgres.
- **Paid providers off by default,** with automatic spend caps when turned on.

### Security & privacy

- No webhook is processed without verifying its signature over the raw body, in constant time, with a replay window where the platform allows it.
- Secrets live only in `.env` (git-ignored) and must be 32+ characters, or the server refuses to start. `.env.example` has no values.
- Raw payloads are never stored. Logs and traces carry metadata only; message text never reaches the observability backend.
- What leaves the machine: only replies to the configured channels' APIs and, if enabled, the conversation history sent to the chosen LLM provider. With `fake` or Ollama nothing leaves.
- The agent has no tools; user text is a user turn, never part of the system prompt. Mass mentions are neutralized on Slack and Discord.
- Panel: strong password, origin-checked forms (CSRF) and no framing. Widget: no `innerHTML`.
- An internal security review before v0.1.0 found no high-severity issues; its six medium and low findings are fixed and covered by tests. Report vulnerabilities through [SECURITY.md](SECURITY.md).

## 7. Infrastructure

```mermaid
flowchart LR
  Platforms[Telegram · WhatsApp · Slack · Discord] -->|signed webhooks| CR
  B[Browser with the widget] -->|HTTPS + SSE| CR
  subgraph GCP project [GCP project, template only]
    CR[Cloud Run: bot-gateway<br/>min 0 · max 1 instance]
    SM[(Secret Manager)]
    AR[(Artifact Registry)]
    SM -.-> CR
    AR -.-> CR
  end
  CR -->|replies| Platforms
  CR -.->|optional, off by default| LLM{{LLM provider}}
```

| File | What it is | Status |
|---|---|---|
| [`infra/Dockerfile`](infra/Dockerfile) | One image for the HTTP server; non-root, SQLite on `/data`, health check | Ready |
| [`infra/docker-compose.yml`](infra/docker-compose.yml) | Local stack: gateway + demo page, Ollama behind a profile | Ready |
| [`infra/terraform/`](infra/terraform/) | Cloud Run service, scale to zero, max one instance, Secret Manager | Template, **not applied** |

The demo costs $0 and needs none of this. Details and trade-offs: [`infra/README.md`](infra/README.md).

## 8. Quality

| Check | Result |
|---|---|
| Tests (Vitest) | 319 passing in 25 files (2026-12-04) |
| Coverage | 91.6 % lines, 80.0 % branches (`pnpm test:coverage`) |
| Lint and types | Biome and `tsc` clean |
| Dependency audit | `pnpm audit --prod`: no known vulnerabilities |
| CI | lint, typecheck, tests, demo export and audit on every push and pull request, with `LLM_PROVIDER=fake` and `ALLOW_PAID_LLM=false` |

- **Contract tests per channel** with payloads from `fixtures/` and negative cases: bad signature, stale timestamp, duplicate, invalid payload, foreign application id.
- **Integration tests** run each channel through the real `Gateway` and SQLite: one reply per event, 401 on a bad signature, retries, permanent errors.
- **End to end:** the simulator holds a four-turn conversation with memory through the HTTP route.

### Results

Every number states where it comes from. No channel has been tested against a live account yet.

| Channel | Webhook ack | Replies delivered | Memory ("Te llamas Ana") | Handoff | `source` |
|---|---|---|---|---|---|
| sim | `{"ok":true}` | 4 / 4 | Yes | Yes | synthetic |
| telegram | `{"ok":true}` | 4 / 4 | Yes | Yes | synthetic |
| whatsapp | `{"ok":true}` | 4 / 4 | Yes | Yes | synthetic |
| slack | `{"ok":true}` | 4 / 4 | Yes | Yes | synthetic |
| discord | `{"type":5}` (deferred) | 4 / 4 | Yes | Yes | synthetic |
| web | `{"ok":true}` | 4 / 4 | Yes | Yes | synthetic |

`synthetic` means answers from the deterministic double, not from an LLM; its token counts are approximate (characters / 4). Claude and Gemini runs are pending (they require paid usage). Reproduce with `pnpm demo:export` (or `--llm ollama` for `source: ollama:<model>`); output in `demo/export/`.

## 9. Try it

Requirements: Node 24+ and pnpm 12. Optional: [Ollama](https://ollama.com) for real local answers, Docker for the Compose stack.

```bash
pnpm install
pnpm check          # lint + typecheck + tests, no network, no paid LLM
pnpm sim            # interactive chat with the deterministic double, $0
pnpm sim --ollama   # same, with local Ollama (OLLAMA_MODEL, default llama3.2:3b)
pnpm demo:export    # writes demo/export/ for the portfolio
pnpm demo:local     # gateway + demo page + live widget + panel, $0
```

**Live demo for a client or recruiter:** one command, a 5-minute script and how to stop it in [`docs/LOCAL-DEMO.md`](docs/LOCAL-DEMO.md).

```text
$ pnpm sim
Simulador bot-gateway · LLM: falso (sin costo) · DB: :memory:
u1> me llamo Ana
bot> Mucho gusto, Ana. Lo recordaré.
u1> ¿cómo me llamo?
bot> Te llamas Ana.
u1> /repetir
(evento reenviado: {"ok":true,"accepted":0,"duplicates":1})
```

**HTTP server:** `cp .env.example .env`, set `SIM_WEBHOOK_SECRET` (32+ characters) and run `pnpm dev` (port 8787). Each channel turns on when all its variables are set; a half-configured channel stops the server at startup.

```bash
BODY='{"updates":[{"update_id":"e-1","date":'$(date +%s)',"user":{"id":"ana"},"text":"hola"}]}'
TS=$(date +%s)
SIG="v1=$(printf '%s' "$TS.$BODY" | openssl dgst -sha256 -hmac "$SIM_WEBHOOK_SECRET" -hex | sed 's/^.* //')"
curl -s -X POST localhost:8787/webhooks/sim -H "content-type: application/json" \
  -H "x-sim-timestamp: $TS" -H "x-sim-signature: $SIG" --data-binary "$BODY"
# {"ok":true,"accepted":1,"duplicates":0}   same event again: "duplicates":1 · no signature: 401
```

**Widget on any page:**

```html
<script type="module" src="bot-gateway-chat.js"></script>
<bot-gateway-chat mode="live" endpoint="https://your-gateway.example"></bot-gateway-chat>
<!-- no server: mode="mock", or mode="replay" src="conversations/web-demo-ana.json" -->
```

**Providers:**

| Provider | Status | How to enable |
|---|---|---|
| Deterministic double | Default; used in tests, CI and the demo | `LLM_PROVIDER=fake` |
| Ollama (any local model) | Tested with mocks; ready to run locally | `LLM_PROVIDER=ollama`, `OLLAMA_MODEL` |
| DeepSeek through Ollama (`deepseek-r1:8b`) | Tested with mocks (strips `<think>` blocks) | `LLM_PROVIDER=ollama`, `OLLAMA_MODEL=deepseek-r1:8b` |
| Claude (Haiku 5.5 by default) | Tested with mocks; live run pending (requires paid usage) | `LLM_PROVIDER=claude`, `ALLOW_PAID_LLM=true`, SDK credentials |
| External HTTP agent | Tested with mocks | `LLM_PROVIDER=http`, `AGENT_HTTP_URL` |
| Gemini (Vertex AI) | Planned (0.2) | — |
| DeepSeek (Vertex AI MaaS) | Planned (0.2) | — |

## 10. Roadmap

- **0.2:** Postgres (`SKIP LOCKED`) and pub/sub for several replicas; Slack Socket Mode WebSocket client; Gemini and DeepSeek on Vertex AI; optional voice transcription; check `fixtures/` against real traffic from each platform; npm packages with provenance.
- **0.3:** Discord gateway (WebSocket), optional allow-listed tools for the agent (knowledge search), per-conversation quality metrics.

**Known limitations**

- One process: rate limiter, SSE subscribers and worker live in memory and local SQLite.
- Outbound delivery is at least once: a split reply that fails halfway can repeat chunks.
- Test payloads are synthetic and shaped after each platform's documentation; no live account has been used yet.
- No time-to-first-token in traces (replies are not streamed to the channels).
- CI actions are not pinned by SHA yet, and there is no secret scanning step in CI.

### Branching strategy (Gitflow)

| Branch | Purpose | Merges into |
|---|---|---|
| `main` | Released code; every release is tagged. | — |
| `staging` | Release candidate. | `main` |
| `develop` | Integration of finished work for the next release. | `staging` |
| `feature/*` | One feature, e.g. `feature/discord-channel`. | `develop` |
| `test/*`, `chore/*`, `docs/*` | Tests, tooling and CI, documentation. | `develop` |
| `hotfix/*` | Urgent fix to released code; starts from `main`. | `main`, then `staging` and `develop` |

**Flow:** `feature/*` → pull request into `develop` → pull request `develop → staging` → pull request `staging → main` → version tag on `main`. Every step is a GitHub pull request merged with a merge commit.

History of v0.1.0:

```mermaid
gitGraph
   commit id: "Scaffold monorepo"
   branch staging
   checkout main
   branch develop
   branch feature/core-gateway
   commit id: "Core: message, signatures, queue"
   commit id: "Core: gateway, limits, cost"
   checkout develop
   merge feature/core-gateway
   branch feature/agent-providers
   commit id: "Agent and providers"
   checkout develop
   merge feature/agent-providers
   branch feature/simulator
   commit id: "Simulator channel"
   commit id: "Simulator CLI"
   checkout develop
   merge feature/simulator
   branch feature/telegram-channel
   commit id: "Telegram"
   checkout develop
   merge feature/telegram-channel
   branch feature/web-channel
   commit id: "Web channel and widget"
   checkout develop
   merge feature/web-channel
   branch feature/whatsapp-channel
   commit id: "WhatsApp"
   checkout develop
   merge feature/whatsapp-channel
   branch feature/slack-channel
   commit id: "Slack"
   checkout develop
   merge feature/slack-channel
   branch feature/discord-channel
   commit id: "Discord"
   checkout develop
   merge feature/discord-channel
   branch feature/panel-observability
   commit id: "Panel"
   commit id: "OpenTelemetry"
   checkout develop
   merge feature/panel-observability
   branch feature/http-server
   commit id: "HTTP server"
   checkout develop
   merge feature/http-server
   branch feature/demo-export
   commit id: "Demo export and page"
   checkout develop
   merge feature/demo-export
   branch test/end-to-end
   commit id: "E2E, OTel and demo tests"
   checkout develop
   merge test/end-to-end
   branch chore/infra
   commit id: "Docker and Cloud Run template"
   checkout develop
   merge chore/infra
   branch docs/architecture
   commit id: "Architecture docs"
   checkout develop
   merge docs/architecture
   branch docs/readme
   commit id: "README, screenshots, video"
   checkout develop
   merge docs/readme
   branch chore/ci
   commit id: "CI with mocks"
   checkout develop
   merge chore/ci
   branch chore/release-0.1.0
   commit id: "Changelog and release notes"
   checkout develop
   merge chore/release-0.1.0
   checkout staging
   merge develop
   checkout main
   merge staging tag: "v0.1.0"
   branch hotfix/ci-branches
   commit id: "CI on staging and develop"
   checkout main
   merge hotfix/ci-branches
   checkout staging
   merge hotfix/ci-branches
   checkout develop
   merge hotfix/ci-branches
```

### How to contribute

Read [CONTRIBUTING.md](CONTRIBUTING.md): `pnpm check` green, a test for every behavior change, contract tests for new channels, no secrets or personal data anywhere. Good first issues:

- A Socket Mode WebSocket client for Slack on top of the existing envelope parser.
- A Postgres `Store`/`Queue` with `SKIP LOCKED`.
- Real-traffic fixtures for any channel (sanitized).

## 11. License, credits & author

- **License:** Apache-2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE).
- **Libraries:** Hono, the Anthropic SDK, OpenTelemetry, Vitest, Biome, TypeScript, tsx and Playwright (`playwright-core`); versions in `pnpm-lock.yaml`.
- **Originals:** channel adapters, fixtures (synthetic, written from each platform's public documentation), the web component, the demo page and the recording scripts. No platform logos or trademarks are copied.
- **Author:** [danielyatacoblas](https://github.com/danielyatacoblas) · portfolio: coming soon

---

## Resumen en español

**bot-gateway** pone un mismo agente de IA detrás de WhatsApp, Telegram, Slack, Discord, un widget web y un simulador. Verifica la firma de cada webhook antes de leerlo, responde una sola vez por evento aunque la plataforma reintente, deja que una persona tome la conversación desde un panel y mide el costo de cada conversación.

- **Problema:** cada plataforma firma, reintenta, exige plazos y muestra los mensajes de forma distinta; resolverlo canal por canal es lento y riesgoso.
- **Para quién:** equipos pequeños y agencias que quieren un agente en varios canales sin pagar una plataforma, y desarrolladores que quieren probar un bot sin crear cuentas.
- **Calidad:** 319 pruebas, 91 % de cobertura de líneas, CI solo con mocks y una revisión de seguridad interna con todos los hallazgos corregidos.
- **Probarlo:** `pnpm install && pnpm demo:local` levanta el gateway, la demo, el chat en vivo y el panel (sin cuentas, $0). Guía para mostrarlo en vivo: [`docs/LOCAL-DEMO.md`](docs/LOCAL-DEMO.md).
- **Pendiente:** probar cada canal con una cuenta real, corridas con Claude y Gemini (requieren gasto), Postgres para varias réplicas.
