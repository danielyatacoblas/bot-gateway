# Infrastructure

Everything here is optional. The demo, the tests and CI need none of it and cost $0.

| File | What it is | Status |
|---|---|---|
| `Dockerfile` | One image for the HTTP server (webhooks, web channel, panel). Non-root, SQLite on `/data`, health check on `/health`. | Ready |
| `docker-compose.yml` | Local stack: gateway + static demo page, plus Ollama behind the `ollama` profile. | Ready |
| `terraform/` | Cloud Run template: one service, scale to zero, max one instance, secrets from Secret Manager. | Template only, **not applied** |

## Local stack

```bash
cp .env.example .env    # set SIM_WEBHOOK_SECRET, WEB_SESSION_SECRET and PANEL_PASSWORD (32+ chars each)
docker compose -f infra/docker-compose.yml up --build                    # mock LLM, $0
docker compose -f infra/docker-compose.yml --profile ollama up --build   # with local Ollama, $0
docker compose -f infra/docker-compose.yml exec ollama ollama pull llama3.2:3b
```

Gateway on `http://localhost:8787` (`/health`, `/webhooks/<channel>`, `/web/*`, `/panel`). Demo page on `http://localhost:8080/site/`. For Ollama set `LLM_PROVIDER=ollama` in `.env`.

## Deployment (template)

```mermaid
flowchart LR
  subgraph Platforms
    TG[Telegram] & WA[WhatsApp] & SL[Slack] & DC[Discord]
  end
  B[Browser with the widget] -->|HTTPS + SSE| CR
  Platforms -->|signed webhooks| CR
  subgraph GCP project
    CR[Cloud Run: bot-gateway<br/>min 0 · max 1 instance]
    SM[(Secret Manager)]
    AR[(Artifact Registry)]
    CR -.reads.-> SM
    AR -.image.-> CR
  end
  CR -->|replies| Platforms
  CR -->|optional| LLM{{LLM provider<br/>off by default}}
  CR -.->|OTLP traces, optional| OT[Observability backend]
```

```bash
cd infra/terraform
cp terraform.tfvars.example terraform.tfvars   # your project, region, image
terraform init && terraform plan               # review before applying anything
```

Design choices:

- **Max one instance.** v0.1 keeps queue, rate limits and SSE subscribers in one process with SQLite. More replicas need Postgres and pub/sub (roadmap v0.2). SQLite on Cloud Run is ephemeral: fine for a demo, not for production data.
- **Public ingress.** Platforms must reach the webhooks; every request is still verified by its channel signature. `TRUST_PROXY=true` so rate limits use the client IP added by Google's front end.
- **No paid LLM.** The template only accepts `fake`, `ollama` or `http`, and sets `ALLOW_PAID_LLM=false` plus a daily spend cap.

## Cost

| Setup | Cost |
|---|---|
| Local (mocks or Ollama) | $0 |
| Cloud Run template, idle | Scales to zero. Current Cloud Run prices and free tier: check https://cloud.google.com/run/pricing before applying (not verified for this release). |
| Channels | Telegram, Slack, Discord: $0 platform cost. WhatsApp bills per delivered message by country; the first 1,000 service messages per month per number are free, and messages beyond that are billed since 2026-10-01 (https://developers.facebook.com/docs/whatsapp/pricing, checked 2026-12-03). |
