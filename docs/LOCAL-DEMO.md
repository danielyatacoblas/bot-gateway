# Local demo in one command

Runs the whole demo on your machine with no accounts and $0: the real gateway, the recorded six-channel walkthrough, a live chat widget and the human-handoff panel.

## Start

Requirements: Node 24+ and pnpm 12 (`corepack enable` installs pnpm).

```bash
pnpm install        # first time only
pnpm demo:local     # mock LLM, $0
```

With [Ollama](https://ollama.com) installed and a model pulled (`ollama pull llama3.2:3b`):

```bash
pnpm demo:local --ollama
```

When it is ready the terminal prints:

```text
bot-gateway · demo local (LLM falso, $0)

  Demo grabada (6 canales):   http://localhost:8080/site/
  Chat en vivo (widget):      http://localhost:8080/site/live.html
  Panel:                      http://localhost:8787/panel
      usuario: admin
      contraseña: <random, only for this session>
  Salud del gateway:          http://localhost:8787/health
```

The first start compiles the server with `tsx` and can take up to a minute on a busy machine. Secrets are generated in memory for that session and never written to disk; the SQLite database lives in the system temp folder.

## Show it live (5 minutes)

1. **The problem** — open `http://localhost:8080/site/`. Scene 1 explains why every channel is different.
2. **Same agent, six channels** — press *Reproducir*. Simulator, Telegram, WhatsApp, Slack, Discord and web run the same four turns. Open a *detalle técnico*: verified signature, the acknowledgement (`{type:5}` on Discord), the normalized message and the recorded outbound API call.
3. **Traces and cost** — scroll to the table: tokens, latency, $0 cost and the estimated Claude Haiku 5.5 equivalent with its price source. Point out `source: synthetic`.
4. **Live chat** — open `http://localhost:8080/site/live.html`. This widget talks to the real gateway (signed session, `POST /web/messages`, SSE). Type:
   - `me llamo Ana`, then `¿cómo me llamo?` → memory.
   - `quiero hablar con una persona` → the bot hands the conversation to a human.
5. **Human handoff** — open `http://localhost:8787/panel` (user `admin`, password from the terminal). Open the `web:…` conversation, type a reply and send it: it appears in the widget within a second.
6. **Close** — show `docs/architecture.md` or the architecture scene and mention the test count, CI with mocks and the security review.

Two seeded conversations (`sim:ana`, and `sim:luis` already in human mode) make the panel useful from the start.

## Stop

Press **Ctrl+C** in the terminal. It stops the gateway and the page server and deletes the temporary database. If the process was killed abruptly, the next start removes the leftovers.

Ports in use? Set others: `GATEWAY_PORT=8790 SITE_PORT=8090 pnpm demo:local` (PowerShell: `$env:GATEWAY_PORT=8790; $env:SITE_PORT=8090; pnpm demo:local`).

## Alternative: Docker Compose

```bash
cp .env.example .env    # set SIM_WEBHOOK_SECRET, WEB_SESSION_SECRET and PANEL_PASSWORD (32+ chars each)
docker compose -f infra/docker-compose.yml up --build
# then http://localhost:8080/site/ and http://localhost:8787/panel
docker compose -f infra/docker-compose.yml down
```

Status: the Compose file is written but was **not** run for this release (no Docker daemon on the build machine). `pnpm demo:local` is the tested path.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `el gateway no respondió en 90 s` | Another process uses port 8787, or the machine is very busy. Free the port or set `GATEWAY_PORT`. |
| The live widget says it cannot connect | Open the page through `http://localhost:8080` (not `file://`): the gateway only accepts that origin. |
| `--ollama` answers slowly or fails | Check `ollama list` and set `OLLAMA_MODEL` to a pulled model. |
