/* Personal clocks only (the Masquerade Clock lives on the rail); Firebase-free so it's unit-testable */
import type { Clock } from '../../../state/character';

export interface ClocksRosterEntry {
  characterId: string;
  name: string;
  consented: boolean;
  clocks: Clock[];
}

export interface ClocksSource {
  roster: ClocksRosterEntry[];
}

export interface MemberClocks {
  characterId: string;
  name: string;
  clocks: Clock[];
}

export interface CanvasClocks {
  members: MemberClocks[];
  totalPersonal: number;
}

export function clocksForCanvas(src: ClocksSource): CanvasClocks {
  const members = src.roster
    .filter(e => e.consented && e.clocks.length > 0)
    .map(e => ({ characterId: e.characterId, name: e.name, clocks: e.clocks }));
  const totalPersonal = members.reduce((n, m) => n + m.clocks.length, 0);
  return { members, totalPersonal };
}
