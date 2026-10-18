/* Rendered markdown comes from Coterie's verified JSON parsers (trusted content) */

import { useSignal } from '@preact/signals';
import { renderGameMarkdown, resolveSnippetTokens, type SnippetContext } from '../data/transforms';
import { learnPower, unlearnPower, removePendingUpgrade, character } from '../state/character';
import { refundPurchase, refundBlocker } from '../state/purchases';
import { showToast } from '../state/toasts';
import { confirmRefund } from './confirmSpend';
import { creationMode } from '../state/creation';
import { editMode } from '../state/ui';
import { getSnippet, maxHP, gameData, overBudgetProjectPowers, effectiveDisciplineBP } from '../state/derived';
import type { PowerWithStatus } from '../state/derived';

export interface PowerBuyInfo {
  cost: number;
  onBuy: (powerName: string, level: number, disciplineSlug: string) => void;
  onAdd?: (powerName: string) => void;
  disciplineSlug: string;
}

/* Enter/Space on a role="button" element. Headers holding action buttons put the role on the
   name instead, since a button can't contain other buttons. */
export function onActivateKey(fn: () => void) {
  return (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    fn();
  };
}

const LEVEL_VARS = [
  '',
  'var(--v-lvl-1)',
  'var(--v-lvl-2)',
  'var(--v-lvl-3)',
  'var(--v-lvl-4)',
  'var(--v-lvl-5)',
];

/* creationPick: the card sits in the creation Disciplines step, where free picks toggle */
export function PowerCard({ entry, atPickLimit, buyInfo, creationPick }: {
  entry: PowerWithStatus;
  atPickLimit?: boolean;
  buyInfo?: PowerBuyInfo;
  creationPick?: boolean;
}) {
  const { power, status, lockReason } = entry;
  const isKnown = status === 'known';
  const isPending = status === 'pending';
  const isDormant = isKnown && !!lockReason;
  const isEditing = editMode.value || creationMode.value;
  const rawSnippet = isKnown && !isEditing ? getSnippet('powers', power.name) : null;
  const char = character.value;
  const snippet = rawSnippet ? resolveSnippetTokens(rawSnippet, {
    blood: char.stats.Blood, shadow: char.stats.Shadow, resolve: char.stats.Resolve,
    wits: char.stats.Wits, demeanor: char.stats.Demeanor,
    bp: char.bp, humanity: char.humanity, maxHp: maxHP.value,
    patronBp: char.ghoulPatron?.bp ?? 0,
  }) : null;
  const expanded = useSignal(isKnown && !snippet);
  const isBought = char.purchases.some(p => p.type === 'discipline-power' && p.powerName === power.name);
  const canToggle = !!creationPick && !buyInfo && !isBought && (isKnown || (status === 'available' && !atPickLimit));
  const canBuy = buyInfo && status === 'available' && character.value.xp >= buyInfo.cost;

  function handleToggle(e: Event) {
    e.stopPropagation();
    if (isKnown) {
      /* Dropping a Ritual-budget Power (Natural Ritualist) can't strand Rituals already picked */
      const data = gameData.value;
      const cur = character.value;
      const over = data && overBudgetProjectPowers(data.disciplines, cur.knownProjectPowers,
        cur.knownPowers.filter(n => n !== power.name), effectiveDisciplineBP.value);
      if (over && !overBudgetProjectPowers(data.disciplines, cur.knownProjectPowers, cur.knownPowers, effectiveDisciplineBP.value)) {
        showToast(`Unselect one of your ${over.name} picks first.`, 'warning');
        return;
      }
      unlearnPower(power.name);
    } else {
      learnPower(power.name);
      expanded.value = true;
    }
  }

  /* A Power bought tonight refunds its XP; anything else just leaves the sheet */
  async function handleRemove(e: Event) {
    e.stopPropagation();
    const bought = character.value.purchases.find(p => p.type === 'discipline-power' && p.powerName === power.name);
    if (bought) {
      const blocker = refundBlocker(character.value, bought, gameData.value, creationMode.value);
      if (blocker) showToast(blocker, 'warning');
      else if (await confirmRefund(bought.xpCost)) refundPurchase(bought.id);
      return;
    }
    const pending = character.value.pendingUpgrades.find(
      u => u.type === 'discipline-power' && u.powerName === power.name,
    );
    if (pending) removePendingUpgrade(pending.id);
    unlearnPower(power.name);
  }

  function handleBuy(e: Event) {
    e.stopPropagation();
    /* No expand here: the buy may be cancelled, and a bought card remounts in its new group */
    if (buyInfo && canBuy) buyInfo.onBuy(power.name, power.level, buyInfo.disciplineSlug);
  }

  return (
    <div class={`vamp-power vamp-power--${status}${isDormant ? ' vamp-power--dormant' : ''}`}>
      <div class="vamp-power__header" onClick={() => { expanded.value = !expanded.value; }}>
        <span
          class="vamp-power__level"
          style={`background: ${LEVEL_VARS[Math.max(1, Math.min(5, power.level))]}`}
        >
          {power.level}
        </span>
        <span
          class="vamp-power__name"
          role="button"
          tabIndex={0}
          aria-expanded={expanded.value}
          onKeyDown={onActivateKey(() => { expanded.value = !expanded.value; })}
        >
          {power.name}
          {isPending && <span class="vamp-power__pending-note"> (after resting)</span>}
          {isDormant && <span class="vamp-power__pending-note"> (out of reach)</span>}
        </span>
        {power.tags.map(tag => (
          <span class="vamp-power__tag" key={tag}>{tag.charAt(0) + tag.slice(1).toLowerCase()}</span>
        ))}
        {(status === 'locked' || isDormant) && lockReason && (
          <span class="vamp-power__lock" title={lockReason} role="img" aria-label={lockReason} />
        )}
        {canToggle && (
          <button
            class={`vamp-btn vamp-btn--sm ${isKnown ? 'vamp-btn--unselect' : 'vamp-btn--select'}`}
            aria-label={`${isKnown ? 'Unselect' : 'Select'} ${power.name}`}
            onClick={handleToggle}
          >
            {isKnown ? 'Unselect' : 'Select'}
          </button>
        )}
        {buyInfo && status === 'available' && (
          <>
            <button
              class="vamp-btn vamp-btn--sm vamp-btn--buy"
              disabled={!canBuy}
              aria-label={`Buy ${power.name} (${buyInfo.cost} XP)`}
              onClick={handleBuy}
            >
              BUY ({buyInfo.cost} XP)
            </button>
            {buyInfo.onAdd && (
              <button
                class="vamp-btn vamp-btn--sm vamp-move-section__add"
                aria-label={`Add ${power.name}`}
                onClick={(e) => { e.stopPropagation(); buyInfo.onAdd!(power.name); }}
              >
                ADD
              </button>
            )}
          </>
        )}
        {buyInfo && isKnown && (
          <button
            class="vamp-btn vamp-btn--sm vamp-btn--unselect"
            aria-label={`Remove ${power.name}`}
            onClick={(e) => void handleRemove(e)}
          >
            Remove
          </button>
        )}
        {isKnown && snippet && !expanded.value && <span class="vamp-snippet-label">Summary</span>}
        <span class={`vamp-disc__bat vamp-disc__bat--sm ${expanded.value ? 'vamp-disc__bat--open' : ''}`} />
      </div>
      {isKnown && snippet && !expanded.value && (
        <div class="vamp-power__body vamp-power__body--snippet"
          onClick={() => { expanded.value = true; }}
          dangerouslySetInnerHTML={{ __html: renderGameMarkdown(snippet) }}
        />
      )}
      {expanded.value && (
        <div class="vamp-power__body"
          dangerouslySetInnerHTML={{ __html: renderGameMarkdown(power.body) }}
        />
      )}
    </div>
  );
}
