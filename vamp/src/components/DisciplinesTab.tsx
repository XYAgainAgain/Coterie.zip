import { useSignal, useSignalEffect } from '@preact/signals';
import {
  accessibleDisciplineData, getPowerStatus, getProjectPowerStatus, gameData, currentPlaybook,
  currentPredatorType, effectiveDisciplineBP, isExclusiveDiscipline,
  disciplineAccessCost, powerXPCost, startingDisciplineSlugs, projectPowerBudget,
  type ProjectPowerWithStatus,
} from '../state/derived';
import {
  character, updateCharacter, learnPower,
  learnProjectPower, unlearnProjectPower, type CharacterState,
} from '../state/character';
import {
  buyDisciplineAccess, buyPower, disciplineRemoveBlocker, removeDiscipline, refundBlocker,
} from '../state/purchases';
import { showToast } from '../state/toasts';
import { confirmSpend, confirmRefund } from './confirmSpend';
import { creationMode, creationStep } from '../state/creation';
import { editMode, disciplineBuyMode, enterDisciplineBuyMode, exitDisciplineBuyMode } from '../state/ui';
import { PowerCard, onActivateKey, type PowerBuyInfo } from './PowerCard';
import { renderGameMarkdown } from '../data/transforms';
import type { Discipline, ProjectPower, Playbook, PredatorType } from '../data/types';
import type { GameData } from '../data/loader';

/* All rendered markdown is from Coterie's verified JSON parsers (trusted content) */

/* A leading The/A/An is skipped so Powers file the same way the site's pipeline sorts them. */
const sortName = (name: string) => name.replace(/^(?:the|an?)\s+/i, '');
const byPowerName = (a: string, b: string) => sortName(a).localeCompare(sortName(b));

async function confirmBuyPower(powerName: string, level: number, disciplineSlug: string, immediate: boolean) {
  const action = <>learn <strong><em>{powerName}</em></strong></>;
  if (await confirmSpend(powerXPCost(level, disciplineSlug), action, !immediate)) {
    buyPower(powerName, level, disciplineSlug, immediate);
  }
}

function DisciplineSection({ discipline, creationToggle, maxFreePowers, hasOverlapBonus, buyMode, onRemove }: {
  discipline: Discipline;
  creationToggle?: { selected: boolean; granted: boolean; bought?: boolean; disabled: boolean; onToggle: () => void };
  maxFreePowers?: number;
  hasOverlapBonus?: boolean;
  buyMode?: {
    onBuyPower: (powerName: string, level: number, disciplineSlug: string) => void;
    onAddPower?: (powerName: string) => void;
  };
  onRemove?: { canRemove: boolean; handler: () => void };
}) {
  const isCreation = !!creationToggle;
  const isBuying = !!buyMode;
  const isSelected = creationToggle?.selected ?? false;
  const expanded = useSignal(isCreation || isBuying);
  const showAvailable = useSignal((isCreation && isSelected) || isBuying);
  const showLocked = useSignal(false);

  /* Project Powers: pickable for a selected/granted discipline in creation,
     freely add/removable in edit/buy mode, read-only in play. */
  const ppMode: 'play' | 'creation' | 'edit' | null =
    isCreation ? (isSelected ? 'creation' : null)
    : isBuying ? 'edit'
    : 'play';

  const powers = discipline.powers
    .map(p => getPowerStatus(p, discipline.slug))
    .sort((a, b) => (a.power.level - b.power.level) || byPowerName(a.power.name, b.power.name));
  const known = powers.filter(p => p.status === 'known');
  const pending = powers.filter(p => p.status === 'pending');
  const available = powers.filter(p => p.status === 'available');
  const locked = powers.filter(p => p.status === 'locked');
  /* Powers bought with XP don't use the free creation picks; they refund from Advancement */
  const boughtPowers = new Set(character.value.purchases.flatMap(p => (p.type === 'discipline-power' ? [p.powerName] : [])));
  const freeKnown = known.filter(k => !boughtPowers.has(k.power.name));
  const atPickLimit = isCreation && maxFreePowers != null && freeKnown.length >= maxFreePowers;

  const toggleExpanded = () => { expanded.value = !expanded.value; };

  /* Per-level pick tracking: 1 Power per accessible level, overlap bonus allows 1 extra at any level */
  const filledLevels = new Map<number, number>();
  for (const k of freeKnown) {
    filledLevels.set(k.power.level, (filledLevels.get(k.power.level) ?? 0) + 1);
  }
  const overlapBonusUsed = hasOverlapBonus
    ? [...filledLevels.values()].some(count => count > 1)
    : true;

  function isLevelFull(level: number): boolean {
    if (!isCreation) return false;
    const count = filledLevels.get(level) ?? 0;
    if (count === 0) return false;
    if (count >= 2) return true;
    if (hasOverlapBonus && !overlapBonusUsed) return false;
    return true;
  }

  return (
    <div class={`vamp-disc ${isSelected ? 'vamp-disc--selected' : ''}`}>
      <div class="vamp-disc__header" onClick={toggleExpanded}>
        <span class={`vamp-disc__bat ${expanded.value ? 'vamp-disc__bat--open' : ''}`} />
        <span class="vamp-disc__name" role="button" tabIndex={0} aria-expanded={expanded.value}
          onKeyDown={onActivateKey(toggleExpanded)}>{discipline.name}</span>
        {creationToggle ? (
          creationToggle.granted || creationToggle.bought ? (
            <span class="vamp-disc__badge vamp-disc__badge--granted">{creationToggle.granted ? 'Granted' : 'Bought'}</span>
          ) : (
            <button
              class={`vamp-btn vamp-btn--sm ${isSelected ? 'vamp-btn--unselect' : 'vamp-btn--select'}`}
              disabled={creationToggle.disabled}
              aria-label={`${isSelected ? 'Unselect' : 'Select'} ${discipline.name}`}
              onClick={(e) => {
                e.stopPropagation();
                creationToggle.onToggle();
                if (!isSelected) { expanded.value = true; showAvailable.value = true; }
              }}
            >
              {isSelected ? 'Unselect' : 'Select'}
            </button>
          )
        ) : (
          <>
            <span class="vamp-disc__count">{known.length}/{powers.length}</span>
            {onRemove && (
              <button
                class="vamp-btn vamp-btn--sm vamp-btn--unselect"
                disabled={!onRemove.canRemove}
                title={onRemove.canRemove ? 'Remove this Discipline' : 'Remove all Powers first'}
                aria-label={`Remove ${discipline.name}`}
                onClick={(e) => { e.stopPropagation(); onRemove.handler(); }}
              >
                Remove
              </button>
            )}
          </>
        )}
      </div>

      {expanded.value && (
        <div class="vamp-disc__body">
          {isCreation && discipline.intro && (
            <div class="vamp-disc__intro"
              dangerouslySetInnerHTML={{ __html: renderGameMarkdown(discipline.intro) }}
            />
          )}

          {discipline.perk && (
            isCreation ? (
              <div class="vamp-disc__perk-full">
                <div class="vamp-disc__perk-label">Perk: <strong>{discipline.perk.name}</strong></div>
                <div class="vamp-disc__perk-body"
                  dangerouslySetInnerHTML={{ __html: renderGameMarkdown(discipline.perk.body) }}
                />
              </div>
            ) : (
              <div class="vamp-disc__perk-ref">
                Perk: <strong>{discipline.perk.name}</strong>
                <span class="vamp-disc__perk-note"> (see Vitals tab)</span>
              </div>
            )
          )}

          {known.length > 0 && (
            <div class="vamp-disc__group">
              <div class="vamp-disc__group-label">Known</div>
              {known.map(entry => {
                const knownBuyInfo: PowerBuyInfo | undefined = buyMode ? {
                  cost: powerXPCost(entry.power.level, discipline.slug),
                  onBuy: buyMode.onBuyPower,
                  onAdd: buyMode.onAddPower,
                  disciplineSlug: discipline.slug,
                } : undefined;
                return (
                  <PowerCard key={entry.power.name} entry={entry} buyInfo={knownBuyInfo} creationPick={isCreation} />
                );
              })}
            </div>
          )}

          {pending.length > 0 && (
            <div class="vamp-disc__group vamp-disc__group--pending">
              <div class="vamp-disc__group-label">Available After Resting</div>
              {pending.map(entry => (
                <PowerCard key={entry.power.name} entry={entry} />
              ))}
            </div>
          )}

          {available.length > 0 && (
            <div class="vamp-disc__group">
              <button
                class="vamp-disc__group-toggle"
                aria-expanded={showAvailable.value}
                onClick={() => { showAvailable.value = !showAvailable.value; }}
              >
                <span class={`vamp-disc__bat vamp-disc__bat--sm ${showAvailable.value ? 'vamp-disc__bat--open' : ''}`} />
                Available ({available.length})
              </button>
              {showAvailable.value && available.map(entry => {
                const pbi: PowerBuyInfo | undefined = buyMode ? {
                  cost: powerXPCost(entry.power.level, discipline.slug),
                  onBuy: buyMode.onBuyPower,
                  onAdd: buyMode.onAddPower,
                  disciplineSlug: discipline.slug,
                } : undefined;
                return (
                  <PowerCard
                    key={entry.power.name}
                    entry={entry}
                    atPickLimit={atPickLimit || isLevelFull(entry.power.level)}
                    buyInfo={pbi}
                    creationPick={isCreation}
                  />
                );
              })}
            </div>
          )}

          {isCreation && maxFreePowers != null && (
            <div class={`vamp-disc__pick-count ${atPickLimit ? 'vamp-disc__pick-count--full' : ''}`}>
              {freeKnown.length}/{maxFreePowers} free Powers selected
            </div>
          )}

          {locked.length > 0 && (
            <div class="vamp-disc__group">
              <button
                class="vamp-disc__group-toggle vamp-disc__group-toggle--locked"
                aria-expanded={showLocked.value}
                onClick={() => { showLocked.value = !showLocked.value; }}
              >
                <span class={`vamp-disc__bat vamp-disc__bat--sm ${showLocked.value ? 'vamp-disc__bat--open' : ''}`} />
                Locked ({locked.length})
              </button>
              {showLocked.value && locked.map(entry => (
                <PowerCard key={entry.power.name} entry={entry} />
              ))}
            </div>
          )}

          {ppMode && (
            <ProjectPowerSection
              projectPowers={discipline.projectPowers ?? []}
              disciplineName={discipline.name}
              mode={ppMode}
              budget={creationToggle?.bought ? 0 : projectPowerBudget(discipline, character.value.knownPowers, effectiveDisciplineBP.value)}
            />
          )}
        </div>
      )}
    </div>
  );
}

const PROJECT_POWER_LABELS: Record<string, string> = {
  ritual: 'Rituals',
  ceremony: 'Ceremonies',
  sacrament: 'Sacraments',
  formula: 'Formulae',
};

type PPAction = { label: string; variant: string; disabled?: boolean; onClick: () => void };

function groupByLevel(entries: ProjectPowerWithStatus[]): [number, ProjectPowerWithStatus[]][] {
  const m = new Map<number, ProjectPowerWithStatus[]>();
  for (const e of entries) {
    const arr = m.get(e.pp.level) ?? [];
    arr.push(e);
    m.set(e.pp.level, arr);
  }
  for (const arr of m.values()) arr.sort((a, b) => byPowerName(a.pp.name, b.pp.name));
  return [...m.entries()].sort((a, b) => a[0] - b[0]);
}

/* Collapsed by default: long Rituals/Ceremonies lists overwhelm players otherwise. */
function PPLevelGroup({ level, entries, action }: {
  level: number;
  entries: ProjectPowerWithStatus[];
  action?: (e: ProjectPowerWithStatus) => PPAction | undefined;
}) {
  const open = useSignal(false);
  return (
    <div class="vamp-disc__pp-level">
      <button class="vamp-disc__group-toggle" aria-expanded={open.value} onClick={() => { open.value = !open.value; }}>
        <span class={`vamp-disc__bat vamp-disc__bat--sm ${open.value ? 'vamp-disc__bat--open' : ''}`} />
        Level {level} ({entries.length})
      </button>
      {open.value && entries.map(entry => (
        <ProjectPowerCard key={entry.pp.name} entry={entry} action={action?.(entry)} />
      ))}
    </div>
  );
}

function ProjectPowerSection({ projectPowers, disciplineName, mode, budget }: {
  projectPowers: ProjectPower[];
  disciplineName: string;
  mode: 'play' | 'creation' | 'edit';
  budget?: number;
}) {
  const showAvailable = useSignal(mode !== 'play');
  const showLocked = useSignal(false);
  if (!projectPowers.length) return null;

  const type = projectPowers[0].type;
  const plural = PROJECT_POWER_LABELS[type] ?? 'Project Powers';

  const statuses = projectPowers.map(getProjectPowerStatus);
  const known = statuses.filter(s => s.status === 'known');
  const available = statuses.filter(s => s.status === 'available');
  const locked = statuses.filter(s => s.status === 'locked');

  const atBudget = mode === 'creation' && budget != null && known.length >= budget;

  function removeAction(entry: ProjectPowerWithStatus) {
    if (mode === 'play') return undefined;
    return {
      label: mode === 'creation' ? 'Unselect' : 'Remove',
      variant: 'vamp-btn--unselect',
      onClick: () => unlearnProjectPower(entry.pp.name),
    };
  }

  function addAction(entry: ProjectPowerWithStatus) {
    if (mode === 'play') return undefined;
    return {
      label: mode === 'creation' ? 'Select' : 'Add',
      variant: 'vamp-btn--select',
      disabled: atBudget,
      onClick: () => learnProjectPower(entry.pp.name),
    };
  }

  return (
    <>
      <div class="vamp-disc__pp-divider" />
      <div class="vamp-disc__group-label vamp-disc__group-label--pp">{disciplineName} {plural}</div>

      {known.length > 0 && (
        <div class="vamp-disc__group">
          <div class="vamp-disc__group-label">Known</div>
          {known.map(entry => (
            <ProjectPowerCard key={entry.pp.name} entry={entry} action={removeAction(entry)} />
          ))}
        </div>
      )}

      {mode === 'creation' && budget != null && (
        <div class={`vamp-disc__pick-count ${atBudget ? 'vamp-disc__pick-count--full' : ''}`}>
          {known.length}/{budget} free {plural} selected
        </div>
      )}

      {available.length > 0 && (
        <div class="vamp-disc__group">
          <button
            class="vamp-disc__group-toggle"
            aria-expanded={showAvailable.value}
            onClick={() => { showAvailable.value = !showAvailable.value; }}
          >
            <span class={`vamp-disc__bat vamp-disc__bat--sm ${showAvailable.value ? 'vamp-disc__bat--open' : ''}`} />
            Available ({available.length})
          </button>
          {showAvailable.value && groupByLevel(available).map(([level, entries]) => (
            <PPLevelGroup key={level} level={level} entries={entries} action={addAction} />
          ))}
        </div>
      )}

      {locked.length > 0 && (
        <div class="vamp-disc__group">
          <button
            class="vamp-disc__group-toggle vamp-disc__group-toggle--locked"
            aria-expanded={showLocked.value}
            onClick={() => { showLocked.value = !showLocked.value; }}
          >
            <span class={`vamp-disc__bat vamp-disc__bat--sm ${showLocked.value ? 'vamp-disc__bat--open' : ''}`} />
            Locked ({locked.length})
          </button>
          {showLocked.value && groupByLevel(locked).map(([level, entries]) => (
            <PPLevelGroup key={level} level={level} entries={entries} />
          ))}
        </div>
      )}
    </>
  );
}

function ProjectPowerCard({ entry, action }: {
  entry: ProjectPowerWithStatus;
  action?: { label: string; variant: string; disabled?: boolean; onClick: () => void };
}) {
  const { pp, status, lockReason } = entry;
  const expanded = useSignal(false);
  const toggleExpanded = () => { expanded.value = !expanded.value; };
  return (
    <div class={`vamp-power vamp-power--pp vamp-power--${status}`}>
      <div class="vamp-power__header" onClick={toggleExpanded}>
        <span
          class="vamp-power__level"
          style={`background: var(--v-lvl-${Math.max(1, Math.min(pp.level, 5))})`}
        >
          {pp.level}
        </span>
        <span class="vamp-power__name" role="button" tabIndex={0} aria-expanded={expanded.value}
          onKeyDown={onActivateKey(toggleExpanded)}>{pp.name}</span>
        {pp.tags.map(tag => (
          <span class="vamp-power__tag" key={tag}>{tag.charAt(0) + tag.slice(1).toLowerCase()}</span>
        ))}
        {status === 'locked' && lockReason && (
          <span class="vamp-power__lock" title={lockReason} role="img" aria-label={lockReason} />
        )}
        {action && (
          <button
            class={`vamp-btn vamp-btn--sm ${action.variant}`}
            disabled={action.disabled}
            aria-label={`${action.label} ${pp.name}`}
            onClick={(e) => { e.stopPropagation(); action.onClick(); }}
          >
            {action.label}
          </button>
        )}
        <span class={`vamp-disc__bat vamp-disc__bat--sm ${expanded.value ? 'vamp-disc__bat--open' : ''}`} />
      </div>
      {expanded.value && (
        <div class="vamp-power__body"
          dangerouslySetInnerHTML={{ __html: renderGameMarkdown(pp.body) }}
        />
      )}
    </div>
  );
}

interface DisciplineOption {
  slug: string;
  exclusive: boolean;
  granted: boolean;
}

interface DisciplineConfig {
  options: DisciplineOption[];
  minRequired: number;
  maxPicks: number;
  hint: string;
}

function getDisciplineConfig(
  pb: { name: string; disciplines: string; category: 'clan' | 'clanless' },
  allSlugs: string[],
  patronPlaybook?: { name: string; disciplines: string; category: 'clan' | 'clanless' } | null,
): DisciplineConfig {
  const raw = pb.disciplines;
  const slugify = (name: string) => name.toLowerCase().replace(/\s+/g, '-');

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
      options: allSlugs.map(s => ({ slug: s, exclusive: false, granted: false })),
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

function creationGrants(data: GameData | null, pb: Playbook | null, pt: PredatorType | null, char: CharacterState) {
  if (!data || !pb) return null;
  const allSlugs = data.disciplines.map(d => d.slug);

  /* Resolve Ghoul patron's Playbook for Discipline lookup */
  let patronPb: Playbook | null = null;
  if (pb.name === 'Ghoul' && char.ghoulPatron?.bloodline) {
    patronPb = data.playbooks.find(p => p.name === char.ghoulPatron!.bloodline) ?? null;
  }
  if (pb.name === 'Ghoul' && !patronPb) return null;

  const config = getDisciplineConfig(pb, allSlugs, patronPb);
  const grantedSlugs = config.options.filter(o => o.granted).map(o => o.slug);

  /* Resolve Predator Type discipline (Ghouls don't get one) */
  let ptSlug: string | null = null;
  let ptOverlaps = false;
  if (pt && pb.name !== 'Ghoul') {
    const ptDisc = data.disciplines.find(
      d => d.name.toLowerCase() === pt.discipline.toLowerCase()
    );
    if (ptDisc) {
      ptSlug = ptDisc.slug;
      ptOverlaps = config.options.some(o => o.slug === ptSlug);
    }
  }

  /* Combine granted slugs: Playbook granted + PT granted (if not overlapping) */
  const allGranted = [...grantedSlugs];
  if (ptSlug && !ptOverlaps) allGranted.push(ptSlug);
  return { config, grantedSlugs, ptSlug, ptOverlaps, allGranted };
}

function CreationDisciplineList() {
  /* Auto-include granted Disciplines after render; writing the character during render re-renders mid-pass */
  useSignalEffect(() => {
    const g = creationGrants(gameData.value, currentPlaybook.value, currentPredatorType.value, character.value);
    const selected = character.value.unlockedDisciplines;
    if (g && !g.allGranted.every(s => selected.includes(s))) {
      updateCharacter({ unlockedDisciplines: [...new Set([...g.allGranted, ...selected])] });
    }
  });

  const data = gameData.value;
  const pb = currentPlaybook.value;
  const pt = currentPredatorType.value;
  const char = character.value;
  if (!data || !pb) return <div class="vamp-placeholder">Select a Playbook first</div>;

  const grants = creationGrants(data, pb, pt, char);
  if (!grants) {
    return (
      <div class="vamp-disc-list">
        <div class="vamp-disc-creation__hint">
          Choose a patron bloodline first (in the Playbook step) to see available Disciplines.
        </div>
      </div>
    );
  }
  const { config, grantedSlugs, ptSlug, ptOverlaps, allGranted } = grants;
  const selected = char.unlockedDisciplines;

  /* Free picks beyond the granted ones. XP-bought access spends none and only leaves via its refund. */
  const bought = new Set(char.purchases.flatMap(p => (p.type === 'discipline-access' ? [p.slug] : [])));
  const optionSlugs = new Set(config.options.map(o => o.slug));
  const userPickCap = Math.max(0, config.maxPicks - grantedSlugs.length);
  const userPickCount = selected.filter(s => !allGranted.includes(s) && !bought.has(s) && optionSlugs.has(s)).length;

  /* Build the full options list: Playbook options + PT discipline if it doesn't overlap */
  const displayOptions = [...config.options];
  if (ptSlug && !ptOverlaps && !displayOptions.some(o => o.slug === ptSlug)) {
    displayOptions.push({ slug: ptSlug, exclusive: false, granted: true });
  }

  function toggle(slug: string) {
    if (allGranted.includes(slug) || bought.has(slug)) return;
    const current = [...selected];
    const idx = current.indexOf(slug);
    if (idx >= 0) {
      current.splice(idx, 1);
    } else {
      if (userPickCount >= userPickCap) return;
      current.push(slug);
    }
    /* Drop only the deselected Discipline's picks; keep selections for Disciplines that survive. */
    const keptSlugs = new Set([...current, ...allGranted]);
    const keptDiscs = data!.disciplines.filter(d => keptSlugs.has(d.slug));
    const powerNames = new Set(keptDiscs.flatMap(d => d.powers.map(p => p.name)));
    const ppNames = new Set(keptDiscs.flatMap(d => (d.projectPowers ?? []).map(p => p.name)));
    updateCharacter({
      unlockedDisciplines: current,
      knownPowers: character.value.knownPowers.filter(n => powerNames.has(n)),
      knownProjectPowers: character.value.knownProjectPowers.filter(n => ppNames.has(n)),
    });
  }

  return (
    <div class="vamp-disc-list">
      <div class="vamp-disc-creation__hint">{config.hint}</div>
      {ptSlug && !ptOverlaps && (
        <div class="vamp-disc-creation__hint">
          Your Predator Type also grants free access to {pt!.discipline}. It appears below as granted.
        </div>
      )}
      {ptSlug && ptOverlaps && (
        <div class="vamp-disc-creation__hint">
          Your Predator Type's Discipline ({pt!.discipline}) overlaps with your starting options. Pick an extra free Power of any level you can access!
        </div>
      )}
      {displayOptions.map(opt => {
        const disc = data.disciplines.find(d => d.slug === opt.slug);
        if (!disc) return null;
        const isGranted = allGranted.includes(opt.slug);
        const isSelected = selected.includes(opt.slug);
        const atMax = userPickCount >= userPickCap && !isSelected && !isGranted;
        const discBP = effectiveDisciplineBP.value;
        const overlapBonus = ptSlug === opt.slug && ptOverlaps;
        const freePowers = bought.has(opt.slug) ? 0 : discBP + (overlapBonus ? 1 : 0);

        return (
          <DisciplineSection
            key={disc.slug}
            discipline={disc}
            maxFreePowers={freePowers}
            hasOverlapBonus={overlapBonus}
            creationToggle={{
              selected: isSelected || isGranted,
              granted: isGranted,
              bought: bought.has(opt.slug),
              disabled: atMax,
              onToggle: () => toggle(opt.slug),
            }}
          />
        );
      })}
      <div class="vamp-disc-creation__count">
        {userPickCount}/{Math.max(0, config.minRequired - grantedSlugs.length)} selected
      </div>
    </div>
  );
}

function BuyModeDisciplineList() {
  const data = gameData.value;
  const char = character.value;
  if (!data) return null;

  const allDisciplines = data.disciplines;
  const unlocked = new Set(char.unlockedDisciplines);
  const pendingAccess = new Set(
    char.pendingUpgrades.filter(u => u.type === 'discipline-access' && u.slug).map(u => u.slug!),
  );

  async function handleBuyAccess(disc: Discipline) {
    const immediate = creationMode.value;
    if (await confirmSpend(disciplineAccessCost(disc.slug), <>unlock {disc.name}</>, !immediate)) {
      buyDisciplineAccess(disc.slug, immediate);
    }
  }

  function handleBuyPower(powerName: string, level: number, disciplineSlug: string) {
    void confirmBuyPower(powerName, level, disciplineSlug, creationMode.value);
  }

  return (
    <div class="vamp-disc-list">
      <div class="vamp-disc-buy__header">
        <span>Discipline Access</span>
        <button class="vamp-btn vamp-btn--sm vamp-btn--done" onClick={exitDisciplineBuyMode}>Done Shopping</button>
      </div>
      {allDisciplines.map(disc => {
        if (isExclusiveDiscipline(disc.slug)) return null;

        const isUnlocked = unlocked.has(disc.slug);
        const cost = disciplineAccessCost(disc.slug);
        const isStarting = startingDisciplineSlugs.value.has(disc.slug);
        const isPending = pendingAccess.has(disc.slug);

        if (isUnlocked) {
          return (
            <DisciplineSection
              key={disc.slug}
              discipline={disc}
              buyMode={{ onBuyPower: handleBuyPower, onAddPower: (name) => learnPower(name) }}
            />
          );
        }

        return (
          <div key={disc.slug} class="vamp-disc">
            <div class="vamp-disc__header">
              <span class="vamp-disc__bat" />
              <span class="vamp-disc__name">{disc.name}</span>
              <button
                class="vamp-btn vamp-btn--sm vamp-btn--buy"
                disabled={isPending || char.xp < cost}
                onClick={() => void handleBuyAccess(disc)}
              >
                {isPending ? 'Pending' : `${cost} XP${isStarting ? '' : ' (non-starting)'}`}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function DisciplinesTab() {
  const creating = creationMode.value && creationStep.value === 'disciplines';
  const buying = disciplineBuyMode.value;

  if (creating) return <CreationDisciplineList />;
  if (buying) return <BuyModeDisciplineList />;

  const disciplines = accessibleDisciplineData.value;

  if (disciplines.length === 0) {
    return <div class="vamp-placeholder">No Disciplines available</div>;
  }

  const isEdit = editMode.value;

  function handleEditBuyPower(powerName: string, level: number, disciplineSlug: string) {
    void confirmBuyPower(powerName, level, disciplineSlug, false);
  }

  function handleEditAddPower(powerName: string) {
    learnPower(powerName);
  }

  /* An access bought tonight asks before refunding, as a bought Power's Remove does */
  async function handleRemoveDiscipline(slug: string) {
    const bought = character.value.purchases.find(p => p.type === 'discipline-access' && p.slug === slug);
    if (bought) {
      const blocker = refundBlocker(character.value, bought, gameData.value, creationMode.value);
      if (blocker) { showToast(blocker, 'warning'); return; }
      if (!(await confirmRefund(bought.xpCost))) return;
    }
    const blocker = removeDiscipline(slug);
    if (blocker) showToast(blocker, 'warning');
  }

  return (
    <div class="vamp-disc-list">
      {isEdit && (
        <div class="vamp-disc-buy__header">
          <span>Your Disciplines</span>
          <button class="vamp-btn vamp-btn--sm vamp-btn--buy" onClick={enterDisciplineBuyMode}>
            Unlock Access
          </button>
        </div>
      )}
      {disciplines.map(d => {
        const isStarting = startingDisciplineSlugs.value.has(d.slug);

        return (
          <DisciplineSection
            key={d.slug}
            discipline={d}
            buyMode={isEdit ? {
              onBuyPower: handleEditBuyPower,
              onAddPower: handleEditAddPower,
            } : undefined}
            onRemove={isEdit && !isStarting ? {
              canRemove: !disciplineRemoveBlocker(character.value, d.slug, gameData.value),
              handler: () => void handleRemoveDiscipline(d.slug),
            } : undefined}
          />
        );
      })}
    </div>
  );
}
