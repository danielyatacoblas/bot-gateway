// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BotGatewayChat,
  mockReply,
  parseRecording,
  SOURCE_MOCK,
  TAG,
} from "../widget/bot-gateway-chat.js";

/**
 * Tipos mínimos del DOM: el tsconfig del monorepo no carga la librería DOM,
 * así que se declara solo lo que usan estas pruebas.
 */
interface Node0 {
  textContent: string | null;
  querySelector(sel: string): El | null;
  querySelectorAll(sel: string): Iterable<El> & { length: number };
}
interface El extends Node0 {
  value: string;
  disabled: boolean;
  hidden: boolean;
  shadowRoot: Node0 | null;
  click(): void;
  setAttribute(name: string, value: string): void;
  dispatchEvent(ev: unknown): boolean;
  remove(): void;
}
interface Chat extends El {
  ready: Promise<void>;
  send(text: string): Promise<void>;
  next(): boolean;
}
const g = globalThis as unknown as {
  document: { body: El & { append(n: unknown): void }; createElement(tag: string): El };
  customElements: { get(name: string): unknown };
  Event: new (type: string, init?: { bubbles?: boolean; cancelable?: boolean }) => unknown;
};

function mount(attrs: Record<string, string>): Chat {
  const el = g.document.createElement(TAG) as Chat;
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  g.document.body.append(el);
  return el;
}

function messages(el: Chat): { role: string; text: string }[] {
  return [...el.shadowRoot!.querySelectorAll(".msg")].map((li) => ({
    role: (li as unknown as { className: string }).className.replace("msg ", ""),
    text: [...li.querySelectorAll(".bubble")].map((b) => b.textContent).join(" | "),
  }));
}

afterEach(() => {
  for (const el of g.document.body.querySelectorAll(TAG)) el.remove();
  vi.unstubAllGlobals();
});

describe("<bot-gateway-chat>: registro", () => {
  it("se registra una sola vez aunque el módulo se cargue de nuevo", async () => {
    expect(g.customElements.get(TAG)).toBe(BotGatewayChat);
    vi.resetModules();
    await expect(import("../widget/bot-gateway-chat.js")).resolves.toBeDefined();
    expect(g.customElements.get(TAG)).toBe(BotGatewayChat);
  });
});

describe("<bot-gateway-chat>: modo mock", () => {
  it("mockReply recuerda el nombre y hace eco", () => {
    const a = mockReply("Hola, me llamo Ana María", {});
    expect(a.memory).toEqual({ name: "Ana María" });
    expect(a.parts).toEqual([{ type: "text", text: "Mucho gusto, Ana María." }]);
    expect(mockReply("¿Cómo me llamo?", a.memory).parts).toEqual([
      { type: "text", text: "Te llamas Ana María." },
    ]);
    expect(mockReply("como me llamo", {}).parts[0]).toMatchObject({ text: /Aún no/ });
    expect(mockReply("qué tal", {}).parts).toEqual([{ type: "text", text: "Dijiste: «qué tal»" }]);
  });

  it("responde en la página, recuerda el nombre y muestra la fuente honesta", async () => {
    const el = mount({ "mock-delay": "0" });
    const root = el.shadowRoot!;
    expect(root.querySelector(".source")?.textContent).toBe(`Fuente: ${SOURCE_MOCK}`);
    expect(root.querySelector(".log")?.textContent).toBe("");
    expect(root.querySelector('[role="log"]')).not.toBeNull();

    // Envío por el formulario, como lo haría una persona.
    const input = root.querySelector("input")!;
    input.value = "me llamo Ana";
    root.querySelector("form")!.dispatchEvent(new g.Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(messages(el)).toHaveLength(2));

    await el.send("¿Cómo me llamo?");
    expect(messages(el)).toEqual([
      { role: "user", text: "me llamo Ana" },
      { role: "assistant", text: "Mucho gusto, Ana." },
      { role: "user", text: "¿Cómo me llamo?" },
      { role: "assistant", text: "Te llamas Ana." },
    ]);
    expect(root.textContent).not.toMatch(/Claude|Gemini/);
  });

  it("pinta botones y al pulsar uno envía su etiqueta", async () => {
    const el = mount({ mode: "mock", "mock-delay": "0" });
    await el.send("hola");
    const buttons = [...el.shadowRoot!.querySelectorAll(".options button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Me llamo Ana", "¿Cómo me llamo?"]);
    buttons[0]!.click();
    await vi.waitFor(() => expect(messages(el).at(-1)?.text).toBe("Mucho gusto, Ana."));
    expect(buttons.every((b) => b.disabled)).toBe(true);
  });

  it("no inyecta HTML: un mensaje con <img onerror> queda como texto", async () => {
    const el = mount({ "mock-delay": "0" });
    const evil = '<img src=x onerror="globalThis.__xss=1">';
    await el.send(evil);
    const root = el.shadowRoot!;
    expect(root.querySelectorAll("img").length).toBe(0);
    expect(messages(el)).toEqual([
      { role: "user", text: evil },
      { role: "assistant", text: `Dijiste: «${evil}»` },
    ]);
    expect((globalThis as { __xss?: number }).__xss).toBeUndefined();
  });
});

describe("<bot-gateway-chat>: modo replay", () => {
  const recording = {
    source: "synthetic",
    turns: [
      { role: "user", text: "Hola" },
      { role: "assistant", text: "¡Hola! ¿En qué te ayudo?" },
      { role: "user", text: "<b>negrita</b>" },
    ],
  };

  it("reproduce los turnos de un JSON grabado y muestra su source", async () => {
    const fetchStub = vi.fn(async () => new Response(JSON.stringify(recording)));
    vi.stubGlobal("fetch", fetchStub);
    const el = mount({ mode: "replay", src: "conversations/web-ejemplo.json" });
    await el.ready;
    expect(fetchStub).toHaveBeenCalledWith("conversations/web-ejemplo.json");
    const root = el.shadowRoot!;
    expect(root.querySelector(".source")?.textContent).toBe("Fuente: synthetic");
    expect(root.querySelector("form")!.hidden).toBe(true);

    const next = [...root.querySelectorAll(".controls button")].find(
      (b) => b.textContent === "Siguiente",
    )!;
    next.click();
    next.click();
    expect(el.next()).toBe(true);
    expect(el.next()).toBe(false);
    expect(messages(el)).toEqual(recording.turns.map((t) => ({ role: t.role, text: t.text })));
    expect(root.querySelectorAll("b").length).toBe(0);
    expect(next.disabled).toBe(true);
  });

  it("auto-play avanza solo", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(recording)));
    const el = mount({ src: "x.json", autoplay: "", delay: "5" });
    await el.ready;
    await vi.waitFor(() => expect(messages(el)).toHaveLength(3));
  });

  it("un archivo inválido muestra error sin romper", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ turns: [{ role: "x" }] })));
    const el = mount({ mode: "replay", src: "malo.json" });
    await el.ready;
    expect(el.shadowRoot!.querySelector(".status")?.textContent).toMatch(/No se pudo cargar/);
    expect(() => parseRecording({})).toThrow(/turns/);
    expect(parseRecording({ turns: [] }).source).toBe("desconocido");
  });
});
