import { signal, effect } from '@preact/signals';
import type { RollLogEntry } from './types';
import { character } from '../state/character';
import { activeCharacterId, activeCoterie, appendCoterieRoll } from '../state/persistence';
import { stDashboardActive, stState } from '../state/stState';
import { showToast } from '../state/toasts';

const MAX_LOG = 50;

/* Solo play only; a Coterie reads the shared list plus unsharedRolls. Newest-first. */
export const rollLog = signal<RollLogEntry[]>([]);

/* Own rolls the Coterie write dropped (offline, denied), shown in that Coterie's log on this device */
export const unsharedRolls = signal<{ coterieId: string; entry: RollLogEntry }[]>([]);
let warnedUnshared = false;

function readLS(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeLS(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* storage blocked */ }
}

export const rollLogCollapsed = signal(readLS('vamp-rolllog-collapsed') === 'true');
effect(() => { writeLS('vamp-rolllog-collapsed', String(rollLogCollapsed.value)); });

type RollInput = Omit<RollLogEntry, 'id' | 'who' | 'characterId' | 'ts'>;

export interface RollContext {
  isStRoll: boolean;
  who: string;
  characterId: string;
  coterieId: string | null;
  mode: 'public' | 'secret' | 'hidden';
}

/* Taken when the roll starts, so a sheet switched mid-animation can't claim it */
export function rollContext(): RollContext {
  const isStRoll = stDashboardActive.value;
  return {
    isStRoll,
    who: isStRoll ? 'Storyteller' : (character.value.name.trim() || 'Someone'),
    characterId: isStRoll ? '' : (activeCharacterId.value ?? ''),
    coterieId: activeCoterie.value,
    mode: isStRoll ? stState.value.stRollMode : 'public',
  };
}

/* Every roll path feeds this. On /st rolls go to the Storyteller and follow the ST's roll-visibility mode. */
export function recordRoll(input: RollInput, ctx: RollContext = rollContext()): void {
  const { isStRoll, coterieId, mode } = ctx;

  const entry: RollLogEntry = {
    ...input,
    id: crypto.randomUUID(),
    who: ctx.who,
    characterId: ctx.characterId,
    ts: Date.now(),
  };

  /* The ST saw the real result in the toast */
  if (isStRoll && mode === 'hidden') return;

  /* A data-free entry, so no player can read the true dice from the Coterie doc */
  if (isStRoll && mode === 'secret') {
    void appendCoterieRoll({
      id: entry.id, who: 'Storyteller', characterId: '', ts: entry.ts,
      kept: [], dropped: [], statName: '', statValue: 0, forwardMod: 0, ongoingMod: 0, total: 0,
      secret: true,
    }, coterieId);
    return;
  }

  /* Local stays empty in a Coterie, so its rolls can't leak into the solo view if the character leaves */
  if (!coterieId) {
    rollLog.value = [entry, ...rollLog.value].slice(0, MAX_LOG);
    return;
  }
  void appendCoterieRoll(entry, coterieId).then(shared => {
    if (shared) return;
    unsharedRolls.value = [{ coterieId, entry }, ...unsharedRolls.value].slice(0, MAX_LOG);
    if (warnedUnshared) return;
    warnedUnshared = true;
    showToast("Couldn't share that roll with your Coterie, so only you can see it in your Roll Log.", 'warning');
  });
}
