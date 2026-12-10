/* A check's sheet changes land when its dice settle, or earlier if the sheet is about to switch */
let pending: (() => void) | null = null;

export function deferRollOutcome(apply: () => void): void {
  flushRollOutcome();
  pending = apply;
}

export function flushRollOutcome(): void {
  const run = pending;
  pending = null;
  run?.();
}
