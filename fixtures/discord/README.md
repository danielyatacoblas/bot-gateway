# Fixtures de Discord (interacciones HTTP)

Payloads **sintéticos** con la forma documentada de las interacciones de Discord
(https://docs.discord.com/developers/interactions/receiving-and-responding).
No vienen de una app real: los ids son snowflakes falsos, los tokens son de
mentira y los usuarios son inventados.

| Archivo | Tipo | Resultado esperado |
|---|---|---|
| `ping.json` | 1 PING | `control` responde `{ "type": 1 }` (PONG) |
| `command-slash.json` | 2 APPLICATION_COMMAND en servidor (`/preguntar texto:...`) | Un mensaje con parte `text`; acuse `{ "type": 5 }` |
| `component-button.json` | 3 MESSAGE_COMPONENT (botón) | Un mensaje con parte `button_reply`; acuse `{ "type": 6 }` |
| `command-dm.json` | 2 APPLICATION_COMMAND en mensaje directo | Conversación `discord:dm:<user.id>` |
| `autocomplete-ignored.json` | 4 AUTOCOMPLETE | `parse` devuelve `[]`; `control` responde lista vacía (`type: 8`) |

## Firma

Los archivos no llevan firma. Las pruebas generan un par de claves Ed25519 de
prueba (`generateTestKeyPair`) y firman `timestamp + cuerpo` igual que Discord
(`x-signature-ed25519`, `x-signature-timestamp`). Ninguna clave real entra al repo.

## Pendiente: prueba real

Requiere una app de Discord (portal de desarrolladores): clave pública,
id de aplicación, comando `/preguntar` registrado y la URL de interacciones
apuntando al gateway. Sin cuenta, todo se prueba con estos fixtures.

## Fuera de alcance de este adaptador

- **Gateway WebSocket**: este adaptador solo usa interacciones por HTTP. No lee
  mensajes sueltos del canal; solo comandos y botones.
- **Intents privilegiados** (contenido de mensajes, miembros, presencia) y el
  límite de 100+ servidores, que exige verificación de la app.
  Con interacciones HTTP no hacen falta; se documentan como límite si algún día
  se pasa al gateway WebSocket.
