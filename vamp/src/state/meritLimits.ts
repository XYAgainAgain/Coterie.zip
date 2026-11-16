import type { CharacterState } from './character';
import type { GameData } from '../data/loader';

export function checkLimitEligibility(limit: string, char: CharacterState, data: GameData | null): boolean {
  if (limit === '—') return true;

  const reqAccess = limit.match(/^Requires\s+(.+?)\s+access$/i);
  if (reqAccess) {
    const disc = reqAccess[1].toLowerCase().replace(/\s+/g, '-');
    return char.unlockedDisciplines.some(d => d.toLowerCase().replace(/\s+/g, '-') === disc);
  }

  const bpLow = limit.match(/^BP\s+(\d+)\s+or\s+lower$/i);
  if (bpLow) return char.bp <= parseInt(bpLow[1]);
  const bpHigh = limit.match(/^BP\s+(\d+)(?:\s+or\s+higher|\+)$/i);
  if (bpHigh) return char.bp >= parseInt(bpHigh[1]);

  /* Names a Playbook or Predator Type */
  const unavail = limit.match(/^Unavailable to\s+(.+)$/i);
  if (unavail) {
    const targets = unavail[1].split(/(?:,\s*|\s+(?:and|&)\s+)/i)
      .map(s => s.replace(/\*/g, '').replace(/\s+Predator\s+Type$/i, '').trim());
    for (const t of targets) {
      if (t.toLowerCase() === char.playbook.toLowerCase()) return false;
      if (t.toLowerCase() === char.predatorType.toLowerCase()) return false;
      /* "Nosferatu with *Monstrous Visage* Bane": standard or variant, as clanBaneVariants says */
      const withBane = t.match(/^(.+?)\s+with\s+(?:the\s+)?(.+?)\s+(?:Variant\s+)?Bane$/i);
      if (withBane) {
        const pb = withBane[1].trim();
        const baneName = withBane[2].replace(/\*/g, '').trim().toLowerCase();
        if (pb.toLowerCase() === char.playbook.toLowerCase()) {
          const variantName = data?.optionalExtras?.clanBaneVariants
            .find(v => v.clan.toLowerCase() === pb.toLowerCase())?.baneName.toLowerCase();
          const hasNamedBane = baneName === variantName
            ? char.baneChoice === 'variant' || char.baneChoice === 'both'
            : char.baneChoice === 'standard' || char.baneChoice === 'both';
          if (hasNamedBane) return false;
        }
      }
      if (/incapable of the Embrace/i.test(t)) {
        if (['Ghoul', 'Thin-Blood', 'Osirian'].includes(char.playbook)) return false;
      }
    }
    return true;
  }

  const reqPT = limit.match(/^Requires\s+(.+?)\s+Predator\s+Type$/i);
  if (reqPT) {
    const pts = reqPT[1].split(/(?:,\s*|\s+or\s+)/i).map(s => s.replace(/\*/g, '').trim());
    return pts.some(p => p.toLowerCase() === char.predatorType.toLowerCase());
  }

  /* Plain Playbook names; asterisked item prereqs ("Requires *Dark Secret*") fall through to reqItem */
  const reqPB = limit.match(/^Requires\s+(.+)$/i);
  if (reqPB && !reqPB[1].includes('access') && !reqPB[1].includes('Predator') && !reqPB[1].startsWith('*')) {
    const pbs = reqPB[1].split(/(?:,\s*|\s+or\s+)/i).map(s => s.replace(/\*/g, '').trim());
    return pbs.some(p => p.toLowerCase() === char.playbook.toLowerCase());
  }

  /* The data pluralizes ("Only Ghouls") */
  const onlyMatch = limit.match(/^(.+?)\s+Only$/i) ?? limit.match(/^Only\s+(.+)$/i);
  if (onlyMatch) {
    const target = onlyMatch[1].replace(/\*/g, '').trim().toLowerCase();
    const pb = char.playbook.toLowerCase();
    return target === pb || target === pb + 's';
  }

  const cantHave = limit.match(/^Can'?t\s+have\s+\*?(.+?)\*?\s+(?:Merit|Flaw)$/i);
  if (cantHave) {
    const name = cantHave[1].trim();
    return !char.merits.some(m => m.name === name) && !char.flaws.some(f => f.name === name);
  }

  /* Another Merit, Flaw, or Folkloric Bane */
  const reqItem = limit.match(/^Requires\s+\*(.+?)\*(?:\s+Folkloric\s+Bane)?$/i);
  if (reqItem) {
    const name = reqItem[1].trim();
    return char.merits.some(m => m.name === name)
      || char.flaws.some(f => f.name === name)
      || char.folkloricBanes.some(b => b.baneName === name);
  }

  /* Combined rules like "BP 3+, unavailable to *Orbiter* Predator Type" */
  if (limit.includes(',')) {
    return limit.split(',').map(s => s.trim()).every(part => checkLimitEligibility(part, char, data));
  }

  return true;
}

export const CLAN_PLAYBOOKS = [
  'Banu Haqim', 'Brujah', 'Gangrel', 'Hecata', 'Lasombra', 'Malkavian',
  'The Ministry', 'Nosferatu', 'Ravnos', 'Salubri', 'Toreador', 'Tremere',
  'Tzimisce', 'Ventrue',
];

type SubSelectionDef = { options: string[] | ((char: CharacterState) => string[]) };

const SUB_SELECTIONS: Record<string, SubSelectionDef> = {
  'Fight or Flight': { options: ['Fight', 'Flight'] },
  'Peculiarly Off-Putting': { options: (char) => CLAN_PLAYBOOKS.filter(c => c !== char.playbook) },
  'Inherited Bane': { options: (char) => CLAN_PLAYBOOKS.filter(c => c !== char.playbook) },
  'Narrow Appetence': { options: ['Choleric', 'Melancholic', 'Sanguine', 'Phlegmatic'] },
  'Baneful Blood': { options: [...CLAN_PLAYBOOKS] },
};

export function getSubSelectionOptions(name: string, char: CharacterState): string[] | null {
  const def = SUB_SELECTIONS[name];
  if (!def) return null;
  return typeof def.options === 'function' ? def.options(char) : def.options;
}

/* A held Merit or Flaw is legal when its limit passes and any sub-selection is still on offer */
export function extraAllowed(
  kind: 'merit' | 'flaw', entry: { name: string; selection?: string }, char: CharacterState, data: GameData | null,
): boolean {
  const list: { name: string; limit: string }[] = (kind === 'merit' ? data?.optionalExtras?.merits : data?.optionalExtras?.flaws) ?? [];
  const limit = list.find(x => x.name === entry.name)?.limit;
  if (limit && !checkLimitEligibility(limit, char, data)) return false;
  const opts = entry.selection ? getSubSelectionOptions(entry.name, char) : null;
  return !opts || opts.includes(entry.selection!);
}
