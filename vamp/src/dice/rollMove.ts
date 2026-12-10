import { h } from 'preact';
import {
  clearForwards, clearDiceMode, clearCheckDiceMode, bloodSurge, bloodSurgeActive, character,
  setHunger, setHumanity, setHarm, resolveRemorse, superficialHealAmount, updateCharacter,
} from '../state/character';
import { forceToast } from '../state/toasts';
import { netAdvantage, checkAdvantage, bloodSurgesRemaining, hungerPenalty, feedingRoll, banePenalty } from '../state/derived';
import type { AdvantageState } from '../state/derived';
import { diceEngine, readyDiceEngine } from './diceState';
import { deferRollOutcome, flushRollOutcome } from './rollOutcome';
import { activeCharacterId } from '../state/persistence';
import { recordRoll, rollContext, type RollContext } from './rollLog';
import { getRollSpeed, rollMode } from './diceConfig';
import { rollD6, rollMultipleD6, rollWithAdvantage, rollWithDisadvantage } from './DiceFairness';
import { classifyRoll, type MoveRollResult, type ResultTier } from './types';
import type { StatName } from '../data/types';

function modTotalForStat(stat: StatName, type: 'forward' | 'ongoing'): number {
  return character.value.modifiers
    .filter(m => m.type === type && (!m.stats || m.stats.includes(stat)))
    .reduce((sum, m) => sum + m.value, 0);
}

export interface RollBreakdown {
  result: MoveRollResult;
  statName: string;
  statValue: number;
  forwardMod: number;
  ongoingMod: number;
  hungerMod: number;
  baneMod: number;
  totalMod: number;
  advantage: 'advantage' | 'disadvantage' | 'flat';
}

/* Foundry convention */
export function forcedAdvantage(e: MouseEvent): 'advantage' | 'disadvantage' | undefined {
  if (e.ctrlKey || e.metaKey) return 'advantage';
  if (e.altKey) return 'disadvantage';
  return undefined;
}

export interface RollOptions {
  forced?: 'advantage' | 'disadvantage';
  bare?: boolean;   /* 2d6 + stat only: no Forward/Ongoing/Hunger, and Forwards are not spent */
}

export function rollOptionsFromEvent(e: MouseEvent): RollOptions {
  return { forced: forcedAdvantage(e), bare: e.shiftKey || undefined };
}

export function rollMove(statName: StatName, opts: RollOptions = {}): RollBreakdown {
  const { forced } = opts;
  const statValue = character.value.stats[statName];
  const bare = !!opts.bare;
  const forwardMod = bare ? 0 : modTotalForStat(statName, 'forward');
  const ongoingMod = bare ? 0 : modTotalForStat(statName, 'ongoing');
  const hungerMod = (bare || feedingRoll.value) ? 0 : hungerPenalty.value;
  let baneMod = (bare || statName !== 'Wits') ? 0 : banePenalty.value;
  const advantage = forced ?? netAdvantage.value;

  let kept: number[];
  let dropped: number[];

  if (advantage === 'advantage') {
    const roll = rollWithAdvantage();
    kept = roll.kept;
    dropped = roll.dropped;
  } else if (advantage === 'disadvantage') {
    const roll = rollWithDisadvantage();
    kept = roll.kept;
    dropped = roll.dropped;
  } else {
    kept = rollMultipleD6(2);
    dropped = [];
  }

  /* Inner Song: two kept sixes lift the Bane penalty */
  if (baneMod !== 0 && kept.every(d => d === 6)) baneMod = 0;
  const totalMod = forwardMod + ongoingMod + hungerMod + baneMod;
  const diceTotal = kept.reduce((a, b) => a + b, 0);
  const total = diceTotal + statValue + totalMod;
  const tier = classifyRoll(total, kept);

  const result: MoveRollResult = {
    dice: [...kept, ...dropped],
    kept,
    dropped,
    total,
    stat: statName,
    modifier: statValue + totalMod,
    tier,
    context: `roll +${statName}`,
    timestamp: Date.now(),
  };

  if (!bare) clearForwards(statName);
  /* A forced roll overrides the armed dice mode for this roll only; no doubled Advantage, nothing spent */
  if (!forced) clearDiceMode();
  feedingRoll.value = false;

  return {
    result,
    statName,
    statValue,
    forwardMod,
    ongoingMod,
    hungerMod,
    baneMod,
    totalMod,
    advantage,
  };
}

export const TIER_LABELS: Record<ResultTier, string> = {
  fanged: 'Fanged Failure',
  failure: 'Failure',
  mixed: 'Mixed Success',
  success: 'Success',
  crit: 'Critical Success',
};

export interface TierColors {
  bg: string;
  border: string;
}

export const TIER_COLORS: Record<ResultTier, TierColors> = {
  fanged: { bg: 'hsl(0 50% 8%)', border: 'hsl(0 60% 25%)' },
  failure: { bg: 'hsl(0 40% 15%)', border: 'hsl(0 70% 45%)' },
  mixed: { bg: 'hsl(50 35% 15%)', border: 'hsl(50 65% 50%)' },
  success: { bg: 'hsl(140 40% 15%)', border: 'hsl(140 70% 50%)' },
  crit: { bg: 'hsl(150 45% 12%)', border: 'hsl(45 80% 55%)' },
};

let rolling = false;
const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

async function animateDice(dice: number[]): Promise<void> {
  if (prefersReducedMotion.matches || rollMode.value === 'no3d') {
    diceEngine.value?.playRollAudio(dice.length);
    return;
  }
  const engine = await readyDiceEngine();
  if (!engine) return;

  /* The result is already decided and its modifiers spent, so a render failure must not eat the roll */
  try {
    engine.clearDice();
    await engine.spawnFromSpinner(dice.length);
    engine.fixDieResults(dice);
    await engine.waitForSettle();
    const speed = getRollSpeed();
    engine.fadeDiceOut(Math.round(3000 / speed), Math.round(600 / speed));
  } catch (err) {
    console.error('[Dice] Animation failed; reporting the roll without it', err);
  }
}

export async function performRoll(statName: StatName, opts: RollOptions = {}): Promise<RollBreakdown | null> {
  if (rolling) return null;
  rolling = true;

  try {
    const ctx = rollContext();
    const breakdown = rollMove(statName, opts);
    await animateDice(breakdown.result.dice);
    showRollToast(breakdown);
    recordRoll({
      kept: breakdown.result.kept,
      dropped: breakdown.result.dropped,
      statName: breakdown.statName,
      statValue: breakdown.statValue,
      forwardMod: breakdown.forwardMod,
      ongoingMod: breakdown.ongoingMod,
      hungerMod: breakdown.hungerMod,
      baneMod: breakdown.baneMod,
      total: breakdown.result.total,
      tier: breakdown.result.tier,
    }, ctx);
    return breakdown;
  } finally {
    rolling = false;
  }
}

export async function performRawRoll(count: number): Promise<void> {
  if (rolling) return;
  rolling = true;

  try {
    const ctx = rollContext();
    const dice = rollMultipleD6(count);
    const total = dice.reduce((a, b) => a + b, 0);
    await animateDice(dice);
    showRawRollToast(count, dice, total);
    recordRoll({
      kept: dice,
      dropped: [],
      statName: '',
      statValue: 0,
      forwardMod: 0,
      ongoingMod: 0,
      total,
      label: `${count}d6`,
    }, ctx);
  } finally {
    rolling = false;
  }
}

const BASE_TOAST_DURATION = 10_000;

function rollToastDuration(): number {
  return Math.round(BASE_TOAST_DURATION / getRollSpeed());
}

function formatMod(value: number): string {
  return value >= 0 ? `+${value}` : `${value}`;
}

/* Inlined so the icon paints instantly; an <img> decode pops on a quick toast */
export const FANGS_D = 'M166.594,96.28C124.604,134.82 68.824,171.255 19.124,182.28C59.262,196.486 126.714,200.888 172.406,191.812L173.626,191.406L173.626,191.594C173.832,191.551 174.044,191.512 174.25,191.469C227.51,222.795 268.468,223.651 325.25,191.469C325.506,191.555 325.774,191.632 326.03,191.719L326,191.405L333.594,194.03C333.699,194.06 333.801,194.096 333.906,194.125C378.116,206.413 436.81,203.24 488.186,182.155C428.662,172.507 363.316,130.542 333.094,96.281C277.592,135.904 222.094,128.428 166.594,96.281L166.594,96.28ZM28.72,206.688C40.346,229.006 61.332,264.328 93.625,301.501C92.075,283.337 91.11,265.556 90.595,248.876C68.415,237.611 47.597,223.596 28.719,206.688L28.72,206.688ZM475.875,214.22C455.325,228.953 432.775,241.535 408.937,251.844C408.33,269.59 407.205,288.527 405.437,307.781C439.413,272.866 462.27,238.177 475.875,214.221L475.875,214.22ZM153.562,217.406C138.528,221.126 123.548,222.261 109,221.562C108.884,261.019 111.945,311.616 119.22,358.844C124.474,392.964 132.217,425.032 141.594,449.031L153.564,217.407L153.562,217.406ZM346.062,217.406L358.032,449.031C367.408,425.033 375.152,392.965 380.406,358.845C387.68,311.617 390.741,261.02 390.626,221.565C376.072,222.262 361.102,221.13 346.063,217.407L346.062,217.406ZM330.406,276.5C277.326,287.405 221.691,287.898 169.25,276.53L164.812,362.563C214.455,385.721 283.232,385.023 334.812,362.063L330.406,276.5Z';

export function showRollToast(breakdown: RollBreakdown): void {
  const { result, statName, statValue, forwardMod, ongoingMod, hungerMod, baneMod } = breakdown;
  const tier = result.tier;
  const colors = TIER_COLORS[tier];

  const hasStat = statName !== '';
  /* Fanged Failures (snake eyes) auto-fail: bonuses are struck and the fangs replace the total */
  const fanged = tier === 'fanged';
  const modClass = fanged ? 'vamp-roll-toast__mod vamp-roll-toast__struck' : 'vamp-roll-toast__mod';
  const statClass = fanged ? 'vamp-roll-toast__stat vamp-roll-toast__struck' : 'vamp-roll-toast__stat';

  const message = h('span', { class: 'vamp-roll-toast' },
    result.kept.map((d, i) => h('span', { key: `k${i}`, class: 'vamp-roll-toast__die' }, d)),
    result.dropped.length > 0 && h('span', { class: 'vamp-roll-toast__dropped' },
      result.dropped.map((d, i) => h('span', { key: `d${i}`, class: 'vamp-roll-toast__die vamp-roll-toast__die--dropped' }, d)),
    ),
    hasStat && forwardMod !== 0 && h('span', { class: modClass }, formatMod(forwardMod),
      h('span', { class: 'vamp-roll-toast__mod-label' }, 'F'),
    ),
    hasStat && ongoingMod !== 0 && h('span', { class: modClass }, formatMod(ongoingMod),
      h('span', { class: 'vamp-roll-toast__mod-label' }, 'O'),
    ),
    hasStat && hungerMod !== 0 && h('span', { class: modClass }, formatMod(hungerMod),
      h('span', { class: 'vamp-roll-toast__mod-label' }, 'H'),
    ),
    hasStat && baneMod !== 0 && h('span', { class: modClass }, formatMod(baneMod),
      h('span', { class: 'vamp-roll-toast__mod-label' }, 'B'),
    ),
    hasStat && h('span', { class: modClass }, formatMod(statValue)),
    hasStat && ' ',
    hasStat && h('span', { class: statClass }, statName),
    fanged
      ? h('svg', { class: 'vamp-roll-toast__fangs', viewBox: '0 0 736 736', 'aria-hidden': 'true' },
          h('g', { transform: 'matrix(0.92,0,0,0.92,0,0)' },
            h('g', { transform: 'matrix(1.69837,0,0,1.69837,-30.4348,-30.4348)' },
              h('path', { d: FANGS_D }))))
      : [' = ', h('span', { class: 'vamp-roll-toast__total' }, result.total)],
  );

  forceToast(message, 'info', TIER_LABELS[tier], {
    duration: rollToastDuration(),
    bg: colors.bg,
    border: colors.border,
    isRoll: true,
  });
}

function showRawRollToast(count: number, dice: number[], total: number): void {
  const message = h('span', { class: 'vamp-roll-toast' },
    dice.map((d, i) => h('span', { key: `k${i}`, class: 'vamp-roll-toast__die' }, d)),
    ' = ',
    h('span', { class: 'vamp-roll-toast__total' }, total),
  );

  forceToast(message, 'info', `${count}d6`, {
    duration: rollToastDuration(),
    isRoll: true,
  });
}

interface CheckRoll {
  kept: number[];
  dropped: number[];
  value: number;
  advantage: AdvantageState;
}

/* Advantage/Disadvantage roll the d6 twice; no Forward/Ongoing applies (rolling-dice.md) */
function rollSingleCheck(forced?: 'advantage' | 'disadvantage'): CheckRoll {
  const advantage = forced ?? checkAdvantage.value;
  if (advantage === 'advantage' || advantage === 'disadvantage') {
    const pair = [rollD6(), rollD6()].sort((a, b) => a - b);
    const keepHigh = advantage === 'advantage';
    return {
      kept: [keepHigh ? pair[1] : pair[0]],
      dropped: [keepHigh ? pair[0] : pair[1]],
      value: keepHigh ? pair[1] : pair[0],
      advantage,
    };
  }
  const die = rollD6();
  return { kept: [die], dropped: [], value: die, advantage };
}

/* Like rollMove, an unforced check spends the armed dice mode; runs before a surge arms its Advantage */
function rollCheck(forced?: 'advantage' | 'disadvantage'): CheckRoll {
  const check = rollSingleCheck(forced);
  if (!forced) clearCheckDiceMode();
  return check;
}

/* At 0 Hunger only a 6 is safe (hunger.md); otherwise roll over Hunger. */
function hungerSafe(hunger: number, value: number): boolean {
  return hunger === 0 ? value === 6 : value > hunger;
}

/* The outcome is decided now but lands when the dice settle, and only ever on the sheet that rolled */
async function animateThenApply(ctx: RollContext, dice: number[], apply: () => void): Promise<void> {
  deferRollOutcome(() => { if ((activeCharacterId.value ?? '') === ctx.characterId) apply(); });
  try {
    await animateDice(dice);
  } finally {
    flushRollOutcome();
  }
}

function logCheck(ctx: RollContext, check: CheckRoll, label: string, tier: ResultTier, outcome: string): void {
  recordRoll({
    kept: check.kept,
    dropped: check.dropped,
    statName: '',
    statValue: 0,
    forwardMod: 0,
    ongoingMod: 0,
    total: check.value,
    tier,
    label,
    outcome,
  }, ctx);
}

function checkDiceSpans(check: CheckRoll) {
  return [
    ...check.kept.map((d, i) => h('span', { key: `k${i}`, class: 'vamp-roll-toast__die' }, d)),
    ...check.dropped.map((d, i) =>
      h('span', { key: `d${i}`, class: 'vamp-roll-toast__die vamp-roll-toast__die--dropped' }, d)),
  ];
}

const GOOD = TIER_COLORS.success;
const BAD = TIER_COLORS.failure;

export async function performHungerCheck(forced?: 'advantage' | 'disadvantage'): Promise<boolean | null> {
  if (rolling) return null;
  rolling = true;
  try {
    const ctx = rollContext();
    const check = rollCheck(forced);
    const hungerBefore = character.value.hunger;
    const safe = hungerSafe(hungerBefore, check.value);
    await animateThenApply(ctx, [...check.kept, ...check.dropped], () => {
      if (!safe) setHunger(character.value.hunger + 1);
    });
    const colors = safe ? GOOD : BAD;
    const message = h('span', { class: 'vamp-roll-toast' },
      ...checkDiceSpans(check),
      ' vs. ', h('span', { class: 'vamp-roll-toast__total' }, hungerBefore), ' Hunger',
      h('span', { class: 'vamp-roll-toast__outcome' }, safe ? 'Resisted' : '+1 Hunger'),
    );
    forceToast(message, 'info', 'Hunger Check', {
      duration: rollToastDuration(), bg: colors.bg, border: colors.border, isRoll: true,
    });
    logCheck(ctx, check, 'Hunger Check', safe ? 'success' : 'failure', safe ? 'Resisted' : '+1 Hunger');
    return safe;
  } finally {
    rolling = false;
  }
}

export async function performRemorseCheck(forced?: 'advantage' | 'disadvantage'): Promise<boolean | null> {
  if (rolling) return null;
  rolling = true;
  try {
    const ctx = rollContext();
    const check = rollCheck(forced);
    const char = character.value;
    const stains = char.stains;
    const outcome = resolveRemorse(char.humanity, stains, check.value);
    const safe = outcome.safe;
    /* Applied as deltas, so a Stain or Humanity edit made mid-animation survives */
    await animateThenApply(ctx, [...check.kept, ...check.dropped], () => {
      const c = character.value;
      setHumanity(c.humanity - (char.humanity - outcome.humanity), Math.max(0, c.stains - (stains - outcome.stains)));
    });
    const colors = safe ? GOOD : BAD;
    const message = h('span', { class: 'vamp-roll-toast' },
      ...checkDiceSpans(check),
      ' vs. ', h('span', { class: 'vamp-roll-toast__total' }, stains), ` Stain${stains === 1 ? '' : 's'}`,
      h('span', { class: 'vamp-roll-toast__outcome' }, safe ? 'Stains cleared' : '−1 Humanity, Stains cleared'),
    );
    forceToast(message, 'info', 'Remorse Check', {
      duration: rollToastDuration(), bg: colors.bg, border: colors.border, isRoll: true,
    });
    logCheck(ctx, check, 'Remorse Check', safe ? 'success' : 'failure', safe ? 'Stains cleared' : '−1 Humanity');
    return safe;
  } finally {
    rolling = false;
  }
}

export async function performQuickHeal(forced?: 'advantage' | 'disadvantage'): Promise<boolean | null> {
  const char = character.value;
  if (char.playbook === 'Ghoul') return null;
  if (char.harm.superficial === 0) return null;
  if (char.quickHealUsedThisScene) return null;
  if (rolling) return null;
  rolling = true;
  try {
    const ctx = rollContext();
    const check = rollCheck(forced);
    const safe = hungerSafe(char.hunger, check.value);
    const maxHeal = superficialHealAmount(char.bp);
    let healed = Math.min(maxHeal, char.harm.superficial);
    /* Marked used now, so a second tap during the animation can't heal twice */
    updateCharacter({ quickHealUsedThisScene: true });
    await animateThenApply(ctx, [...check.kept, ...check.dropped], () => {
      const c = character.value;
      if (!safe) setHunger(c.hunger + 1);
      healed = Math.min(maxHeal, c.harm.superficial);
      setHarm(c.harm.superficial - healed, c.harm.aggravated);
    });
    const message = h('span', { class: 'vamp-roll-toast' },
      ...checkDiceSpans(check),
      h('span', { class: 'vamp-roll-toast__outcome' }, `Healed ${healed} (max. ${maxHeal}) Superficial`),
      h('span', { class: 'vamp-roll-toast__sub' }, safe ? 'Hunger held' : '+1 Hunger'),
    );
    forceToast(message, 'info', 'Quick Heal', {
      duration: rollToastDuration(), bg: GOOD.bg, border: GOOD.border, isRoll: true,
    });
    logCheck(ctx, check, 'Quick Heal', 'success', `Healed ${healed}${safe ? '' : ' · +1 Hunger'}`);
    return safe;
  } finally {
    rolling = false;
  }
}

export async function performBloodSurge(forced?: 'advantage' | 'disadvantage'): Promise<boolean | null> {
  const char = character.value;
  if (char.bp < 1 || bloodSurgesRemaining.value <= 0 || bloodSurgeActive()) return null;
  if (rolling) return null;
  rolling = true;
  try {
    const ctx = rollContext();
    const check = rollCheck(forced);
    const safe = hungerSafe(character.value.hunger, check.value);
    const bp = character.value.bp;
    const left = bloodSurgesRemaining.value - 1;
    await animateThenApply(ctx, [...check.kept, ...check.dropped], () => {
      if (!safe) setHunger(character.value.hunger + 1);
      bloodSurge(bp);
    });
    const message = h('span', { class: 'vamp-roll-toast' },
      ...checkDiceSpans(check),
      h('span', { class: 'vamp-roll-toast__outcome' }, `1 Advantage armed + ${bp} banked`),
      h('span', { class: 'vamp-roll-toast__sub' },
        `${safe ? 'Hunger held' : '+1 Hunger'} · ${left} Surge${left === 1 ? '' : 's'} left tonight`),
    );
    forceToast(message, 'info', 'Blood Surge', {
      duration: rollToastDuration(), bg: GOOD.bg, border: GOOD.border, isRoll: true,
    });
    logCheck(ctx, check, 'Blood Surge', 'success', `Armed (+${bp})${safe ? '' : ' · +1 Hunger'}`);
    return safe;
  } finally {
    rolling = false;
  }
}
