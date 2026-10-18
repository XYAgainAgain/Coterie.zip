import type { Playbook } from '../data/types';

/* Exclusive Disciplines can never be purchased */
export const EXCLUSIVE_DISCIPLINES = new Set([
  'melpominee', 'daimonion', 'bardo', 'thin-blood-alchemy', 'psychotrophia', 'visceratika',
]);

/* Bardo and Daimonion scale in opposite directions on the Humanity track, so each
   Playbook's own one shuts the other out */
export const HUMANITY_RIVAL: Record<string, string> = { Osirian: 'daimonion', Baali: 'bardo' };

/* Osirians never Embrace and a Ghoul is still mortal, so neither can be a past bloodline */
export const FORMER_PLAYBOOK_EXCLUDED = new Set(['Ghoul', 'Osirian']);

export interface DisciplineOption {
  slug: string;
  exclusive: boolean;
  granted: boolean;
}

export interface DisciplineConfig {
  options: DisciplineOption[];
  minRequired: number;
  maxPicks: number;
  hint: string;
}

type PlaybookLike = Pick<Playbook, 'name' | 'disciplines' | 'category'>;

const slugify = (name: string) => name.toLowerCase().replace(/\s+/g, '-');

/* The Disciplines a brand-new Osirian may take its 1 pick from: the former Playbook's own options,
   less a "choose any" pool's other exclusives, Bardo (granted anyway), and the rival Daimonion */
export function formerDisciplinePool(former: PlaybookLike, allSlugs: string[]): string[] {
  return getDisciplineConfig(former, allSlugs).options
    .filter(o => (o.granted || !EXCLUSIVE_DISCIPLINES.has(o.slug)) && o.slug !== 'bardo' && o.slug !== HUMANITY_RIVAL.Osirian)
    .map(o => o.slug);
}

export function getDisciplineConfig(
  pb: PlaybookLike,
  allSlugs: string[],
  patronPlaybook?: PlaybookLike | null,
  formerPlaybook?: PlaybookLike | null,
): DisciplineConfig {
  const raw = pb.disciplines;

  /* Ghoul: resolve Disciplines from patron's Playbook */
  if (pb.name === 'Ghoul') {
    if (!patronPlaybook) {
      return { options: [], minRequired: 1, maxPicks: 1, hint: 'Select a patron first' };
    }
    const patronConfig = getDisciplineConfig(patronPlaybook, allSlugs);
    const patronSlugs = patronConfig.options.map(o => o.slug);
    return {
      options: patronSlugs.map(s => ({ slug: s, exclusive: false, granted: false })),
      minRequired: 1,
      maxPicks: 1,
      hint: `Choose 1 from your patron's Disciplines (${patronPlaybook.name})`,
    };
  }

  /* A brand-new Osirian: Bardo plus 1 from the former Playbook's pool. A side-grade passes
     no former Playbook and falls through, keeping its old Disciplines as they were. */
  if (pb.name === 'Osirian' && formerPlaybook) {
    return {
      options: [
        { slug: 'bardo', exclusive: true, granted: true },
        ...formerDisciplinePool(formerPlaybook, allSlugs).map(slug => ({ slug, exclusive: false, granted: false })),
      ],
      minRequired: 2,
      maxPicks: 2,
      hint: `Bardo is granted. Choose 1 from your former Playbook's Disciplines (${formerPlaybook.name}).`,
    };
  }

  /* Thin-Blood: exclusive Thin-Blood Alchemy, no creation picks needed */
  if (pb.name === 'Thin-Blood') {
    const tbaSlug = slugify('Thin-Blood Alchemy');
    return {
      options: [{ slug: tbaSlug, exclusive: true, granted: true }],
      minRequired: 0,
      maxPicks: 0,
      hint: 'Thin-Blood Alchemy is granted exclusively. Other Disciplines can be temporarily accessed through Vitae in play.',
    };
  }

  const linkedNames: string[] = [];
  for (const match of raw.matchAll(/\[([^\]]+)\]\([^)]+\)/g)) {
    linkedNames.push(match[1].replace(/\*\*/g, ''));
  }

  const exclusivePattern = /exclusive|only\s+you|unique/i;
  const hasExclusive = exclusivePattern.test(raw);

  const anyMatch = raw.match(/choose\s+any\s+(\d+)/i);
  if (anyMatch) {
    const count = parseInt(anyMatch[1], 10);
    return {
      options: allSlugs.filter(s => !EXCLUSIVE_DISCIPLINES.has(s)).map(s => ({ slug: s, exclusive: false, granted: false })),
      minRequired: count,
      maxPicks: count,
      hint: `Choose any ${count} Disciplines`,
    };
  }

  if (/granted|automatically\s+receive|exclusive\s+access/i.test(raw) && linkedNames.length >= 1) {
    const grantedSlug = slugify(linkedNames[0]);
    /* Only include linked names that are actual Discipline slugs (Osirian links to "Clan" page) */
    const discNames = linkedNames.filter(n => allSlugs.includes(slugify(n)));
    const options = discNames.map(n => ({
      slug: slugify(n),
      exclusive: hasExclusive && slugify(n) === grantedSlug,
      granted: slugify(n) === grantedSlug,
    }));
    const chooseMatch = raw.match(/choose\s+(\d+)/i);
    const nonGrantedOptions = discNames.filter(n => slugify(n) !== grantedSlug).length;
    const additionalPicks = nonGrantedOptions === 0 ? 0
      : chooseMatch ? parseInt(chooseMatch[1], 10) : 1;
    return {
      options,
      minRequired: 1 + additionalPicks,
      maxPicks: 1 + additionalPicks,
      hint: additionalPicks > 0
        ? `${linkedNames[0]} is granted. Choose ${additionalPicks} more.`
        : `${linkedNames[0]} is granted exclusively.`,
    };
  }

  const chooseMatch = raw.match(/choose\s+(\d+)/i);
  const count = chooseMatch ? parseInt(chooseMatch[1], 10) : 2;

  const options = linkedNames.map(n => ({
    slug: slugify(n),
    exclusive: false,
    granted: false,
  }));

  return {
    options: options.length > 0 ? options : allSlugs.map(s => ({ slug: s, exclusive: false, granted: false })),
    minRequired: count,
    maxPicks: count,
    hint: `Choose ${count} to start`,
  };
}
