import type { InboundMessage, OutboundMessage } from "@bot-gateway/core";
import { describe, expect, it } from "vitest";
import {
  makeTelegramRequest,
  TELEGRAM_SECRET_HEADER,
  TelegramChannel,
  telegramFromEnv,
} from "../src/index.ts";
import { API, fixture, recordingFetch, SECRET, TOKEN } from "./helpers.ts";

const NOW_MS = 1_764_000_500_000;
const ch = new TelegramChannel({
  botToken: TOKEN,
  secretToken: SECRET,
  apiBase: API,
  clock: () => NOW_MS,
});

const base = {
  channel: "telegram",
  contactId: "telegram:100000001",
  conversationId: "telegram:100000001",
} as const;

describe("parse: fixtures de la Bot API", () => {
  it("mensaje de texto", () => {
    expect(ch.parse(fixture("message-text.json"))).toEqual<InboundMessage[]>([
      {
        ...base,
        id: "800000001",
        receivedAt: new Date(1_764_000_000_000).toISOString(),
        parts: [{ type: "text", text: "Hola, ¿qué horarios tienen?" }],
        replyContext: { chat_id: "100000001" },
      },
    ]);
  });

  it("callback_query con la etiqueta del botón", () => {
    expect(ch.parse(fixture("callback-query.json"))).toEqual<InboundMessage[]>([
      {
        ...base,
        id: "800000002",
        receivedAt: new Date(NOW_MS).toISOString(),
        parts: [{ type: "button_reply", id: "precios", label: "Ver precios" }],
        replyContext: { chat_id: "100000001", callback_query_id: "4382000000000000001" },
      },
    ]);
  });

  it("callback_query sin teclado usa data como etiqueta", () => {
    const u = JSON.parse(fixture("callback-query.json"));
    delete u.callback_query.message.reply_markup;
    expect(ch.parseUpdate(u)[0]?.parts).toEqual([
      { type: "button_reply", id: "precios", label: "precios" },
    ]);
  });

  it("foto con caption: la resolución más grande", () => {
    const [msg] = ch.parse(fixture("message-photo.json"));
    expect(msg?.parts).toEqual([
      {
        type: "image",
        url: "tg-file:AgACAgEAAxkBAAMrFakePhotoLarge",
        mime: "image/jpeg",
        caption: "Así quedó el pedido",
      },
    ]);
    expect(msg?.id).toBe("800000003");
  });

  it("ubicación", () => {
    expect(ch.parse(fixture("message-location.json"))[0]?.parts).toEqual([
      { type: "location", lat: -12.0464, lng: -77.0428 },
    ]);
  });

  it("nota de voz a audio", () => {
    expect(ch.parse(fixture("message-voice.json"))[0]?.parts).toEqual([
      { type: "audio", url: "tg-file:AwACAgEAAxkBAAMtFakeVoice", mime: "audio/ogg" },
    ]);
  });

  it("ignora edited_message, mensajes de bots y tipos no soportados", () => {
    expect(ch.parse(fixture("edited-message.json"))).toEqual([]);
    expect(ch.parse(fixture("message-from-bot.json"))).toEqual([]);
    const sticker = JSON.parse(fixture("message-text.json"));
    delete sticker.message.text;
    sticker.message.sticker = { file_id: "CAACAgEAAxkBFakeSticker", width: 512, height: 512 };
    expect(ch.parseUpdate(sticker)).toEqual([]);
    expect(ch.parseUpdate({ update_id: 1, my_chat_member: {} })).toEqual([]);
  });

  it("payload inválido lanza", () => {
    const text = () => JSON.parse(fixture("message-text.json"));
    expect(() => ch.parse("no es json")).toThrow();
    expect(() => ch.parseUpdate([])).toThrow(/inválido/);
    expect(() => ch.parseUpdate({ update_id: "1" })).toThrow(/update_id/);
    expect(() => ch.parseUpdate({ update_id: -1 })).toThrow(/update_id/);
    const noChat = text();
    delete noChat.message.chat;
    expect(() => ch.parseUpdate(noChat)).toThrow(/chat/);
    const longText = text();
    longText.message.text = "a".repeat(4_097);
    expect(() => ch.parseUpdate(longText)).toThrow(/message.text/);
    const badFrom = text();
    badFrom.message.from.id = "100";
    expect(() => ch.parseUpdate(badFrom)).toThrow(/message.from/);
    const badLoc = JSON.parse(fixture("message-location.json"));
    badLoc.message.location.latitude = 91;
    expect(() => ch.parseUpdate(badLoc)).toThrow(/location/);
    const badData = JSON.parse(fixture("callback-query.json"));
    badData.callback_query.data = "x".repeat(65);
    expect(() => ch.parseUpdate(badData)).toThrow(/callback_query.data/);
  });
});

describe("verify: secret token", () => {
  const req = (headers: Record<string, string | undefined>) => ({ rawBody: "{}", headers });

  it("acepta el secreto correcto", () => {
    expect(ch.verify(req({ [TELEGRAM_SECRET_HEADER]: SECRET }))).toEqual({ ok: true });
  });

  it("rechaza ausente, distinto o de distinto largo", () => {
    expect(ch.verify(req({})).ok).toBe(false);
    expect(ch.verify(req({ [TELEGRAM_SECRET_HEADER]: "" })).ok).toBe(false);
    expect(ch.verify(req({ [TELEGRAM_SECRET_HEADER]: "t".repeat(40) })).ok).toBe(false);
    expect(ch.verify(req({ [TELEGRAM_SECRET_HEADER]: `${SECRET}x` })).ok).toBe(false);
  });

  it("no arranca con secreto corto, con caracteres no admitidos o token mal formado", () => {
    const opts = { botToken: TOKEN, secretToken: SECRET };
    expect(() => new TelegramChannel({ ...opts, secretToken: "corto" })).toThrow(
      /TELEGRAM_WEBHOOK_SECRET/,
    );
    expect(() => new TelegramChannel({ ...opts, secretToken: `${"a".repeat(32)}!` })).toThrow(
      /A-Z/,
    );
    expect(() => new TelegramChannel({ ...opts, secretToken: "a".repeat(257) })).toThrow();
    expect(() => new TelegramChannel({ ...opts, botToken: "no-es-token" })).toThrow(
      /TELEGRAM_BOT_TOKEN/,
    );
  });
});

describe("send", () => {
  const out = (parts: OutboundMessage["parts"], replyContext?: Record<string, string>) =>
    ({
      channel: "telegram",
      conversationId: "telegram:100000001",
      parts,
      idempotencyKey: "k",
      ...(replyContext ? { replyContext } : {}),
    }) satisfies OutboundMessage;

  it("texto y botones: URL, método y cuerpo con inline_keyboard", async () => {
    const { fetch, calls } = recordingFetch();
    const tg = new TelegramChannel({ botToken: TOKEN, secretToken: SECRET, apiBase: API, fetch });
    await tg.send(
      out([
        { type: "text", text: "Hola" },
        {
          type: "buttons",
          text: "¿Qué te interesa?",
          options: [
            { id: "reservar", label: "Reservar" },
            { id: "precios", label: "Ver precios" },
          ],
        },
      ]),
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      url: `${API}/bot${TOKEN}/sendMessage`,
      method: "POST",
      body: { chat_id: 100000001, text: "Hola" },
    });
    expect(calls[1]?.body).toEqual({
      chat_id: 100000001,
      text: "¿Qué te interesa?",
      reply_markup: {
        inline_keyboard: [
          [{ text: "Reservar", callback_data: "reservar" }],
          [{ text: "Ver precios", callback_data: "precios" }],
        ],
      },
    });
  });

  it("imagen a sendPhoto y ubicación a sendLocation; chat_id del replyContext", async () => {
    const { fetch, calls } = recordingFetch();
    const tg = new TelegramChannel({ botToken: TOKEN, secretToken: SECRET, apiBase: API, fetch });
    await tg.send(
      out(
        [
          { type: "image", url: "tg-file:AgACFake", mime: "image/jpeg", caption: "Foto" },
          { type: "location", lat: -12.05, lng: -77.04 },
        ],
        { chat_id: "-1000000000001" },
      ),
    );
    expect(calls.map((c) => [c.api, c.body])).toEqual([
      ["sendPhoto", { chat_id: -1000000000001, photo: "AgACFake", caption: "Foto" }],
      ["sendLocation", { chat_id: -1000000000001, latitude: -12.05, longitude: -77.04 }],
    ]);
  });

  it("con callback_query_id responde también answerCallbackQuery", async () => {
    const { fetch, calls } = recordingFetch();
    const tg = new TelegramChannel({ botToken: TOKEN, secretToken: SECRET, apiBase: API, fetch });
    await tg.send(
      out([{ type: "text", text: "Listo" }], { chat_id: "100000001", callback_query_id: "cbq1" }),
    );
    expect(calls.map((c) => c.api)).toEqual(["answerCallbackQuery", "sendMessage"]);
    expect(calls[0]?.body).toEqual({ callback_query_id: "cbq1" });
  });

  it("ok:false o HTTP no 2xx lanza, y el error no contiene el token", async () => {
    const { fetch } = recordingFetch(() => ({
      status: 400,
      json: { ok: false, error_code: 400, description: "Bad Request: chat not found" },
    }));
    const tg = new TelegramChannel({ botToken: TOKEN, secretToken: SECRET, apiBase: API, fetch });
    const err = await tg.send(out([{ type: "text", text: "x" }])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toMatch(/sendMessage.*HTTP 400.*chat not found/);
    expect(String(err)).not.toContain(TOKEN);
    expect(String(err)).not.toContain(API);

    const { fetch: okFalse } = recordingFetch(() => ({
      json: { ok: false, description: `eco ${TOKEN}` },
    }));
    const tg2 = new TelegramChannel({
      botToken: TOKEN,
      secretToken: SECRET,
      apiBase: API,
      fetch: okFalse,
    });
    const err2 = await tg2.send(out([{ type: "text", text: "x" }])).catch((e: unknown) => e);
    expect(String(err2)).not.toContain(TOKEN);
  });

  it("error de red con la URL en el mensaje: se borra el token", async () => {
    const { fetch } = recordingFetch(
      () => new Error(`connect ECONNREFUSED ${API}/bot${TOKEN}/sendMessage`),
    );
    const tg = new TelegramChannel({ botToken: TOKEN, secretToken: SECRET, apiBase: API, fetch });
    const err = await tg.send(out([{ type: "text", text: "x" }])).catch((e: unknown) => e);
    expect(String(err)).toMatch(/error de red/);
    expect(String(err)).not.toContain(TOKEN);
  });

  it("callback_data de más de 64 bytes lanza antes de llamar", async () => {
    const { fetch, calls } = recordingFetch();
    const tg = new TelegramChannel({ botToken: TOKEN, secretToken: SECRET, apiBase: API, fetch });
    await expect(
      tg.send(out([{ type: "buttons", text: "t", options: [{ id: "x".repeat(65), label: "X" }] }])),
    ).rejects.toThrow(/callback_data/);
    expect(calls).toHaveLength(0);
  });
});

describe("telegramFromEnv", () => {
  it("undefined sin variables; lanza si falta solo una", () => {
    expect(telegramFromEnv({})).toBeUndefined();
    expect(() => telegramFromEnv({ TELEGRAM_BOT_TOKEN: TOKEN })).toThrow(/TELEGRAM_WEBHOOK_SECRET/);
    expect(() => telegramFromEnv({ TELEGRAM_WEBHOOK_SECRET: SECRET })).toThrow(
      /TELEGRAM_BOT_TOKEN/,
    );
    const tg = telegramFromEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_WEBHOOK_SECRET: SECRET });
    expect(tg?.name).toBe("telegram");
  });
});

describe("makeTelegramRequest", () => {
  it("arma un Update válido con la cabecera de secreto", () => {
    const req = makeTelegramRequest(
      { eventId: "555", userId: "100000001", text: "hola", nowSec: 1_764_000_000 },
      SECRET,
    );
    expect(req.headers[TELEGRAM_SECRET_HEADER]).toBe(SECRET);
    expect(ch.verify(req).ok).toBe(true);
    expect(ch.parse(req.rawBody)).toEqual([
      {
        ...base,
        id: "555",
        receivedAt: new Date(1_764_000_000_000).toISOString(),
        parts: [{ type: "text", text: "hola" }],
        replyContext: { chat_id: "100000001" },
      },
    ]);
  });

  it("ids no numéricos dan un update_id estable; chatId negativo es grupo", () => {
    const a = makeTelegramRequest({ eventId: "evt-1", userId: "u1", text: "a", nowSec: 1 }, SECRET);
    const b = makeTelegramRequest({ eventId: "evt-1", userId: "u1", text: "a", nowSec: 1 }, SECRET);
    expect(a.rawBody).toBe(b.rawBody);
    const [msg] = ch.parse(
      makeTelegramRequest(
        { eventId: "7", userId: "3", text: "a", nowSec: 1, chatId: "-100" },
        SECRET,
      ).rawBody,
    );
    expect(msg?.conversationId).toBe("telegram:-100:3");
    expect(msg?.contactId).toBe("telegram:3");
  });
});
