import type { InboundMessage, Part } from "@bot-gateway/core";
import { describe, expect, it } from "vitest";
import { WA_MAX_MESSAGES, WhatsAppChannel } from "../src/index.ts";
import { ACCESS_TOKEN, APP_SECRET, fixture, PHONE_ID, VERIFY_TOKEN } from "./helpers.ts";

const ch = new WhatsAppChannel({
  accessToken: ACCESS_TOKEN,
  appSecret: APP_SECRET,
  verifyToken: VERIFY_TOKEN,
  phoneNumberId: PHONE_ID,
});

const wamid = (n: string) => `wamid.HBgLNTE5MDAwMDAwMDEVAgASGBQzQUZBS0VGSVhUVVJFMDAwMDAw${n}AA==`;

function expected(n: string, from: string, ts: number, parts: Part[]): InboundMessage {
  return {
    id: wamid(n),
    channel: "whatsapp",
    contactId: `whatsapp:${from}`,
    conversationId: `whatsapp:${from}`,
    receivedAt: new Date(ts * 1000).toISOString(),
    parts,
    replyContext: { to: from, user_ts: String(ts), phone_number_id: PHONE_ID },
  };
}

describe("WhatsAppChannel.parse con fixtures", () => {
  it.each<[string, InboundMessage[]]>([
    [
      "text.json",
      [
        expected("01", "51900000001", 1800000000, [
          { type: "text", text: "Hola, ¿tienen mesa para hoy?" },
        ]),
      ],
    ],
    [
      "button-reply.json",
      [
        expected("02", "51900000001", 1800000060, [
          { type: "button_reply", id: "reservar", label: "Reservar" },
        ]),
      ],
    ],
    [
      "list-reply.json",
      [
        expected("03", "51900000001", 1800000120, [
          { type: "button_reply", id: "horario-20", label: "20:00" },
        ]),
      ],
    ],
    [
      "template-button.json",
      [
        expected("04", "51900000001", 1800000180, [
          { type: "button_reply", id: "confirmar-cita", label: "Confirmar" },
        ]),
      ],
    ],
    [
      "image.json",
      [
        expected("05", "51900000002", 1800000240, [
          {
            type: "image",
            url: "wa-media:300000000000005",
            mime: "image/jpeg",
            caption: "Así llegó el pedido",
          },
        ]),
      ],
    ],
    [
      "audio.json",
      [
        expected("06", "51900000002", 1800000300, [
          { type: "audio", url: "wa-media:300000000000006", mime: "audio/ogg; codecs=opus" },
        ]),
      ],
    ],
    [
      "location.json",
      [
        expected("07", "51900000003", 1800000360, [
          { type: "location", lat: -12.0464, lng: -77.0428, label: "Plaza Mayor" },
        ]),
      ],
    ],
    ["statuses.json", []],
    [
      "batch.json",
      [
        expected("08", "51900000001", 1800000500, [{ type: "text", text: "Primero" }]),
        expected("09", "51900000002", 1800000502, [{ type: "text", text: "Segundo" }]),
      ],
    ],
  ])("%s", (name, want) => {
    expect(ch.parse(fixture(name))).toEqual(want);
  });
});

describe("WhatsAppChannel.parse ignora y rechaza", () => {
  const base = JSON.parse(fixture("text.json"));
  const withMessage = (m: Record<string, unknown>) => {
    const p = structuredClone(base);
    p.entry[0].changes[0].value.messages = [{ ...p.entry[0].changes[0].value.messages[0], ...m }];
    return JSON.stringify(p);
  };

  it("ignora tipos no soportados (sticker, reaction, unsupported)", () => {
    for (const type of ["sticker", "reaction", "unsupported", "video"]) {
      expect(ch.parse(withMessage({ type, text: undefined }))).toEqual([]);
    }
  });

  it("ignora campos distintos de messages", () => {
    const p = structuredClone(base);
    p.entry[0].changes[0].field = "account_update";
    expect(ch.parse(JSON.stringify(p))).toEqual([]);
  });

  it(`acepta ${WA_MAX_MESSAGES} mensajes y rechaza uno más`, () => {
    const p = structuredClone(base);
    const m0 = p.entry[0].changes[0].value.messages[0];
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...m0, id: `wamid.lote${i}` }));
    p.entry[0].changes[0].value.messages = many(WA_MAX_MESSAGES);
    expect(ch.parse(JSON.stringify(p))).toHaveLength(WA_MAX_MESSAGES);
    p.entry[0].changes[0].value.messages = many(WA_MAX_MESSAGES + 1);
    expect(() => ch.parse(JSON.stringify(p))).toThrow(/payload whatsapp inválido/);
  });

  it.each<[string, string]>([
    ["object distinto", JSON.stringify({ ...base, object: "page" })],
    ["sin entry", JSON.stringify({ object: "whatsapp_business_account" })],
    ["entry vacío", JSON.stringify({ object: "whatsapp_business_account", entry: [] })],
    ["no es objeto", "[]"],
    ["id con espacios", withMessage({ id: "wamid con espacio" })],
    ["from no numérico", withMessage({ from: "+51 900" })],
    ["timestamp numérico (debe ser string)", withMessage({ timestamp: 1800000000 })],
    ["texto sin body", withMessage({ text: {} })],
    ["texto demasiado largo", withMessage({ text: { body: "x".repeat(4097) } })],
    ["imagen sin id", withMessage({ type: "image", image: { mime_type: "image/png" } })],
    [
      "ubicación fuera de rango",
      withMessage({ type: "location", location: { latitude: 99, longitude: 0 } }),
    ],
    [
      "button_reply sin title",
      withMessage({
        type: "interactive",
        interactive: { type: "button_reply", button_reply: { id: "x" } },
      }),
    ],
  ])("rechaza payload inválido: %s", (_name, body) => {
    expect(() => ch.parse(body)).toThrow(/payload whatsapp inválido/);
  });

  it("JSON roto lanza", () => {
    expect(() => ch.parse("{no json")).toThrow();
  });
});
