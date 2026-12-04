# Fixtures de WhatsApp Cloud API

Payloads **sintéticos** con la forma documentada del webhook de Cloud API
(`object: "whatsapp_business_account"`, `entry[].changes[].value`). **No** se grabaron
desde un número real: por la regla de cero gasto no hay cuenta de Meta ni número de prueba.

Todos los datos son falsos:

- Números de usuario: `51900000001`, `51900000002`, `51900000003`.
- Número del negocio: `51900000000`; `phone_number_id`: `100000000000001`; WABA: `200000000000002`.
- `wamid.*`, ids de medios y `sha256` inventados.

| Archivo | Caso | Resultado esperado |
|---|---|---|
| `text.json` | Mensaje de texto | 1 mensaje, parte `text` |
| `button-reply.json` | Respuesta a botón interactivo | parte `button_reply` |
| `list-reply.json` | Respuesta a lista interactiva | parte `button_reply` |
| `template-button.json` | Botón de respuesta rápida de plantilla (`type: "button"`) | parte `button_reply` |
| `image.json` | Imagen con caption | parte `image`, `url: "wa-media:<id>"` |
| `audio.json` | Nota de voz | parte `audio`, `url: "wa-media:<id>"` |
| `location.json` | Ubicación | parte `location` |
| `statuses.json` | Estado de entrega | `[]` (se ignora) |
| `batch.json` | Lote: 2 mensajes y un estado | 2 mensajes |
| `verify-get.json` | Query del GET de verificación (`hub.*`) | 200 con el `hub.challenge` |

Pendiente: requiere cuenta y número de prueba. Antes de publicar v0.2, contrastar estos
fixtures con un webhook real del número de prueba de Meta (cuando exista la cuenta) y verificar
la versión vigente de Graph API.
