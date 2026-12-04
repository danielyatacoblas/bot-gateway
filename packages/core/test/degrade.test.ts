import { describe, expect, it } from "vitest";
import { type Capabilities, degrade, splitText } from "../src/capabilities.ts";
import { partsToText } from "../src/message.ts";

const FULL: Capabilities = {
  maxButtons: 3,
  image: true,
  audio: true,
  location: true,
  maxTextLength: 4096,
};
const BARE: Capabilities = {
  maxButtons: 0,
  image: false,
  audio: false,
  location: false,
  maxTextLength: 4096,
};

describe("degrade", () => {
  const buttons = {
    type: "buttons" as const,
    text: "¿Qué prefieres?",
    options: [
      { id: "a", label: "Café" },
      { id: "b", label: "Té" },
    ],
  };

  it("deja pasar lo que el canal soporta", () => {
    expect(degrade([buttons], FULL)).toEqual([buttons]);
  });

  it("botones a lista numerada en canales sin botones", () => {
    expect(degrade([buttons], BARE)).toEqual([
      { type: "text", text: "¿Qué prefieres?\n1. Café\n2. Té" },
    ]);
  });

  it("botones de más también se degradan", () => {
    expect(degrade([buttons], { ...FULL, maxButtons: 1 })[0]?.type).toBe("text");
  });

  it("imagen, audio y ubicación a texto sin perder el dato", () => {
    const out = degrade(
      [
        { type: "image", url: "https://x/y.png", mime: "image/png", caption: "Mapa" },
        { type: "audio", url: "https://x/a.ogg", mime: "audio/ogg", transcript: "hola" },
        { type: "location", lat: -12.04, lng: -77.03, label: "Lima" },
      ],
      BARE,
    );
    expect(out).toEqual([
      { type: "text", text: "Mapa: https://x/y.png" },
      { type: "text", text: "hola" },
      { type: "text", text: "Lima (-12.04, -77.03)" },
    ]);
  });

  it("parte textos largos al límite del canal", () => {
    const out = degrade([{ type: "text", text: "uno dos tres cuatro" }], {
      ...BARE,
      maxTextLength: 8,
    });
    expect(out).toEqual([
      { type: "text", text: "uno dos" },
      { type: "text", text: "tres" },
      { type: "text", text: "cuatro" },
    ]);
  });
});

describe("splitText", () => {
  it("corta duro si no hay espacios", () => {
    expect(splitText("abcdefgh", 3)).toEqual(["abc", "def", "gh"]);
  });
  it("rechaza límite no positivo", () => {
    expect(() => splitText("x", 0)).toThrow();
  });
});

describe("partsToText", () => {
  it("aplana partes a texto para memoria", () => {
    expect(
      partsToText([
        { type: "text", text: "hola" },
        { type: "button_reply", id: "a", label: "Café" },
      ]),
    ).toBe("hola\nCafé");
  });
});
