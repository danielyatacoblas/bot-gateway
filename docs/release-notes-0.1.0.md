# bot-gateway 0.1.0 — one agent, many channels

First public release. The same AI agent answers on WhatsApp, Telegram, Slack, Discord, a web widget and a built-in simulator, with signature verification on every webhook, an idempotent queue, human handoff and per-conversation cost.

## Highlights

- **Six channels**, each verifying its platform's signature before reading the body: simulator (HMAC), Telegram (secret token), WhatsApp (`X-Hub-Signature-256`), Slack (`v0`), Discord (Ed25519), web (signed session + SSE).
- **Exactly one reply per event**: idempotency key stored in the same transaction as the queue entry; platform retries are absorbed.
- **Acknowledge fast, reply later**: Discord's 3-second deadline and Meta's 7-day retries are handled by a worker with exponential backoff and permanent errors.
- **Human handoff and panel**: take over a conversation, reply as a person, hand it back.
- **Spend safety**: rate limits per contact and per channel, spend caps per conversation and per day, paid providers off by default.
- **Cost and traces**: per-turn cost at list price with its source; OpenTelemetry `gen_ai.*` spans with metadata only.
- **`<bot-gateway-chat>`**: a dependency-free web component with mock, replay and live modes.
- **Runs at $0**: deterministic agent double or local Ollama; the simulator needs no accounts.

## Quality

- 319 tests (Vitest), 91 % line coverage, Biome and TypeScript clean.
- Contract tests per channel with synthetic payloads and negative cases.
- Internal security review: no high-severity findings; six medium/low findings fixed with tests.

## Assets

- `demo.mp4`: 70-second walkthrough (six channels side by side, traces and cost, widget, architecture).

## Not yet

- No channel has been exercised against a live account yet; fixtures are synthetic.
- Claude and Gemini runs are pending (they require paid usage); the published demo data is `source: synthetic`.
- Single process (SQLite); Postgres and pub/sub for replicas are planned for 0.2.
