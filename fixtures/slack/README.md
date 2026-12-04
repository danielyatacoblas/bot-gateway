# Fixtures de Slack

Payloads **sintéticos**, armados con la forma documentada de Slack (Events API,
interacciones de Block Kit y Socket Mode). No vienen de un workspace real. Ids
sanitizados: `T000` (workspace), `U000` (usuario), `U0BOT`/`B000` (bot), `C000`
(canal), `D000` (mensaje directo), `A000` (app).

| Archivo | Qué es | Resultado esperado |
|---|---|---|
| `url-verification.json` | Alta de la Request URL | `control` devuelve el `challenge` |
| `message-canal.json` | Mensaje en canal | 1 mensaje, hilo = su `ts` |
| `message-hilo.json` | Respuesta dentro de un hilo | 1 mensaje, hilo = `thread_ts` |
| `app-mention.json` | Mención al bot | 1 mensaje sin la mención inicial |
| `message-bot.json` | Mensaje con `bot_id` (la propia respuesta) | ignorado (`[]`) |
| `message-changed.json` | Edición (`subtype: message_changed`) | ignorado (`[]`) |
| `block-actions.json` | Clic en botón | 1 `button_reply`. Por HTTP llega form-encoded `payload=<json>`; la firma v0 se calcula sobre ese cuerpo crudo |
| `socket-events-api.json` | Sobre de Socket Mode con un evento | ack `{"envelope_id":...}` + 1 mensaje |
| `socket-hello.json` | Saludo de Socket Mode | sin ack |

Prueba real contra Slack: **pendiente: requiere workspace y app** (signing
secret, token `xoxb-` y, para Socket Mode, token de app `xapp-`).
