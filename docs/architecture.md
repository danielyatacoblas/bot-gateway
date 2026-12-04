# Architecture

bot-gateway separates three jobs: **receive** (every platform signs, retries and formats differently), **decide** (agent, memory, limits, human handoff) and **deliver** (every platform has its own API, limits and deadlines). The core only knows the normalized message; channels are interchangeable adapters.

## Components

```mermaid
flowchart LR
  subgraph Platforms
    SIM[Simulator]
    TG[Telegram]
    WA[WhatsApp]
    SL[Slack]
    DC[Discord]
    WEB[Web widget]
  end
  subgraph server [server · Hono]
    WH["POST /webhooks/:channel<br/>GET /webhooks/:channel"]
    WR["/web/session · /web/messages · /web/events (SSE)"]
    PN["/panel"]
  end
  subgraph core
    GW[Gateway]
    ST[(SQLite<br/>events · queue · turns · conversations)]
    RL[RateLimiter per channel]
    CO[Cost and spend caps]
  end
  subgraph agent
    SA[SimpleAgent]
    LLM{{"fake · ollama · claude"}}
    HA[External HttpAgent]
  end
  OT[otel · gen_ai.* traces]

  Platforms --> WH & WR
  WH & WR --> GW
  GW <--> ST
  GW --> RL & CO
  GW --> SA --> LLM
  GW -.-> HA
  GW --> OT
  PN --> GW
  GW -->|adapter.send| Platforms
```

## Life of a message

```mermaid
sequenceDiagram
  participant P as Platform
  participant G as Gateway (webhook)
  participant S as SQLite
  participant W as Worker
  participant A as Agent
  participant C as Channel adapter

  P->>G: POST raw body + signature
  G->>G: verify (signature, replay window); on failure 401
  G->>G: control (PING / url_verification), answered immediately
  G->>G: parse into InboundMessage[]
  G->>S: INSERT event (channel:id) + enqueue, one transaction
  G-->>P: 200 (Discord: {type:5}) within milliseconds
  W->>S: claim the oldest job
  alt conversation in human mode
    W->>S: store the turn (panel inbox)
  else handoff / rate limit / spend cap
    W->>S: system reply, no LLM call
  else
    W->>A: message + last 20 turns
    A-->>W: parts + usage (tokens, provider)
    W->>S: turns + cost + queued reply, one transaction
  end
  W->>C: send(parts degraded to the channel's capabilities)
  C->>P: channel API
  Note over W,C: failure, exponential retry; PermanentError, dead at once
```

## Modules

| Package | Path | Responsibility |
|---|---|---|
| core | `packages/core/` | Types (`message.ts`), contracts (`contracts.ts`), degradation (`capabilities.ts`), HMAC signatures (`signature.ts`), `SqliteBackend` (Store + Queue), `Gateway`, `RateLimiter`, cost, `PermanentError` |
| agent | `packages/agent/` | `SimpleAgent`, `FakeLlm`, `OllamaLlm`, `ClaudeLlm`, `HttpAgent` |
| channel-sim | `packages/channel-sim/` | Simulator channel, `v1=` HMAC-SHA256 signature with timestamp |
| channel-telegram | `packages/channel-telegram/` | Secret token, `Update` parsing, inline keyboards, `TelegramPoller` |
| channel-whatsapp | `packages/channel-whatsapp/` | `hub.challenge`, `X-Hub-Signature-256`, batches, 24-hour window, templates |
| channel-slack | `packages/channel-slack/` | `v0` signature, `url_verification`, events and `block_actions`, Socket Mode envelopes |
| channel-discord | `packages/channel-discord/` | Ed25519, PING/PONG, deferred ack, edit and follow-up with the 15-minute token |
| channel-web | `packages/channel-web/` | Signed session, per-origin CORS, SSE, `WebHub`, `<bot-gateway-chat>` |
| panel | `packages/panel/` | Server-rendered HTML: conversations, cost, take over / release, human reply, JSONL export |
| otel | `packages/otel/` | Trace provider registration (memory, console, OTLP) |
| server | `packages/server/` | Hono app, environment configuration, startup and shutdown |
| simulator | `packages/simulator/` | `SimClient` and the interactive CLI |
| demo | `packages/demo/` | `demo export`: per-channel conversations, traces and the widget |

## Key decisions

| Decision | Why | Rejected alternative |
|---|---|---|
| Signature verification is part of the adapter contract, not an optional middleware | A channel cannot be registered without `verify`; there is no "unsigned" mode to leave on by mistake | Configurable per-route middleware |
| Acknowledge fast, reply from a worker | Discord requires an answer within 3 s and Meta retries for up to 7 days; an LLM call does not fit in that window | Reply inside the webhook |
| Idempotency by `channel:event_id`, stored in the same transaction as the enqueue | A platform retry never yields two replies, even if the process dies between both steps | In-memory dedupe |
| SQLite through `node:sqlite` | Zero native dependencies, one-command demo, real transactions; `Store`/`Queue` are interfaces ready for Postgres | Mandatory Redis |
| Normalized message with parts and capability-based degradation | The agent answers once; each channel shows what it can (buttons become a numbered list) without losing information | One format per channel inside the agent |
| Permanent errors (`PermanentError`) | An expired token or a closed 24-hour window is not fixed by retrying | Retry until `dead` |
| Per-contact rate limit and a global bucket per channel | An abused channel cannot starve the others | One global bucket |
| Per-turn cost at list price with its source; equivalent cost for local runs | Cost is a product metric, and the demo must not invent numbers | Global estimate without a source |
| Metadata-only traces | Messages can carry personal data; their text never reaches an observability backend | Logging full prompts |
| Paid providers off by default | `ALLOW_PAID_LLM=true` is explicit and spend caps apply automatically: no accidental spend | Enable when an API key is present |

## Guarantees

- **Inbound:** exactly one reply per accepted event.
- **Outbound:** at least once. If a reply split into several messages fails halfway, the retry can repeat chunks (channel send APIs take no idempotency key).
- **Ordering:** one worker processes in arrival order. Several workers would need per-conversation serialization.

## Known limits

- One process: the rate limiter and the SSE `WebHub` live in memory. Several replicas need Postgres (`SKIP LOCKED`) and pub/sub.
- Slack Socket Mode: only the envelope parser; the WebSocket client is missing.
- `fixtures/` payloads are synthetic, shaped after each platform's documentation; they still need checking against real traffic.

Deployment and infrastructure: [`infra/README.md`](../infra/README.md).
