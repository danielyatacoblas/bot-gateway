import type { Part } from "@bot-gateway/core";

/** Límites de mensajes interactivos de Cloud API. */
export const WA_MAX_BUTTONS = 3;
export const WA_BUTTON_TITLE_MAX = 20;
export const WA_BUTTON_ID_MAX = 256;
export const WA_INTERACTIVE_BODY_MAX = 1_024;
/** Ventana de servicio: mensajes libres solo hasta 24 h después del último mensaje del usuario. */
export const WA_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface WhatsAppTemplate {
  name: string;
  /** Código de idioma de la plantilla aprobada, p. ej. "es" o "es_PE". */
  language: string;
}

/** Cuerpo JSON de `POST /{phone_number_id}/messages` (sin `messaging_product` ni `to`). */
export type WhatsAppPayloadBody = Record<string, unknown>;

/** Prefijo de los medios que vinieron de WhatsApp: se reenvían por id, no por URL. */
const MEDIA_PREFIX = "wa-media:";

/** Traduce una parte ya degradada al cuerpo de Cloud API. */
export function partToBody(p: Part): WhatsAppPayloadBody {
  switch (p.type) {
    case "text":
      return { type: "text", text: { preview_url: false, body: p.text } };
    case "buttons":
      if (p.options.length === 0 || p.options.length > WA_MAX_BUTTONS) {
        // Defensa: el gateway ya degrada, pero no se pierde información si llega mal.
        return partToBody({
          type: "text",
          text: `${p.text}\n${p.options.map((o, i) => `${i + 1}. ${o.label}`).join("\n")}`,
        });
      }
      return {
        type: "interactive",
        interactive: {
          type: "button",
          body: { text: p.text.slice(0, WA_INTERACTIVE_BODY_MAX) },
          action: {
            buttons: p.options.map((o) => ({
              type: "reply",
              reply: {
                id: o.id.slice(0, WA_BUTTON_ID_MAX),
                title: o.label.slice(0, WA_BUTTON_TITLE_MAX),
              },
            })),
          },
        },
      };
    case "image":
      return {
        type: "image",
        image: {
          ...mediaRef(p.url),
          ...(p.caption !== undefined ? { caption: p.caption } : {}),
        },
      };
    case "audio":
      return { type: "audio", audio: mediaRef(p.url) };
    case "location":
      return {
        type: "location",
        location: {
          latitude: p.lat,
          longitude: p.lng,
          ...(p.label !== undefined ? { name: p.label } : {}),
        },
      };
    case "button_reply":
      // El bot no "pulsa" botones: se envía la etiqueta como texto.
      return partToBody({ type: "text", text: p.label });
  }
}

export function templateBody(t: WhatsAppTemplate): WhatsAppPayloadBody {
  return { type: "template", template: { name: t.name, language: { code: t.language } } };
}

function mediaRef(url: string): { id: string } | { link: string } {
  return url.startsWith(MEDIA_PREFIX) ? { id: url.slice(MEDIA_PREFIX.length) } : { link: url };
}
