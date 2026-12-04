# Fixtures de Telegram

Payloads **sintéticos** con la forma de la [Bot API](https://core.telegram.org/bots/api#update)
(`Update`, `Message`, `CallbackQuery`, respuesta de `getUpdates`). No están grabados de un
bot real: por la regla de cero gasto no hay bot creado en BotFather.

Ids, nombres, `file_id` y coordenadas son inventados. No hay teléfonos ni datos personales.

| Archivo | Qué cubre | Resultado esperado |
|---|---|---|
| `message-text.json` | Mensaje de texto en chat privado | 1 mensaje, parte `text` |
| `callback-query.json` | Botón inline pulsado | 1 mensaje, parte `button_reply` |
| `message-photo.json` | Foto con caption (3 resoluciones) | parte `image` con la más grande |
| `message-location.json` | Ubicación | parte `location` |
| `message-voice.json` | Nota de voz | parte `audio` |
| `edited-message.json` | Mensaje editado | ignorado (`[]`) |
| `message-from-bot.json` | Mensaje de un bot en un grupo | ignorado (`[]`) |
| `get-updates.json` | Respuesta de `getUpdates` (long polling) | 2 updates |

Pendiente (requiere cuenta): reemplazar por capturas reales de un bot de prueba.
