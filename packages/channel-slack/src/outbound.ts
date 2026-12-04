import { type Part, partsToText } from "@bot-gateway/core";

/** Límite del texto de un bloque `section` de Block Kit. */
export const SLACK_SECTION_MAX = 3_000;
/** Máximo de bloques por mensaje. */
export const SLACK_MAX_BLOCKS = 50;
/** Largo máximo del texto de un botón (`plain_text`). */
const SLACK_BUTTON_LABEL_MAX = 75;
const SLACK_ALT_TEXT_MAX = 2_000;

export type SlackBlock = Record<string, unknown>;

/** Cuerpo de `chat.postMessage`. */
export interface SlackPost {
  channel: string;
  thread_ts?: string;
  text: string;
  blocks?: SlackBlock[];
}

export interface SlackTarget {
  channel: string;
  thread_ts?: string;
}

/**
 * Escapa los tres caracteres de control de mrkdwn. Sin esto, un texto del agente
 * con `<!channel>` o `<https://...|...>` se interpretaría como mención o enlace.
 */
export function escapeMrkdwn(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Escapa y recorta a `max` sin dejar una entidad `&...;` partida al final. */
function fit(s: string, max: number): string {
  const esc = escapeMrkdwn(s);
  if (esc.length <= max) return esc;
  return esc.slice(0, max).replace(/&[a-z]{0,3}$/, "");
}

/**
 * Arma las llamadas a `chat.postMessage` para unas partes ya degradadas.
 * - Solo texto: un mensaje por trozo (el gateway ya partió el texto largo).
 * - Con botones o imagen: un mensaje con bloques (`section`, `actions`, `image`)
 *   y `text` como respaldo para notificaciones; más de 50 bloques se reparten.
 */
export function buildPosts(target: SlackTarget, parts: Part[]): SlackPost[] {
  const base = {
    channel: target.channel,
    ...(target.thread_ts ? { thread_ts: target.thread_ts } : {}),
  };
  const rich = parts.some((p) => p.type === "buttons" || p.type === "image");
  if (!rich) {
    return parts
      .map((p) => partsToText([p]))
      .filter((t) => t.length > 0)
      .map((t) => ({ ...base, text: fit(t, SLACK_SECTION_MAX) }));
  }

  const blocks: SlackBlock[] = [];
  for (const p of parts) {
    switch (p.type) {
      case "buttons":
        if (p.text.trim()) blocks.push(section(p.text));
        blocks.push({
          type: "actions",
          elements: p.options.map((o, i) => ({
            type: "button",
            // action_id único dentro del bloque; el id de la opción viaja en `value`.
            action_id: `opcion_${i}`,
            value: o.id,
            text: { type: "plain_text", text: o.label.slice(0, SLACK_BUTTON_LABEL_MAX) || o.id },
          })),
        });
        break;
      case "image":
        blocks.push({
          type: "image",
          image_url: p.url,
          alt_text: (p.caption ?? "imagen").slice(0, SLACK_ALT_TEXT_MAX),
          ...(p.caption
            ? { title: { type: "plain_text", text: p.caption.slice(0, SLACK_ALT_TEXT_MAX) } }
            : {}),
        });
        break;
      default: {
        // Texto y lo que el canal no soporta (ya degradado a texto por el gateway).
        const t = partsToText([p]);
        if (t) blocks.push(section(t));
      }
    }
  }

  const posts: SlackPost[] = [];
  for (let i = 0; i < blocks.length; i += SLACK_MAX_BLOCKS) {
    posts.push({
      ...base,
      text: fit(partsToText(parts), SLACK_SECTION_MAX),
      blocks: blocks.slice(i, i + SLACK_MAX_BLOCKS),
    });
  }
  return posts;
}

function section(text: string): SlackBlock {
  return { type: "section", text: { type: "mrkdwn", text: fit(text, SLACK_SECTION_MAX) } };
}
