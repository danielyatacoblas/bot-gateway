import { generateKeyPairSync } from "node:crypto";
import type { OutboundMessage } from "@bot-gateway/core";
import { describe, expect, it } from "vitest";
import {
  DISCORD_SIGNATURE_HEADER,
  DISCORD_TEST_APPLICATION_ID,
  DISCORD_TIMESTAMP_HEADER,
  DiscordChannel,
  DiscordTokenExpiredError,
  discordFromEnv,
  generateTestKeyPair,
  makeDiscordRequest,
  publicKeyFromHex,
  publicKeyToHex,
  signDiscordBody,
} from "../src/index.ts";
import { fixture, ok, recordingFetch } from "./helpers.ts";

const NOW_SEC = 1_800_000_000;
const NOW_MS = NOW_SEC * 1000;
const APP = DISCORD_TEST_APPLICATION_ID;
const keys = generateTestKeyPair();

function channel(opts: Partial<ConstructorParameters<typeof DiscordChannel>[0]> = {}) {
  return new DiscordChannel({
    publicKey: keys.publicKeyHex,
    applicationId: APP,
    clock: () => NOW_MS,
    ...opts,
  });
}

function reply(parts: OutboundMessage["parts"], ctx: Record<string, string> = {}): OutboundMessage {
  return {
    channel: "discord",
    conversationId: "discord:300000000000000002",
    replyTo: "1300000000000000002",
    replyContext: {
      application_id: APP,
      interaction_token: "tok_secreto.NO-FILTRAR",
      interaction_at: new Date(NOW_MS).toISOString(),
      interaction_kind: "command",
      ...ctx,
    },
    parts,
    idempotencyKey: "reply:discord:1300000000000000002",
  };
}

describe("DiscordChannel: configuración", () => {
  it("rechaza clave pública o application id inválidos", () => {
    expect(() => channel({ publicKey: "abc" })).toThrow(/DISCORD_PUBLIC_KEY/);
    expect(() => channel({ applicationId: "app" })).toThrow(/DISCORD_APPLICATION_ID/);
  });

  it("discordFromEnv: ninguna → undefined, una sola → lanza, ambas → adaptador", () => {
    expect(discordFromEnv({})).toBeUndefined();
    expect(() => discordFromEnv({ DISCORD_PUBLIC_KEY: keys.publicKeyHex })).toThrow(
      /DISCORD_APPLICATION_ID/,
    );
    expect(() => discordFromEnv({ DISCORD_APPLICATION_ID: APP })).toThrow(/DISCORD_PUBLIC_KEY/);
    const ch = discordFromEnv({
      DISCORD_PUBLIC_KEY: keys.publicKeyHex,
      DISCORD_APPLICATION_ID: APP,
    });
    expect(ch?.name).toBe("discord");
    expect(ch?.capabilities).toEqual({
      maxButtons: 5,
      image: true,
      audio: false,
      location: false,
      maxTextLength: 2000,
    });
  });
});

describe("DiscordChannel: firma Ed25519", () => {
  const ch = channel();
  const body = fixture("command-slash.json");
  const headers = signDiscordBody(body, NOW_SEC, keys.privateKey);

  it("acepta una firma válida", () => {
    expect(ch.verify({ rawBody: body, headers }, NOW_SEC)).toEqual({ ok: true });
  });

  it.each([
    ["cuerpo alterado", { rawBody: `${body} `, headers }],
    [
      "timestamp alterado",
      { rawBody: body, headers: { ...headers, [DISCORD_TIMESTAMP_HEADER]: String(NOW_SEC + 1) } },
    ],
    [
      "firma de otra clave",
      { rawBody: body, headers: signDiscordBody(body, NOW_SEC, generateTestKeyPair().privateKey) },
    ],
    [
      "hex malformado",
      { rawBody: body, headers: { ...headers, [DISCORD_SIGNATURE_HEADER]: "zz" } },
    ],
    [
      "firma hex de largo correcto pero falsa",
      { rawBody: body, headers: { ...headers, [DISCORD_SIGNATURE_HEADER]: "ab".repeat(64) } },
    ],
    ["sin cabeceras", { rawBody: body, headers: {} }],
    ["sin firma", { rawBody: body, headers: { [DISCORD_TIMESTAMP_HEADER]: String(NOW_SEC) } }],
    [
      "timestamp no numérico",
      { rawBody: body, headers: { ...headers, [DISCORD_TIMESTAMP_HEADER]: "ayer" } },
    ],
  ])("rechaza: %s", (_name, req) => {
    expect(ch.verify(req, NOW_SEC).ok).toBe(false);
  });

  it("rechaza un timestamp firmado fuera de la ventana de 5 min (repetición)", () => {
    const old = signDiscordBody(body, NOW_SEC - 301, keys.privateKey);
    expect(ch.verify({ rawBody: body, headers: old }, NOW_SEC)).toEqual({
      ok: false,
      reason: "timestamp fuera de ventana",
    });
    expect(ch.verify({ rawBody: body, headers: old }, NOW_SEC - 1).ok).toBe(true);
  });

  it("la clave hex de 32 bytes ida y vuelta por DER SPKI", () => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const hex = publicKeyToHex(publicKey);
    expect(keys.publicKeyHex).toMatch(/^[0-9a-f]{64}$/);
    expect(publicKeyToHex(publicKeyFromHex(hex))).toBe(hex);
  });
});

describe("DiscordChannel: control y acuse", () => {
  const ch = channel();

  it("PING → PONG; comando y botón no son control", () => {
    expect(ch.control(fixture("ping.json"))).toEqual({ status: 200, body: { type: 1 } });
    expect(ch.control(fixture("command-slash.json"))).toBeUndefined();
    expect(ch.control(fixture("component-button.json"))).toBeUndefined();
  });

  it("autocompletado → lista vacía de opciones", () => {
    expect(ch.control(fixture("autocomplete-ignored.json"))).toEqual({
      status: 200,
      body: { type: 8, data: { choices: [] } },
    });
  });

  it("ackBody: 5 para comandos, 6 para botones, efímero para lo no soportado", () => {
    expect(ch.ackBody(ch.parse(fixture("command-slash.json")))).toEqual({ type: 5 });
    expect(ch.ackBody(ch.parse(fixture("command-dm.json")))).toEqual({ type: 5 });
    expect(ch.ackBody(ch.parse(fixture("component-button.json")))).toEqual({ type: 6 });
    expect(ch.ackBody([])).toMatchObject({ type: 4, data: { flags: 64 } });
  });
});

describe("DiscordChannel: parse", () => {
  const ch = channel();
  const at = new Date(NOW_MS).toISOString();

  it("comando slash en servidor → texto de la primera opción string", () => {
    expect(ch.parse(fixture("command-slash.json"))).toEqual([
      {
        id: "1300000000000000002",
        channel: "discord",
        contactId: "discord:500000000000000002",
        conversationId: "discord:300000000000000002:500000000000000002",
        receivedAt: at,
        parts: [{ type: "text", text: "¿Qué horario tienen?" }],
        replyContext: {
          application_id: APP,
          interaction_token: "tok_comando.prueba-AbC_123",
          interaction_at: at,
          interaction_kind: "command",
        },
      },
    ]);
  });

  it("botón → button_reply con la etiqueta del mensaje original", () => {
    const [msg] = ch.parse(fixture("component-button.json"));
    expect(msg?.parts).toEqual([{ type: "button_reply", id: "s", label: "Sí" }]);
    expect(msg?.conversationId).toMatch(/^discord:300000000000000002:\d+$/);
    expect(msg?.replyContext?.interaction_kind).toBe("component");
  });

  it("comando en DM → conversación discord:dm:<usuario>", () => {
    const [msg] = ch.parse(fixture("command-dm.json"));
    expect(msg?.contactId).toBe("discord:500000000000000003");
    expect(msg?.conversationId).toBe("discord:dm:500000000000000003");
    expect(msg?.parts).toEqual([{ type: "text", text: "hola desde un DM" }]);
  });

  it("PING y autocompletado → []", () => {
    expect(ch.parse(fixture("ping.json"))).toEqual([]);
    expect(ch.parse(fixture("autocomplete-ignored.json"))).toEqual([]);
  });

  it("comando sin opción string → /nombre", () => {
    const base = JSON.parse(fixture("command-slash.json"));
    base.data.options = [];
    expect(ch.parse(JSON.stringify(base))[0]?.parts).toEqual([
      { type: "text", text: "/preguntar" },
    ]);
  });

  it("subcomando: baja hasta la primera opción string", () => {
    const base = JSON.parse(fixture("command-slash.json"));
    base.data.options = [
      { name: "faq", type: 1, options: [{ name: "texto", type: 3, value: "anidado" }] },
    ];
    expect(ch.parse(JSON.stringify(base))[0]?.parts).toEqual([{ type: "text", text: "anidado" }]);
  });

  interface CommandFixture {
    id?: string;
    application_id?: string;
    token?: string;
    member?: unknown;
    channel_id?: string;
    channel?: unknown;
    data?: { options: { value: string }[] };
  }
  const mutate = (fn: (o: CommandFixture) => void) => {
    const o = JSON.parse(fixture("command-slash.json"));
    fn(o);
    return JSON.stringify(o);
  };

  it.each([
    ["JSON roto", "{"],
    ["no es objeto", "[]"],
    ["id no snowflake", mutate((o) => (o.id = "abc"))],
    ["sin token", mutate((o) => delete o.token)],
    ["token con caracteres raros", mutate((o) => (o.token = "a/b?c"))],
    ["sin usuario", mutate((o) => delete o.member)],
    [
      "servidor sin channel_id",
      mutate((o) => {
        delete o.channel_id;
        delete o.channel;
      }),
    ],
    ["sin data", mutate((o) => delete o.data)],
    ["texto demasiado largo", mutate((o) => (o.data!.options[0]!.value = "x".repeat(6001)))],
    ["application_id ajeno", mutate((o) => (o.application_id = "999999999999999999"))],
  ])("rechaza: %s", (_name, raw) => {
    expect(() => ch.parse(raw)).toThrow();
  });

  it("rechaza botón sin custom_id", () => {
    const o = JSON.parse(fixture("component-button.json"));
    delete o.data.custom_id;
    expect(() => ch.parse(JSON.stringify(o))).toThrow(/custom_id/);
  });

  it("makeDiscordRequest produce una interacción firmada que el adaptador acepta", () => {
    const req = makeDiscordRequest(
      {
        eventId: "1300000000000000010",
        userId: "500000000000000010",
        text: "hola",
        nowSec: NOW_SEC,
        channelId: "300000000000000010",
      },
      keys.privateKey,
    );
    expect(ch.verify(req, NOW_SEC)).toEqual({ ok: true });
    const [msg] = ch.parse(req.rawBody);
    expect(msg?.parts).toEqual([{ type: "text", text: "hola" }]);
    expect(msg?.conversationId).toMatch(/^discord:300000000000000010:\d+$/);
    const dm = makeDiscordRequest(
      { eventId: "1300000000000000011", userId: "500000000000000010", text: "dm", nowSec: NOW_SEC },
      keys.privateKey,
    );
    expect(ch.parse(dm.rawBody)[0]?.conversationId).toBe("discord:dm:500000000000000010");
    expect(() =>
      makeDiscordRequest(
        { eventId: "evt-1", userId: "1", text: "x", nowSec: NOW_SEC },
        keys.privateKey,
      ),
    ).toThrow(/eventId/);
  });
});

describe("DiscordChannel: send", () => {
  const HOOK = `https://discord.com/api/v10/webhooks/${APP}/tok_secreto.NO-FILTRAR`;

  it("edita @original con texto y botones en una action row", async () => {
    const { fetch, calls } = recordingFetch();
    await channel({ fetch }).send(
      reply([
        {
          type: "buttons",
          text: "¿Algo más?",
          options: [
            { id: "s", label: "Sí" },
            { id: "n", label: "No" },
          ],
        },
      ]),
    );
    expect(calls).toEqual([
      {
        url: `${HOOK}/messages/@original`,
        method: "PATCH",
        body: {
          content: "¿Algo más?",
          components: [
            {
              type: 1,
              components: [
                { type: 2, style: 1, label: "Sí", custom_id: "s" },
                { type: 2, style: 1, label: "No", custom_id: "n" },
              ],
            },
          ],
          allowed_mentions: { parse: [] },
        },
      },
    ]);
  });

  it("segundo trozo y siguientes van por follow-up; imagen como embed", async () => {
    const { fetch, calls } = recordingFetch();
    await channel({ fetch, apiBase: "http://api.prueba/v10/" }).send(
      reply([
        { type: "text", text: "uno" },
        { type: "text", text: "dos" },
        { type: "image", url: "https://ejemplo.test/a.png", mime: "image/png", caption: "mapa" },
      ]),
    );
    const hook = `http://api.prueba/v10/webhooks/${APP}/tok_secreto.NO-FILTRAR`;
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["PATCH", `${hook}/messages/@original`],
      ["POST", hook],
      ["POST", hook],
    ]);
    expect(calls[1]?.body).toMatchObject({ content: "dos" });
    expect(calls[2]?.body).toMatchObject({
      embeds: [{ image: { url: "https://ejemplo.test/a.png" }, description: "mapa" }],
    });
  });

  it("respuesta a un botón: todo por follow-up, sin pisar el mensaje del botón", async () => {
    const { fetch, calls } = recordingFetch();
    await channel({ fetch }).send(
      reply([{ type: "text", text: "ok" }], { interaction_kind: "component" }),
    );
    expect(calls.map((c) => [c.method, c.url])).toEqual([["POST", HOOK]]);
  });

  it("token vencido (> 15 min) lanza sin llamar a fetch", async () => {
    const { fetch, calls } = recordingFetch();
    const ch = channel({ fetch, clock: () => NOW_MS + 15 * 60_000 + 1 });
    const err = await ch.send(reply([{ type: "text", text: "tarde" }])).catch((e) => e);
    expect(err).toBeInstanceOf(DiscordTokenExpiredError);
    expect(String(err)).toMatch(/vencido/);
    expect(String(err)).not.toContain("NO-FILTRAR");
    expect(calls).toHaveLength(0);
    // Justo en 15 min todavía vale.
    await channel({ fetch, clock: () => NOW_MS + 15 * 60_000 }).send(
      reply([{ type: "text", text: "a tiempo" }]),
    );
    expect(calls).toHaveLength(1);
  });

  it("HTTP no 2xx lanza sin el token; 429 incluye retry_after", async () => {
    const fail = recordingFetch(() => new Response("{}", { status: 404 }));
    const e404 = await channel({ fetch: fail.fetch })
      .send(reply([{ type: "text", text: "x" }]))
      .catch((e) => e);
    expect(String(e404)).toMatch(/404/);
    expect(String(e404)).not.toContain("NO-FILTRAR");

    const limited = recordingFetch(
      () => new Response(JSON.stringify({ message: "rate", retry_after: 1.5 }), { status: 429 }),
    );
    const e429 = await channel({ fetch: limited.fetch })
      .send(reply([{ type: "text", text: "x" }]))
      .catch((e) => e);
    expect(e429).toMatchObject({ status: 429, retryAfter: 1.5 });
    expect(String(e429)).toMatch(/retry_after=1.5/);
    expect(String(e429)).not.toContain("NO-FILTRAR");
  });

  it("error de red: el mensaje no filtra el token aunque venga en el error", async () => {
    const ch = channel({
      fetch: async (url) => {
        throw new Error(`no se pudo conectar a ${url}`);
      },
    });
    const err = await ch.send(reply([{ type: "text", text: "x" }])).catch((e) => e);
    expect(String(err)).toMatch(/fallo de red/);
    expect(String(err)).not.toContain("NO-FILTRAR");
  });

  it("reintento tras fallo parcial no duplica los trozos ya enviados", async () => {
    let n = 0;
    const { fetch, calls } = recordingFetch(() =>
      ++n === 2 ? new Response("{}", { status: 500 }) : ok(),
    );
    const ch = channel({ fetch });
    const msg = reply([
      { type: "text", text: "uno" },
      { type: "text", text: "dos" },
    ]);
    await expect(ch.send(msg)).rejects.toThrow(/500/);
    await ch.send(msg);
    expect(calls.map((c) => [c.method, c.body.content])).toEqual([
      ["PATCH", "uno"],
      ["POST", "dos"],
      ["POST", "dos"],
    ]);
  });

  it("rechaza replyContext ausente o de otra aplicación", async () => {
    const { fetch, calls } = recordingFetch();
    const ch = channel({ fetch });
    const sinCtx = { ...reply([{ type: "text", text: "x" }]) };
    delete sinCtx.replyContext;
    await expect(ch.send(sinCtx)).rejects.toThrow(/replyContext/);
    await expect(
      ch.send(reply([{ type: "text", text: "x" }], { application_id: "999999999999999999" })),
    ).rejects.toThrow(/no coincide/);
    expect(calls).toHaveLength(0);
  });
});
