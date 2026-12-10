import { signal, effect } from '@preact/signals';

export interface DiceEngineHandle {
  spawnFromSpinner(count?: number): Promise<void>;
  fixDieResults(desiredValues: number[]): void;
  fadeDiceOut(delayMs?: number, durationMs?: number): void;
  playRollAudio(diceCount: number): void;
  clearDice(): void;
  waitForSettle(): Promise<void>;
  handleResize(w: number, h: number): void;
  setSpinnerAnchorX(cssX: number | null): void;
  getSpinnerScreenPosition(): { x: number; y: number } | null;
  dispose(): void;
}

export const diceEngine = signal<DiceEngineHandle | null>(null);
/* True from overlay mount until the engine goes live or fails */
export const diceEngineLoading = signal(false);

/* A roll made while the engine is still loading waits for it rather than skipping the dice */
export function readyDiceEngine(timeoutMs = 5000): Promise<DiceEngineHandle | null> {
  if (diceEngine.value || !diceEngineLoading.value) return Promise.resolve(diceEngine.value);
  return new Promise(resolve => {
    let done = false;
    let stop = () => {};
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stop();
      resolve(diceEngine.value);
    };
    const timer = setTimeout(finish, timeoutMs);
    stop = effect(() => { if (diceEngine.value || !diceEngineLoading.value) finish(); });
  });
}
