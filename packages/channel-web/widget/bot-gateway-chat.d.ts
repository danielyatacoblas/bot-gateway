// Tipos del widget para las pruebas en TypeScript. El widget es JS puro (sin build).
import type { Part } from "@bot-gateway/core";

export interface ReplayTurn {
  role: "user" | "assistant";
  text: string;
}
export interface Recording {
  source: string;
  turns: ReplayTurn[];
}
export interface MockMemory {
  name?: string;
}

export const TAG: "bot-gateway-chat";
export const MAX_TEXT: number;
export const SOURCE_MOCK: string;
export const SOURCE_LIVE: string;

export function mockReply(text: string, memory: MockMemory): { parts: Part[]; memory: MockMemory };
export function parseRecording(data: unknown): Recording;

/**
 * En el navegador extiende `HTMLElement`. Aquí se declara sin la herencia porque el
 * tsconfig del monorepo no carga la librería DOM (solo Node).
 */
export class BotGatewayChat {
  readonly shadowRoot: unknown;
  readonly mode: "mock" | "replay" | "live";
  /** Se resuelve cuando el modo terminó de arrancar (replay cargado, live conectado). */
  ready: Promise<void>;
  send(text: string): Promise<void>;
  next(): boolean;
}
