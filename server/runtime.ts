import type { PaseoApi } from "@getpaseo/client";

/**
 * The plugin subprocess has one daemon connection, but it is only handed to hooks and RPC handlers.
 * Keep the latest one so the timer-driven poller can use it.
 */
let current: PaseoApi | null = null;

export function setPaseo(paseo: PaseoApi): void {
  current = paseo;
}

export function getPaseo(): PaseoApi | null {
  return current;
}
