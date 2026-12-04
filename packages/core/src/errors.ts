/**
 * Error que no se arregla reintentando (token de Discord vencido, fuera de la ventana
 * de 24 h de WhatsApp sin plantilla, destinatario inválido). La cola lo marca `dead`
 * al primer intento en vez de gastar los reintentos.
 */
export class PermanentError extends Error {
  readonly permanent = true;
  constructor(message: string) {
    super(message);
    this.name = "PermanentError";
  }
}

/** Por forma y no por `instanceof`: sirve aunque haya dos copias del paquete. */
export function isPermanent(err: unknown): boolean {
  return (
    typeof err === "object" && err !== null && (err as { permanent?: unknown }).permanent === true
  );
}
