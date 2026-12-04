import type { Part } from "./message.ts";

/** Lo que un canal sabe mostrar. Cada adaptador declara las suyas. */
export interface Capabilities {
  /** Máximo de botones por mensaje. 0 = sin botones. */
  maxButtons: number;
  image: boolean;
  audio: boolean;
  location: boolean;
  /** Largo máximo de un texto; los textos más largos se parten. */
  maxTextLength: number;
}

/**
 * Adapta las partes a lo que el canal soporta, sin perder información:
 * botones a lista numerada, imagen/audio/ubicación a texto, texto largo partido.
 */
export function degrade(parts: Part[], caps: Capabilities): Part[] {
  const out: Part[] = [];
  for (const p of parts) {
    switch (p.type) {
      case "buttons":
        if (caps.maxButtons >= p.options.length) out.push(p);
        else
          out.push({
            type: "text",
            text: `${p.text}\n${p.options.map((o, i) => `${i + 1}. ${o.label}`).join("\n")}`,
          });
        break;
      case "image":
        out.push(caps.image ? p : { type: "text", text: `${p.caption ?? "Imagen"}: ${p.url}` });
        break;
      case "audio":
        out.push(caps.audio ? p : { type: "text", text: p.transcript ?? `Audio: ${p.url}` });
        break;
      case "location":
        out.push(
          caps.location
            ? p
            : {
                type: "text",
                text: `${p.label ? `${p.label} ` : ""}(${p.lat}, ${p.lng})`,
              },
        );
        break;
      default:
        out.push(p);
    }
  }
  return out.flatMap((p): Part[] =>
    p.type === "text"
      ? splitText(p.text, caps.maxTextLength).map((text) => ({ type: "text", text }))
      : [p],
  );
}

/** Parte un texto en trozos de `max` caracteres, prefiriendo cortar en salto de línea o espacio. */
export function splitText(text: string, max: number): string[] {
  if (max <= 0) throw new Error("maxTextLength debe ser mayor que 0");
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut <= 0) cut = rest.lastIndexOf(" ", max);
    if (cut <= 0) cut = max;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  chunks.push(rest);
  return chunks;
}
