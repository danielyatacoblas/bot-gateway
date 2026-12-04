import { readFileSync } from "node:fs";
import type { FetchLike, OutboundMessage } from "@bot-gateway/core";
import { describe, expect, it } from "vitest";
import {
  makeSlackRequest,
  SLACK_SIGNATURE_HEADER,
  SLACK_TIMESTAMP_HEADER,
  SlackChannel,
  signSlackRequest,
  slackFromEnv,
} from "../src/index.ts";

const SECRET = "s".repeat(32);
const TOKEN = "xoxb-000-token-sintetico-de-prueba";
const NOW = 1_800_000_000;

function fixture(name: string): string {
  return readFileSync(new URL(`../../../fixtures/slack/${name}`, import.meta.url), "utf8");
}

/** Cuerpo form-encoded como llega una interacción por HTTP. */
function formBody(json: string): string {
  return `payload=${encodeURIComponent(JSON.stringify(JSON.parse(json)))}`;
}

interface Call {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
}

function fakeFetch(
  reply: () => Response = () => Response.json({ ok: true, ts: "1800000001.000100" }),
): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(String(init.body)) });
    return reply();
  };
  return { fetch, calls };
}

function channel(fetch?: FetchLike) {
  return new SlackChannel({ botToken: TOKEN, signingSecret: SECRET, ...(fetch ? { fetch } : {}) });
}

function out(parts: OutboundMessage["parts"], ctx?: Record<string, string>): OutboundMessage {
  return {
    channel: "slack",
    conversationId: "slack:C000:1800000000.000100",
    parts,
    idempotencyKey: "reply:slack:Ev1",
    ...(ctx ? { replyContext: ctx } : {}),
  };
}

describe("SlackChannel: configuración", () => {
  it("exige signing secret suficiente y token", () => {
    expect(() => new SlackChannel({ botToken: TOKEN, signingSecret: "corto" })).toThrow(
      /SLACK_SIGNING_SECRET/,
    );
    expect(() => new SlackChannel({ botToken: "", signingSecret: SECRET })).toThrow(
      /SLACK_BOT_TOKEN/,
    );
  });

  it("slackFromEnv: ninguna → undefined; una sola → lanza; ambas → adaptador", () => {
    expect(slackFromEnv({})).toBeUndefined();
    expect(() => slackFromEnv({ SLACK_BOT_TOKEN: TOKEN })).toThrow(/SLACK_SIGNING_SECRET/);
    expect(() => slackFromEnv({ SLACK_SIGNING_SECRET: SECRET })).toThrow(/SLACK_BOT_TOKEN/);
    const ch = slackFromEnv({ SLACK_BOT_TOKEN: TOKEN, SLACK_SIGNING_SECRET: SECRET });
    expect(ch?.name).toBe("slack");
  });

  it("declara capacidades", () => {
    expect(channel().capabilities).toEqual({
      maxButtons: 5,
      image: true,
      audio: false,
      location: false,
      maxTextLength: 3000,
    });
  });
});

describe("SlackChannel: firma v0", () => {
  const ch = channel();
  const body = fixture("message-canal.json");

  it("acepta una firma correcta", () => {
    expect(ch.verify({ rawBody: body, headers: signSlackRequest(SECRET, body, NOW) }, NOW)).toEqual(
      {
        ok: true,
      },
    );
  });

  it("rechaza cuerpo alterado", () => {
    const headers = signSlackRequest(SECRET, body, NOW);
    expect(ch.verify({ rawBody: body.replace("horario", "precio"), headers }, NOW).ok).toBe(false);
  });

  it("rechaza timestamp viejo (>5 min) aunque la firma cuadre", () => {
    const old = NOW - 301;
    const headers = signSlackRequest(SECRET, body, old);
    expect(ch.verify({ rawBody: body, headers }, NOW)).toEqual({
      ok: false,
      reason: "timestamp fuera de ventana",
    });
    expect(ch.verify({ rawBody: body, headers }, old + 300).ok).toBe(true);
  });

  it("rechaza cabeceras ausentes o firma de otro secreto", () => {
    const headers = signSlackRequest(SECRET, body, NOW);
    expect(
      ch.verify({ rawBody: body, headers: { [SLACK_TIMESTAMP_HEADER]: String(NOW) } }, NOW).ok,
    ).toBe(false);
    expect(
      ch.verify(
        { rawBody: body, headers: { [SLACK_SIGNATURE_HEADER]: headers[SLACK_SIGNATURE_HEADER] } },
        NOW,
      ).ok,
    ).toBe(false);
    const other = signSlackRequest("o".repeat(32), body, NOW);
    expect(ch.verify({ rawBody: body, headers: other }, NOW).ok).toBe(false);
  });

  it("verifica el cuerpo form-encoded crudo de una interacción", () => {
    const form = formBody(fixture("block-actions.json"));
    const headers = signSlackRequest(SECRET, form, NOW, "application/x-www-form-urlencoded");
    expect(ch.verify({ rawBody: form, headers }, NOW).ok).toBe(true);
  });
});

describe("SlackChannel: control", () => {
  const ch = channel();

  it("responde el challenge de url_verification", () => {
    expect(ch.control(fixture("url-verification.json"))).toEqual({
      status: 200,
      body: { challenge: "desafio-sintetico-0123456789abcdef" },
    });
  });

  it("devuelve undefined para otros tipos", () => {
    expect(ch.control(fixture("message-canal.json"))).toBeUndefined();
    expect(ch.control(formBody(fixture("block-actions.json")))).toBeUndefined();
    expect(ch.control("no-json")).toBeUndefined();
  });
});

describe("SlackChannel: parse", () => {
  const ch = channel();

  it("mensaje en canal → hilo con su propio ts", () => {
    expect(ch.parse(fixture("message-canal.json"))).toEqual([
      {
        id: "Ev000000001",
        channel: "slack",
        contactId: "slack:T000:U000",
        conversationId: "slack:C000:1800000000.000100",
        receivedAt: new Date(1_800_000_000 * 1000).toISOString(),
        parts: [{ type: "text", text: "Hola, ¿cuál es el horario?" }],
        replyContext: { channel: "C000", thread_ts: "1800000000.000100" },
      },
    ]);
  });

  it("mensaje en hilo → misma conversación que el mensaje raíz", () => {
    const [m] = ch.parse(fixture("message-hilo.json"));
    expect(m?.conversationId).toBe("slack:C000:1800000000.000100");
    expect(m?.replyContext).toEqual({ channel: "C000", thread_ts: "1800000000.000100" });
    expect(m?.id).toBe("Ev000000002");
  });

  it("app_mention quita la mención inicial", () => {
    const [m] = ch.parse(fixture("app-mention.json"));
    expect(m?.parts).toEqual([{ type: "text", text: "necesito ayuda con mi pedido" }]);
    expect(m?.conversationId).toBe("slack:C000:1800000120.000300");
  });

  it.each([
    ["mensaje de bot", "message-bot.json"],
    ["message_changed", "message-changed.json"],
  ])("ignora %s", (_n, file) => {
    expect(ch.parse(fixture(file))).toEqual([]);
  });

  it("ignora eventos no soportados", () => {
    const body = JSON.parse(fixture("message-canal.json"));
    body.event.type = "reaction_added";
    expect(ch.parse(JSON.stringify(body))).toEqual([]);
    expect(ch.parse(JSON.stringify({ type: "app_rate_limited", team_id: "T000" }))).toEqual([]);
  });

  it("block_actions form-encoded → button_reply en el hilo", () => {
    expect(ch.parse(formBody(fixture("block-actions.json")))).toEqual([
      {
        id: "ba:C000:1800000090.000500",
        channel: "slack",
        contactId: "slack:T000:U000",
        conversationId: "slack:C000:1800000000.000100",
        receivedAt: new Date(1_800_000_090 * 1000).toISOString(),
        parts: [{ type: "button_reply", id: "s", label: "Sí" }],
        replyContext: { channel: "C000", thread_ts: "1800000000.000100" },
      },
    ]);
  });

  const base = () => JSON.parse(fixture("message-canal.json"));
  it.each([
    ["no JSON", () => "hola"],
    ["form sin payload", () => "x=1"],
    ["sin type", () => JSON.stringify({})],
    ["sin event_id", () => JSON.stringify({ ...base(), event_id: undefined })],
    ["event_id raro", () => JSON.stringify({ ...base(), event_id: "a b" })],
    ["sin team_id", () => JSON.stringify({ ...base(), team_id: undefined })],
    ["sin event", () => JSON.stringify({ ...base(), event: undefined })],
    ["ts inválido", () => JSON.stringify({ ...base(), event: { ...base().event, ts: "ayer" } })],
    [
      "user inválido",
      () => JSON.stringify({ ...base(), event: { ...base().event, user: "<@x>" } }),
    ],
    [
      "texto demasiado largo",
      () => JSON.stringify({ ...base(), event: { ...base().event, text: "x".repeat(40_001) } }),
    ],
    [
      "block_actions sin actions",
      () => formBody(JSON.stringify({ ...JSON.parse(fixture("block-actions.json")), actions: [] })),
    ],
  ])("rechaza payload inválido: %s", (_n, body) => {
    expect(() => ch.parse(body())).toThrow(/payload slack inválido/);
  });
});

describe("SlackChannel: send", () => {
  it("publica en el hilo con Authorization Bearer", async () => {
    const { fetch, calls } = fakeFetch();
    await channel(fetch).send(
      out([{ type: "text", text: "Abrimos <9h> & cerramos" }], {
        channel: "C000",
        thread_ts: "1800000000.000100",
      }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://slack.com/api/chat.postMessage");
    expect(calls[0]?.init.method).toBe("POST");
    const headers = (calls[0]?.init.headers ?? {}) as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.body).toEqual({
      channel: "C000",
      thread_ts: "1800000000.000100",
      text: "Abrimos &lt;9h&gt; &amp; cerramos",
    });
  });

  it("botones → bloque actions; imagen → bloque image", async () => {
    const { fetch, calls } = fakeFetch();
    await channel(fetch).send(
      out(
        [
          { type: "text", text: "Mira el menú" },
          {
            type: "image",
            url: "https://ejemplo.test/menu.png",
            mime: "image/png",
            caption: "Menú",
          },
          {
            type: "buttons",
            text: "¿Algo más?",
            options: [
              { id: "s", label: "Sí" },
              { id: "n", label: "No" },
            ],
          },
        ],
        { channel: "C000", thread_ts: "1800000000.000100" },
      ),
    );
    expect(calls).toHaveLength(1);
    const body = calls[0]?.body;
    expect(body?.thread_ts).toBe("1800000000.000100");
    expect(typeof body?.text).toBe("string");
    expect(body?.blocks).toEqual([
      { type: "section", text: { type: "mrkdwn", text: "Mira el menú" } },
      {
        type: "image",
        image_url: "https://ejemplo.test/menu.png",
        alt_text: "Menú",
        title: { type: "plain_text", text: "Menú" },
      },
      { type: "section", text: { type: "mrkdwn", text: "¿Algo más?" } },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: "opcion_0",
            value: "s",
            text: { type: "plain_text", text: "Sí" },
          },
          {
            type: "button",
            action_id: "opcion_1",
            value: "n",
            text: { type: "plain_text", text: "No" },
          },
        ],
      },
    ]);
  });

  it("sin replyContext usa el canal y el hilo de conversationId; apiBase configurable", async () => {
    const { fetch, calls } = fakeFetch();
    const ch = new SlackChannel({
      botToken: TOKEN,
      signingSecret: SECRET,
      fetch,
      apiBase: "http://127.0.0.1:9/api/",
    });
    await ch.send(out([{ type: "text", text: "hola" }]));
    expect(calls[0]?.url).toBe("http://127.0.0.1:9/api/chat.postMessage");
    expect(calls[0]?.body).toMatchObject({ channel: "C000", thread_ts: "1800000000.000100" });
  });

  it("ok:false con 200 lanza, sin el token en el error", async () => {
    const { fetch } = fakeFetch(() => Response.json({ ok: false, error: "channel_not_found" }));
    const err = await channel(fetch)
      .send(out([{ type: "text", text: "x" }], { channel: "C000" }))
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toMatch(/channel_not_found/);
    expect(String(err)).not.toContain(TOKEN);
  });

  it("429 lanza con retry-after", async () => {
    const { fetch } = fakeFetch(
      () =>
        new Response(JSON.stringify({ ok: false, error: "ratelimited" }), {
          status: 429,
          headers: { "retry-after": "30" },
        }),
    );
    await expect(
      channel(fetch).send(out([{ type: "text", text: "x" }], { channel: "C000" })),
    ).rejects.toThrow(/429.*retry-after 30/);
  });

  it("error de red con el token en el mensaje se redacta", async () => {
    const fetch: FetchLike = async () => {
      throw new Error(`conexión rechazada (Bearer ${TOKEN})`);
    };
    const err = await channel(fetch)
      .send(out([{ type: "text", text: "x" }], { channel: "C000" }))
      .catch((e: Error) => e);
    expect(String(err)).toMatch(/fallo de red/);
    expect(String(err)).not.toContain(TOKEN);
  });

  it("sin destino lanza", async () => {
    const { fetch } = fakeFetch();
    await expect(
      channel(fetch).send({ ...out([{ type: "text", text: "x" }]), conversationId: "otra-cosa" }),
    ).rejects.toThrow(/sin canal de destino/);
  });
});

describe("makeSlackRequest", () => {
  it("arma un event_callback firmado que el adaptador acepta y parsea", () => {
    const req = makeSlackRequest(
      { eventId: "Ev9", userId: "U000", text: "hola", nowSec: NOW },
      SECRET,
    );
    const ch = channel();
    expect(ch.verify(req, NOW).ok).toBe(true);
    const [m] = ch.parse(req.rawBody);
    expect(m).toMatchObject({
      id: "Ev9",
      contactId: "slack:T000:U000",
      conversationId: `slack:C000:${NOW}.000100`,
    });
  });
});
