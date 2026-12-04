import { describe, expect, it } from "vitest";
import { assertSecret, safeEqual, signV1, verifyV1 } from "../src/signature.ts";

const SECRET = "s".repeat(32);
const NOW = 1_800_000_000;
const BODY = '{"updates":[]}';

describe("firma v1", () => {
  it("acepta una firma válida dentro de la ventana", () => {
    const signature = signV1(SECRET, NOW, BODY);
    expect(
      verifyV1({ secret: SECRET, rawBody: BODY, signature, timestamp: String(NOW), now: NOW + 10 }),
    ).toEqual({ ok: true });
  });

  it("rechaza cuerpo alterado", () => {
    const signature = signV1(SECRET, NOW, BODY);
    const r = verifyV1({
      secret: SECRET,
      rawBody: `${BODY} `,
      signature,
      timestamp: String(NOW),
      now: NOW,
    });
    expect(r).toEqual({ ok: false, reason: "firma no coincide" });
  });

  it("rechaza otro secreto", () => {
    const signature = signV1("x".repeat(32), NOW, BODY);
    expect(
      verifyV1({ secret: SECRET, rawBody: BODY, signature, timestamp: String(NOW), now: NOW }).ok,
    ).toBe(false);
  });

  it("rechaza timestamp viejo aunque la firma sea correcta (repetición)", () => {
    const signature = signV1(SECRET, NOW, BODY);
    const r = verifyV1({
      secret: SECRET,
      rawBody: BODY,
      signature,
      timestamp: String(NOW),
      now: NOW + 301,
    });
    expect(r).toEqual({ ok: false, reason: "timestamp fuera de ventana" });
  });

  it("rechaza timestamp cambiado: va dentro de la firma", () => {
    const signature = signV1(SECRET, NOW, BODY);
    const r = verifyV1({
      secret: SECRET,
      rawBody: BODY,
      signature,
      timestamp: String(NOW + 1),
      now: NOW,
    });
    expect(r.ok).toBe(false);
  });

  it("rechaza cabeceras ausentes o mal formadas", () => {
    expect(
      verifyV1({
        secret: SECRET,
        rawBody: BODY,
        signature: undefined,
        timestamp: String(NOW),
        now: NOW,
      }).ok,
    ).toBe(false);
    expect(
      verifyV1({
        secret: SECRET,
        rawBody: BODY,
        signature: "v1=abc",
        timestamp: undefined,
        now: NOW,
      }).ok,
    ).toBe(false);
    expect(
      verifyV1({ secret: SECRET, rawBody: BODY, signature: "v1=abc", timestamp: "12a", now: NOW }),
    ).toEqual({ ok: false, reason: "timestamp inválido" });
  });

  it("safeEqual compara en tiempo constante y tolera largos distintos", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abcd")).toBe(false);
  });

  it("exige secretos de al menos 32 caracteres", () => {
    expect(() => assertSecret(undefined, "X")).toThrow(/obligatoria/);
    expect(() => assertSecret("corto", "X")).toThrow(/32/);
    expect(assertSecret(SECRET, "X")).toBe(SECRET);
  });
});
