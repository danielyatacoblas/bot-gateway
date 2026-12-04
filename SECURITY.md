# Security policy

## Supported versions

| Version | Supported |
|---|---|
| 0.1.x | Yes |
| < 0.1 | No |

## Reporting a vulnerability

Please do not open a public issue. Use **GitHub → Security → Report a vulnerability** (private advisory) on this repository.

Include the version or commit, the affected channel, steps to reproduce and the impact you see. Targets: acknowledgement within 5 business days, diagnosis and plan within 15, fix released according to severity.

## Scope

In scope:

- Webhook signature verification (sim, Telegram, WhatsApp, Slack, Discord) and web channel sessions.
- Idempotency, queue and retries; rate limits and spend caps.
- Panel (authentication, CSRF, clickjacking) and widget (XSS).
- Leaks of secrets or personal data in logs, traces, exports or errors.

Out of scope:

- Vulnerabilities in the messaging platforms or LLM providers themselves.
- Third-party deployments configured differently from `.env.example`.
- Attacks that require access to the server or its secrets.

## Security design

- No webhook is processed without a verified signature; secrets must be 32+ characters or the server refuses to start.
- Signatures over the raw body, constant-time comparison, replay window where the platform allows it.
- Raw payloads are never stored; logs and OpenTelemetry traces carry metadata only.
- The default agent has no tools; user text never goes into the system prompt.
- Rate limits per contact and per channel, spend caps and human handoff.
- Paid LLM providers are off by default (`ALLOW_PAID_LLM=false`).
- An internal security review before v0.1.0 found no high-severity issues; its six medium and low findings are fixed and covered by tests (see CHANGELOG).
