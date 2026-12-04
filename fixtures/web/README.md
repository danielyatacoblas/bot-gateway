# fixtures/web

Conversaciones grabadas para el modo `replay` del widget `<bot-gateway-chat>`.

Formato mínimo (igual al de `conversations/<canal>-<id>.json` de la demo):

```json
{ "source": "synthetic", "turns": [{ "role": "user", "text": "Hola" }, { "role": "assistant", "text": "¡Hola!" }] }
```

- `source` es obligatorio y honesto: `synthetic` (hecho a mano), `ollama:<modelo>` (salida real local) o `live:<proveedor>:<modelo>`. El widget lo muestra tal cual.
- `role`: `user` o `assistant`. `text`: texto plano (se pinta con `textContent`, nunca como HTML).
- Campos extra (`channel`, `id`, `note`) se ignoran.

`conversation.example.json` es sintético: no proviene de ningún modelo.
