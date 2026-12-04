import type { OutboundMessage, Part } from "@bot-gateway/core";
import { describe, expect, it } from "vitest";
import {
  makeWhatsAppRequest,
  signWhatsAppBody,
  WA_SIGNATURE_HEADER,
  WhatsAppChannel,
  type WhatsAppChannelOptions,
  whatsappFromEnv,
} from "../src/index.ts";
import {
  ACCESS_TOKEN,
  APP_SECRET,
  fixture,
  NOW,
  PHONE_ID,
  recordingFetch,
  VERIFY_TOKEN,
} from "./helpers.ts";

const USER = "51900000001";
const HOUR_MS = 60 * 60 * 1000;
const URL_SEND = `https://graph.facebook.com/v23.0/${PHONE_ID}/messages`;

function channel(extra: Partial<WhatsAppChannelOptions> = {}) {
  const rec = recordingFetch();
  const ch = new WhatsAppChannel({
    accessToken: ACCESS_TOKEN,
    appSecret: APP_SECRET,
    verifyToken: VERIFY_TOKEN,
    phoneNumberId: PHONE_ID,
    fetch: rec.fetch,
    clock: () => NOW * 1000 + HOUR_MS,
    ...extra,
  });
  return { ch, calls: rec.calls };
}

function out(parts: Part[], userTs: number | null = NOW): OutboundMessage {
  return {
    channel: "whatsapp",
    conversationId: `whatsapp:${USER}`,
    replyTo: "wamid.in",
    replyContext: {
      to: USER,
      phone_number_id: PHONE_ID,
      ...(userTs !== null ? { user_ts: String(userTs) } : {}),
    },
    parts,
    idempotencyKey: "reply:whatsapp:wamid.in",
  };
}

describe("constructor y entorno", () => {
  it("exige secretos largos y phone_number_id numérico", () => {
    const ok = {
      accessToken: "t",
      appSecret: APP_SECRET,
      verifyToken: VERIFY_TOKEN,
      phoneNumberId: PHONE_ID,
    };
    expect(() => new WhatsAppChannel({ ...ok, appSecret: "corto" })).toThrow(/WHATSAPP_APP_SECRET/);
    expect(() => new WhatsAppChannel({ ...ok, verifyToken: "corto" })).toThrow(
      /WHATSAPP_VERIFY_TOKEN/,
    );
    expect(() => new WhatsAppChannel({ ...ok, accessToken: "" })).toThrow(/WHATSAPP_ACCESS_TOKEN/);
    expect(() => new WhatsAppChannel({ ...ok, phoneNumberId: "abc" })).toThrow(
      /WHATSAPP_PHONE_NUMBER_ID/,
    );
  });

  it("whatsappFromEnv: nada configurado = canal apagado", () => {
    expect(whatsappFromEnv({})).toBeUndefined();
  });

  it("whatsappFromEnv: config a medias lanza sin mostrar valores", () => {
    expect(() => whatsappFromEnv({ WHATSAPP_ACCESS_TOKEN: ACCESS_TOKEN })).toThrow(
      /faltan WHATSAPP_APP_SECRET, WHATSAPP_VERIFY_TOKEN, WHATSAPP_PHONE_NUMBER_ID/,
    );
    try {
      whatsappFromEnv({ WHATSAPP_ACCESS_TOKEN: ACCESS_TOKEN });
    } catch (err) {
      expect(String(err)).not.toContain(ACCESS_TOKEN);
    }
  });

  it("whatsappFromEnv: completo crea el adaptador", () => {
    const ch = whatsappFromEnv({
      WHATSAPP_ACCESS_TOKEN: ACCESS_TOKEN,
      WHATSAPP_APP_SECRET: APP_SECRET,
      WHATSAPP_VERIFY_TOKEN: VERIFY_TOKEN,
      WHATSAPP_PHONE_NUMBER_ID: PHONE_ID,
    });
    expect(ch?.name).toBe("whatsapp");
    expect(ch?.capabilities).toEqual({
      maxButtons: 3,
      image: true,
      audio: true,
      location: true,
      maxTextLength: 4096,
    });
  });
});

describe("subscribe (GET de verificación)", () => {
  const { ch } = channel();
  const query = JSON.parse(fixture("verify-get.json")) as Record<string, string>;

  it("devuelve el challenge en texto plano", () => {
    expect(ch.subscribe(query)).toEqual({ status: 200, body: "1158201444" });
  });

  it("token malo = 403", () => {
    expect(ch.subscribe({ ...query, "hub.verify_token": "otro" }).status).toBe(403);
    expect(ch.subscribe({ ...query, "hub.verify_token": undefined }).status).toBe(403);
  });

  it("modo malo = 403", () => {
    expect(ch.subscribe({ ...query, "hub.mode": "unsubscribe" }).status).toBe(403);
  });

  it("challenge ausente o raro = 403", () => {
    expect(ch.subscribe({ ...query, "hub.challenge": undefined }).status).toBe(403);
    expect(ch.subscribe({ ...query, "hub.challenge": "<script>" }).status).toBe(403);
  });
});

describe("verify (X-Hub-Signature-256)", () => {
  const { ch } = channel();
  const rawBody = fixture("text.json");
  const sig = signWhatsAppBody(APP_SECRET, rawBody);

  it("firma correcta = ok", () => {
    expect(ch.verify({ rawBody, headers: { [WA_SIGNATURE_HEADER]: sig } }, NOW)).toEqual({
      ok: true,
    });
  });

  it("cuerpo alterado = no ok", () => {
    const r = ch.verify({ rawBody: `${rawBody} `, headers: { [WA_SIGNATURE_HEADER]: sig } }, NOW);
    expect(r.ok).toBe(false);
  });

  it("firma alterada = no ok", () => {
    const bad = `${sig.slice(0, -1)}${sig.endsWith("0") ? "1" : "0"}`;
    expect(ch.verify({ rawBody, headers: { [WA_SIGNATURE_HEADER]: bad } }, NOW).ok).toBe(false);
  });

  it("cabecera ausente = no ok", () => {
    expect(ch.verify({ rawBody, headers: {} }, NOW).ok).toBe(false);
  });

  it("sin prefijo sha256= = no ok", () => {
    const hex = sig.slice("sha256=".length);
    expect(ch.verify({ rawBody, headers: { [WA_SIGNATURE_HEADER]: hex } }, NOW).ok).toBe(false);
  });

  it("otro secreto = no ok", () => {
    const other = signWhatsAppBody("b".repeat(32), rawBody);
    expect(ch.verify({ rawBody, headers: { [WA_SIGNATURE_HEADER]: other } }, NOW).ok).toBe(false);
  });
});

describe("send", () => {
  it("texto: URL, auth y cuerpo exactos", async () => {
    const { ch, calls } = channel();
    await ch.send(out([{ type: "text", text: "Hola" }]));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(URL_SEND);
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.headers).toEqual({
      authorization: `Bearer ${ACCESS_TOKEN}`,
      "content-type": "application/json",
    });
    expect(calls[0]!.body).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: USER,
      type: "text",
      text: { preview_url: false, body: "Hola" },
    });
  });

  it("botones: interactive button, títulos recortados a 20", async () => {
    const { ch, calls } = channel();
    await ch.send(
      out([
        {
          type: "buttons",
          text: "¿Confirmas la reserva?",
          options: [
            { id: "si", label: "Sí, confirmo la reserva de hoy" },
            { id: "no", label: "No" },
            { id: "otro", label: "Cambiar horario" },
          ],
        },
      ]),
    );
    expect(calls[0]!.body).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: USER,
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: "¿Confirmas la reserva?" },
        action: {
          buttons: [
            { type: "reply", reply: { id: "si", title: "Sí, confirmo la rese" } },
            { type: "reply", reply: { id: "no", title: "No" } },
            { type: "reply", reply: { id: "otro", title: "Cambiar horario" } },
          ],
        },
      },
    });
  });

  it("más de 3 botones: lista numerada en texto (sin perder opciones)", async () => {
    const { ch, calls } = channel();
    const options = ["a", "b", "c", "d"].map((x) => ({ id: x, label: x.toUpperCase() }));
    await ch.send(out([{ type: "buttons", text: "Elige", options }]));
    expect(calls[0]!.body.type).toBe("text");
    expect(calls[0]!.body.text).toEqual({
      preview_url: false,
      body: "Elige\n1. A\n2. B\n3. C\n4. D",
    });
  });

  it("imagen, audio y ubicación; una llamada por parte", async () => {
    const { ch, calls } = channel();
    await ch.send(
      out([
        { type: "image", url: "https://example.com/menu.png", mime: "image/png", caption: "Menú" },
        { type: "image", url: "wa-media:300000000000005", mime: "image/jpeg" },
        { type: "audio", url: "https://example.com/a.ogg", mime: "audio/ogg" },
        { type: "location", lat: -12.0464, lng: -77.0428, label: "Plaza Mayor" },
      ]),
    );
    expect(calls.map((c) => [c.body.type, c.body[c.body.type as string]])).toEqual([
      ["image", { link: "https://example.com/menu.png", caption: "Menú" }],
      ["image", { id: "300000000000005" }],
      ["audio", { link: "https://example.com/a.ogg" }],
      ["location", { latitude: -12.0464, longitude: -77.0428, name: "Plaza Mayor" }],
    ]);
  });

  it("justo en el límite de 24 h todavía es ventana abierta", async () => {
    const { ch, calls } = channel({ clock: () => NOW * 1000 + 24 * HOUR_MS });
    await ch.send(out([{ type: "text", text: "a tiempo" }]));
    expect(calls[0]!.body.type).toBe("text");
  });

  it("fuera de ventana con plantilla: envía la plantilla", async () => {
    const { ch, calls } = channel({
      clock: () => NOW * 1000 + 25 * HOUR_MS,
      outsideWindowTemplate: { name: "retomar_conversacion", language: "es" },
    });
    await ch.send(
      out([
        { type: "text", text: "Hola" },
        { type: "text", text: "otra" },
      ]),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: USER,
      type: "template",
      template: { name: "retomar_conversacion", language: { code: "es" } },
    });
  });

  it("fuera de ventana sin plantilla: lanza y no llama a la API", async () => {
    const { ch, calls } = channel({ clock: () => NOW * 1000 + 25 * HOUR_MS });
    await expect(ch.send(out([{ type: "text", text: "Hola" }]))).rejects.toThrow(
      /ventana de 24 h cerrada/,
    );
    expect(calls).toHaveLength(0);
  });

  it("sin user_ts se trata como ventana cerrada", async () => {
    const { ch } = channel();
    await expect(ch.send(out([{ type: "text", text: "Hola" }], null))).rejects.toThrow(
      /ventana de 24 h cerrada/,
    );
  });

  it("HTTP no 2xx lanza sin el token", async () => {
    const rec = recordingFetch(
      () =>
        new Response(
          JSON.stringify({
            error: { message: `Invalid OAuth access token ${ACCESS_TOKEN}`, code: 190 },
          }),
          { status: 401 },
        ),
    );
    const { ch } = channel({ fetch: rec.fetch });
    const err = await ch.send(out([{ type: "text", text: "x" }])).catch((e: unknown) => e);
    expect(String(err)).toMatch(/HTTP 401, código 190/);
    expect(String(err)).not.toContain(ACCESS_TOKEN);
  });

  it("200 con error en el JSON también lanza", async () => {
    const rec = recordingFetch(
      () =>
        new Response(JSON.stringify({ error: { message: "raro", code: 100 } }), { status: 200 }),
    );
    const { ch } = channel({ fetch: rec.fetch });
    await expect(ch.send(out([{ type: "text", text: "x" }]))).rejects.toThrow(/código 100/);
  });

  it("error de red lanza sin el token", async () => {
    const { ch } = channel({
      fetch: async () => {
        throw new Error(`conexión rechazada Bearer ${ACCESS_TOKEN}`);
      },
    });
    const err = await ch.send(out([{ type: "text", text: "x" }])).catch((e: unknown) => e);
    expect(String(err)).toMatch(/error de red/);
    expect(String(err)).not.toContain(ACCESS_TOKEN);
  });

  it("destinatario inválido lanza", async () => {
    const { ch } = channel();
    const msg = out([{ type: "text", text: "x" }]);
    await expect(
      ch.send({ ...msg, replyContext: { ...msg.replyContext, to: "../hack" } }),
    ).rejects.toThrow(/destinatario inválido/);
  });

  it("graphBase y apiVersion configurables", async () => {
    const { ch, calls } = channel({ graphBase: "http://localhost:9999/", apiVersion: "v99.0" });
    await ch.send(out([{ type: "text", text: "x" }]));
    expect(calls[0]!.url).toBe(`http://localhost:9999/v99.0/${PHONE_ID}/messages`);
  });
});

describe("makeWhatsAppRequest", () => {
  it("arma un webhook firmado que el adaptador acepta y parsea", () => {
    const { ch } = channel();
    const req = makeWhatsAppRequest(
      { eventId: "wamid.demo1", userId: USER, text: "hola", nowSec: NOW },
      APP_SECRET,
    );
    expect(ch.verify(req, NOW)).toEqual({ ok: true });
    const [msg] = ch.parse(req.rawBody);
    expect(msg).toMatchObject({
      id: "wamid.demo1",
      conversationId: `whatsapp:${USER}`,
      parts: [{ type: "text", text: "hola" }],
      replyContext: { to: USER, user_ts: String(NOW), phone_number_id: PHONE_ID },
    });
  });
});
