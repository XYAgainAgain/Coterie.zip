import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { useSignal } from '@preact/signals';
import { debounce } from '../utils/debounce';
import { useDisarm } from '../utils/useDisarm';
import { preloadPortraits } from '../utils/preloadPortraits';
import { smartQuotes } from '../utils/smartQuotes';
import { SectionBox } from '../components/SectionBox';
import { RightColumn } from '../components/RightColumn';
import { RightPanelContent } from '../components/right-panel/RightPanelContent';
import { DisciplinesTab } from '../components/DisciplinesTab';
import { ClockDisplay } from '../components/ClockDisplay';
import { NewClockWidget } from '../components/NewClockWidget';
import { NotebookTab } from '../components/NotebookTab';
import { PossessionsTab } from '../components/PossessionsTab';
import { ModifierBar } from '../components/ModifierBar';
import { SceneTools } from '../components/SceneTools';
import { RollLog } from '../components/RollLog';
import { SheetShortcuts } from '../components/SheetShortcuts';
import { ConsentCeremony } from '../components/ConsentCeremony';
import { SpotlightOverlay } from '../components/creation/SpotlightOverlay';
import { GuideCard } from '../components/creation/GuideCard';
import { PortraitEditor, cropStyle } from '../components/PortraitEditor';
import { rightColumnWidth, rightColumnMinimized, rightColumnMaxWidth, MIN_WIDTH as MIN_RIGHT_WIDTH } from '../components/RightColumn';
import {
  character, updateCharacter, fillClockSegment, unfillClockSegment, removeClock,
  setHunger, setBP, setXP, fireXPTrigger, setHumanity, setHarm, applyStain,
  addDebt, removeDebt, updateDebt, cycleDebtState, adjustStat, bloodSurgeActive,
  type CharacterState,
} from '../state/character';
import {
  performRoll, performHungerCheck, performRemorseCheck, performQuickHeal, performBloodSurge, forcedAdvantage, rollOptionsFromEvent,
} from '../dice/rollMove';
import { editMode, viewingOtherSheet, portraitMinimized } from '../state/ui';
import { masqueradeClock, fillMasquerade, unfillMasquerade, coterieState } from '../state/coterie';
import {
  currentPlaybook, currentPredatorType,
  moveStatMap, otherMoves, maxHP, accessibleDisciplineData,
  getSnippet, gameData, statCap, startingDisciplineSlugs,
  bloodSurgesRemaining, totalArmor,
} from '../state/derived';
import {
  switchTab, openMove, activeContentTab, splitMode, splitRightTab, splitRatio,
  cycleSplit, setPaneTab, clickPaneTab, maximizeTab, splitRestoreMode, type ContentTab,
} from '../state/panel';
import { showToast } from '../state/toasts';
import { renderGameMarkdown, resolveSnippetTokens, type SnippetContext } from '../data/transforms';
import { activeCharacterId, activeCoterie, loadCharacter, flushSave, onLeaveFlush } from '../state/persistence';
import { creationMode, creationStep, stepComplete, STEP_ZONE } from '../state/creation';
import { type TourZone } from '../state/tour';
import {
  guideActive, currentGuideStep, isCreationPhase, isTourPhase,
  startGuide,
} from '../state/guide';
import type { StatName } from '../data/types';
import type { Bio, Clock } from '../state/character';

// All rendered markdown comes from my own verified JSON parsers (trusted content)

if (import.meta.env.DEV) {
  (window as any).__startGuide = startGuide;
  import('../state/toasts').then(m => { (window as any).__toast = m.forceToast; });
}

const STAT_ORDER: StatName[] = ['Blood', 'Shadow', 'Resolve', 'Demeanor', 'Wits'];

type PipState = 'empty' | 'slashed' | 'filled' | 'confirm';
const PIP_CYCLE: PipState[] = ['empty', 'slashed', 'filled', 'confirm'];

/* Field saves land on the character they were typed into: unmount and pagehide flushes
   can run after another character has loaded. */
function charDebounce<A extends unknown[]>(fn: (...args: A) => void, ms: number) {
  const inner = debounce((owner: string | null, ...args: A) => {
    if (owner === activeCharacterId.peek()) fn(...args);
  }, ms);
  const call = (...args: A) => inner(activeCharacterId.peek(), ...args);
  return Object.assign(call, { flush: inner.flush, cancel: inner.cancel });
}

/* Firefox fires no blur when an input is removed, so pending field edits flush on unmount and pagehide */
function useFlushOnLeave(...pending: { flush: () => void }[]) {
  useEffect(() => {
    const flushAll = () => { for (const p of pending) p.flush(); };
    const off = onLeaveFlush(flushAll);
    return () => { off(); flushAll(); };
  }, []);
}

/* Keyboard and screen-reader twin of click/double-click activation on non-button elements. */
function buttonProps(onActivate: () => void, label?: string) {
  return {
    role: 'button' as const,
    tabIndex: 0,
    'aria-label': label,
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onActivate(); }
    },
  };
}

/* Keyboard twin of click (advance) and right-click (reverse) on interactive pips. */
function pipKeyDown(onAdvance: () => void, onReverse?: (e: Event) => void) {
  return (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onAdvance(); }
    else if (onReverse && (e.key === 'Backspace' || e.key === 'Delete')) { e.preventDefault(); onReverse(e); }
  };
}

/* Harm and Humanity remount on every change (keyed on the stored values), which would drop
   keyboard focus; the remounted row puts it back on the same pip. */
let pendingPipFocus: { row: string; index: number; at: number } | null = null;

function markPipFocus(row: string, index: number) {
  pendingPipFocus = { row, index, at: performance.now() };
}

function useRestorePipFocus(row: string, rootRef: { current: HTMLElement | null }) {
  useEffect(() => {
    const pending = pendingPipFocus;
    if (!pending || pending.row !== row) return;
    pendingPipFocus = null;
    if (performance.now() - pending.at > 500) return;
    const { index } = pending;
    rootRef.current?.querySelectorAll<HTMLElement>('.vamp-pip')[index]?.focus();
  }, []);
}

function DualPhaseBox({ state, label, onAdvance, onReverse }: {
  state: PipState;
  label: string;
  onAdvance: () => void;
  onReverse: (e: Event) => void;
}) {
  return (
    <div
      class={`vamp-pip vamp-pip--${state}`}
      role="button"
      tabIndex={0}
      aria-label={label}
      onClick={onAdvance}
      onContextMenu={onReverse}
      onKeyDown={pipKeyDown(onAdvance, onReverse)}
    >
      {state === 'confirm' && <span class="vamp-pip__confirm">?</span>}
    </div>
  );
}

function useDualPhase(initial: PipState[]) {
  const boxes = useSignal<PipState[]>(initial);

  function advance(i: number): PipState[] {
    const next = [...boxes.value];
    const idx = PIP_CYCLE.indexOf(next[i]);
    next[i] = PIP_CYCLE[(idx + 1) % PIP_CYCLE.length];
    boxes.value = next;
    return next;
  }

  function reverse(i: number, e: Event): PipState[] {
    e.preventDefault();
    /* Empty is the floor: wrapping to the unsaved confirm state would desync the tracker. */
    if (boxes.value[i] === 'empty') return boxes.value;
    const next = [...boxes.value];
    const idx = PIP_CYCLE.indexOf(next[i]);
    next[i] = PIP_CYCLE[(idx - 1 + PIP_CYCLE.length) % PIP_CYCLE.length];
    boxes.value = next;
    return next;
  }

  return { boxes, advance, reverse };
}

function DualPhasePips({ boxes, advance, reverse, label }: {
  boxes: PipState[];
  advance: (i: number) => void;
  reverse: (i: number, e: Event) => void;
  label: (i: number, state: PipState) => string;
}) {
  return (
    <>
      {boxes.map((s, i) => (
        <DualPhaseBox
          key={i}
          state={s}
          label={label(i, s)}
          onAdvance={() => advance(i)}
          onReverse={(e) => reverse(i, e)}
        />
      ))}
    </>
  );
}

function ClickPipRow({ value, count, onChange, muted, droplet, label }: {
  value: number;
  count: number;
  onChange?: (n: number) => void;
  muted?: boolean;
  droplet?: boolean;
  label: string;
}) {
  const shape = droplet ? 'vamp-pip--droplet' : 'vamp-pip--round';
  return (
    <>
      {Array.from({ length: count }, (_, i) => {
        const target = i < value ? i : i + 1;
        const set = () => onChange?.(target);
        return (
          <div
            key={i}
            class={`vamp-pip ${shape} vamp-pip--small ${i < value ? 'vamp-pip--filled' : ''} ${muted ? 'vamp-pip--muted' : ''} ${onChange ? '' : 'vamp-pip--locked'}`}
            onClick={onChange ? set : undefined}
            role={onChange ? 'button' : undefined}
            tabIndex={onChange ? 0 : undefined}
            aria-label={onChange ? `Set ${label} to ${target}` : undefined}
            onKeyDown={onChange ? pipKeyDown(set) : undefined}
          />
        );
      })}
    </>
  );
}

/* Roll-action button anchored to top-right of a box (Play mode only). */
function VitalRollButton({ label, onClick, disabled, singleLine }: {
  label: string;
  onClick: (forced?: 'advantage' | 'disadvantage') => void;
  disabled?: boolean;
  singleLine?: boolean;
}) {
  return (
    <button
      class={`vamp-vital-roll ${singleLine ? 'vamp-vital-roll--inline' : ''}`}
      onClick={(e) => onClick(forcedAdvantage(e))}
      disabled={disabled}
      title={label}
    >
      {singleLine ? label : label.split(' ').map((word, i) => (
        <span key={i} class="vamp-vital-roll__line">{word}</span>
      ))}
    </button>
  );
}

/* Hunger level name + effect text, shown in Hunger's legend tooltip. */
function hungerLevel(hunger: number): { name: string; text: string } {
  if (hunger === 0) return { name: 'Sated', text: 'Just fed well. No penalties.' };
  if (hunger <= 2) return { name: 'Manageable', text: 'Cravings present but controllable. No penalties.' };
  if (hunger === 3) return { name: 'Distracted', text: 'Blood is on your mind constantly. -1 Ongoing except Hunt, Feed, Dirty Your Claws.' };
  if (hunger === 4) return { name: 'Ravenous', text: 'You need blood soon. -2 Ongoing except Hunt, Feed, Dirty Your Claws.' };
  return { name: 'Frenzy', text: 'The Beast is driving. You must Feed until you reach 0 Hunger.' };
}

function HungerTracker({ canRoll }: { canRoll?: boolean }) {
  const hunger = character.value.hunger;
  const warn = hunger >= 5 ? 'frenzy' : hunger === 4 ? 'ravenous' : null;

  return (
    <div class="vamp-hunger-tracker">
      <div class="vamp-vital-row">
        <div class={`vamp-pip-row ${warn ? `vamp-pip-row--hunger-${warn}` : ''}`}>
          <span class="vamp-hunger-pips">
            <ClickPipRow value={hunger} count={5} onChange={setHunger} droplet label="Hunger" />
          </span>
          <span class="vamp-tracker-label">{hunger}/5</span>
        </div>
        {canRoll && (
          <div class="vamp-vital-actions">
            <VitalRollButton label="Hunger Check" onClick={performHungerCheck} />
          </div>
        )}
      </div>
      {hunger >= 5 && (
        <div class="vamp-hunger-warn"><strong>Stay Chill</strong> to not Frenzy!</div>
      )}
    </div>
  );
}

function BPTracker({ canRoll }: { canRoll?: boolean }) {
  const bp = character.value.bp;
  const isEdit = editMode.value;
  const pendingBP = character.value.pendingUpgrades.filter(u => u.type === 'bp').length;
  const remaining = bloodSurgesRemaining.value;
  const surgeActive = bloodSurgeActive();

  return (
    <div>
      <div class="vamp-vital-row">
        <div class="vamp-pip-row">
          <ClickPipRow value={bp} count={5} onChange={isEdit ? setBP : undefined} droplet label="Blood Potency" />
          <span class="vamp-tracker-label">BP {bp}</span>
          {isEdit && (
            <span class="vamp-tracker-adj">
              <button class="vamp-adj-btn" disabled={bp <= 0} onClick={() => setBP(bp - 1)}>-</button>
              <button class="vamp-adj-btn" disabled={bp >= 5} onClick={() => setBP(bp + 1)}>+</button>
            </span>
          )}
          {pendingBP > 0 && (
            <span class="vamp-tracker-pending">+{pendingBP} pending</span>
          )}
        </div>
        {canRoll && bp >= 1 && (
          <div class="vamp-vital-actions">
            <VitalRollButton
              label="Blood Surge"
              onClick={performBloodSurge}
              disabled={remaining <= 0 || surgeActive}
            />
            <span
              class="vamp-surge-track"
              title={`${remaining} of ${bp} Blood Surge${bp === 1 ? '' : 's'} available tonight`}
            >
              {Array.from({ length: bp }, (_, i) => (
                <span key={i} class={`vamp-surge-pip ${i < remaining ? 'vamp-surge-pip--ready' : ''}`} />
              ))}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

function HumanityTracker({ canRoll }: { canRoll?: boolean }) {
  const char = character.value;
  const isEdit = editMode.value;
  const humanity = char.humanity;
  /* Filled pips = Humanity; Stains = crossed pips, label shows Humanity. */
  const stains = Math.min(char.stains, 10 - humanity);
  const stainLabel = stains > 0 ? ` (${stains} Stain${stains > 1 ? 's' : ''})` : '';
  const rowRef = useRef<HTMLDivElement>(null);
  useRestorePipFocus('humanity', rowRef);

  function addStain() {
    const outcome = applyStain(humanity, char.stains);
    setHumanity(outcome.humanity, outcome.stains);
    if (outcome.lostHumanity) {
      showToast('Stains filled the track — lost 1 Humanity.', 'warning');
    }
  }

  return (
    <div class="vamp-vital-row">
      <div class={`vamp-pip-row ${canRoll ? 'vamp-pip-row--humanity' : ''}`} ref={rowRef}>
        {Array.from({ length: 10 }, (_, i) => {
          const state: PipState = i < humanity ? 'filled' : i < humanity + stains ? 'slashed' : 'empty';
          const target = i < humanity ? i : i + 1;
          const set = () => setHumanity(target, char.stains);
          return (
            <div
              key={i}
              class={`vamp-pip vamp-pip--${state} ${isEdit ? '' : 'vamp-pip--locked'}`}
              onClick={isEdit ? set : undefined}
              role={isEdit ? 'button' : undefined}
              tabIndex={isEdit ? 0 : undefined}
              aria-label={isEdit ? `Set Humanity to ${target}` : undefined}
              onKeyDown={isEdit
                ? pipKeyDown(() => { markPipFocus('humanity', i); set(); })
                : undefined}
            />
          );
        })}
        <span class="vamp-tracker-label">{humanity}{stainLabel}</span>
      </div>
      {canRoll && (
        <div class="vamp-humanity-actions">
          <VitalRollButton label="Remorse Check" onClick={performRemorseCheck} disabled={char.stains === 0} />
          <VitalRollButton label="+1 Stain" onClick={addStain} singleLine />
        </div>
      )}
    </div>
  );
}

const HARM_STATE_NAMES: Record<PipState, string> = {
  empty: 'unharmed', slashed: 'Superficial', filled: 'Aggravated', confirm: 'clear?',
};

function HarmTracker({ hp, canRoll }: { hp: number; canRoll?: boolean }) {
  const char = character.value;
  const initial: PipState[] = Array.from({ length: hp }, (_, i) => {
    if (i < char.harm.aggravated) return 'filled';
    if (i < char.harm.aggravated + char.harm.superficial) return 'slashed';
    return 'empty';
  });

  const { boxes, advance: rawAdvance, reverse: rawReverse } = useDualPhase(initial);

  function advance(i: number) {
    const next = rawAdvance(i);
    setHarm(
      next.filter(s => s === 'slashed').length,
      next.filter(s => s === 'filled').length,
    );
  }

  function reverse(i: number, e: Event) {
    const next = rawReverse(i, e);
    setHarm(
      next.filter(s => s === 'slashed').length,
      next.filter(s => s === 'filled').length,
    );
  }

  const sup = boxes.value.filter(s => s === 'slashed').length;

  const rootRef = useRef<HTMLDivElement>(null);
  useRestorePipFocus('harm', rootRef);
  const cols = useSignal(hp);
  const compact = useSignal(false);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const recompute = () => {
      const avail = el.clientWidth - 84;
      const perRow = Math.max(1, Math.floor((avail + 3.2) / 27.2));
      const rows = Math.max(1, Math.ceil(hp / perRow));
      cols.value = Math.ceil(hp / rows);
      compact.value = el.clientWidth < 210; // below this, collapse Quick Heal to Heal + shields to N-shield (tune in Firefox)
    };
    recompute();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(recompute);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hp]);

  const armor = totalArmor.value;
  const canHeal = canRoll && char.playbook !== 'Ghoul';

  return (
    <div ref={rootRef}>
      <div class="vamp-pip-row vamp-pip-row--harm" style={{ '--harm-cols': String(cols.value) }}>
        <DualPhasePips
          boxes={boxes.value}
          advance={(i) => { markPipFocus('harm', i); advance(i); }}
          reverse={(i, e) => { markPipFocus('harm', i); reverse(i, e); }}
          label={(i, s) => `Harm box ${i + 1}: ${HARM_STATE_NAMES[s]}`}
        />
      </div>
      {/* Button + shield-pips overlay the box (absolute), so Armor never grows its height. */}
      {(canHeal || armor.total > 0) && (
        <div class="vamp-vital-actions">
          {canHeal && (
            <VitalRollButton
              label={compact.value ? 'Heal' : 'Quick Heal'}
              onClick={performQuickHeal} disabled={sup === 0 || !!char.quickHealUsedThisScene}
            />
          )}
          {armor.total > 0 && (
            <span class="vamp-armor-track" title={`${armor.total}-Armor${armor.vsAggravated > 0 ? `, ${armor.vsAggravated} vs. Aggravated` : ''}`}>
              {compact.value
                ? <><span class="vamp-armor-count">{armor.total}-</span><span class="vamp-armor-pip" /></>
                : Array.from({ length: armor.total }, (_, i) => <span key={i} class="vamp-armor-pip" />)}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function XPTracker() {
  const char = character.value;
  const playbook = currentPlaybook.value;
  const triggers = playbook?.xpTriggers ?? [];

  return (
    <div>
      <div class="vamp-pip-row">
        <ClickPipRow value={char.xp} count={10} onChange={setXP} label="XP" />
        <span class="vamp-tracker-label">{char.xp}/10</span>
      </div>
      <div class="vamp-xp-triggers">
        <div class="vamp-xp-triggers__heading">Once each per session, gain +1 XP when you...</div>
        {triggers.map((trigger, i) => (
          <label class="vamp-xp-trigger" key={i}>
            <input
              type="checkbox"
              checked={char.xpTriggers[i] ?? false}
              onChange={(e) => {
                /* Triggers fire once per session; unticking changes no state, so nothing re-renders the box */
                if (char.xpTriggers[i]) { e.currentTarget.checked = true; return; }
                fireXPTrigger(i);
              }}
            />
            {/* Rendered markdown from my own verified JSON parsers (trusted content) */}
            {' '}<span dangerouslySetInnerHTML={{ __html: renderGameMarkdown(trigger) }} />
          </label>
        ))}
      </div>
    </div>
  );
}

const DEBT_STATE_NAMES = { empty: 'open', slashed: 'Invoked', filled: 'Cashed In' } as const;

function DebtEntry({ debtId, guarded }: { debtId: string; guarded?: boolean }) {
  const d = character.value.debts.find(x => x.id === debtId);

  const isEdit = editMode.value;
  const confirming = useSignal(false);
  useDisarm(confirming);
  const editingField = useSignal<'who' | 'text' | null>(null);
  const whoDraft = useSignal(d?.who ?? '');
  const textDraft = useSignal(d?.text ?? '');
  const whoSaved = useRef(d?.who ?? '');
  const textSaved = useRef(d?.text ?? '');

  const debouncedWho = useRef(
    charDebounce((val: string) => { whoSaved.current = val; updateDebt(debtId, { who: val }); }, 3000)
  ).current;
  const debouncedText = useRef(
    charDebounce((val: string) => { textSaved.current = val; updateDebt(debtId, { text: val }); }, 3000)
  ).current;

  useFlushOnLeave(debouncedWho, debouncedText);

  useEffect(() => {
    if (!editMode.value) {
      debouncedWho.flush();
      debouncedText.flush();
      editingField.value = null;
    }
  }, [editMode.value]);

  if (!d) return null;

  if (!editingField.value) {
    whoDraft.value = d.who;
    textDraft.value = d.text;
    whoSaved.current = d.who;
    textSaved.current = d.text;
  }

  function handleAdvance() {
    if (guarded) {
      if (confirming.value) {
        confirming.value = false;
        cycleDebtState(debtId, false);
      } else {
        confirming.value = true;
      }
    } else {
      cycleDebtState(debtId, false);
    }
  }

  function handleReverse(e: Event) {
    e.preventDefault();
    if (guarded && !confirming.value) { confirming.value = true; return; }
    confirming.value = false;
    cycleDebtState(debtId, true);
  }

  function flushField() {
    if (editingField.value === 'who') debouncedWho.flush();
    if (editingField.value === 'text') debouncedText.flush();
    editingField.value = null;
  }

  function cancelField() {
    if (editingField.value === 'who') {
      debouncedWho.cancel();
      whoDraft.value = whoSaved.current;
    }
    if (editingField.value === 'text') {
      debouncedText.cancel();
      textDraft.value = textSaved.current;
    }
    editingField.value = null;
  }

  function handleFieldKey(e: KeyboardEvent) {
    if (e.key === 'Enter') flushField();
    if (e.key === 'Escape') cancelField();
  }

  const who = d.who || 'unnamed';
  const editKeys = (field: 'who' | 'text') => isEdit
    ? buttonProps(() => { editingField.value = field; }, `Edit ${field === 'who' ? 'who' : 'what for'}: ${(field === 'who' ? d.who : d.text) || 'empty'}`)
    : {};

  return (
    <div class="vamp-debt">
      <div
        class={`vamp-pip vamp-pip--${confirming.value ? 'confirm' : d.state} ${guarded ? 'vamp-pip--muted' : ''}`}
        role="button"
        tabIndex={0}
        aria-label={`Debt with ${who}: ${DEBT_STATE_NAMES[d.state]}${confirming.value ? ', press again to confirm' : ''}`}
        onClick={handleAdvance}
        onContextMenu={handleReverse}
        onKeyDown={pipKeyDown(handleAdvance, handleReverse)}
        onBlur={() => { confirming.value = false; }}
      >
        {confirming.value && <span class="vamp-pip__confirm" aria-hidden="true">?</span>}
      </div>
      <span class="vamp-debt__body">
        {editingField.value === 'who' ? (
          <input
            class="vamp-debt__edit-input vamp-debt__edit-input--who"
            aria-label="Who"
            value={whoDraft.value}
            autoFocus
            onInput={(e) => {
              const val = (e.target as HTMLInputElement).value;
              whoDraft.value = val;
              debouncedWho(val);
            }}
            onBlur={flushField}
            onKeyDown={handleFieldKey}
          />
        ) : (
          <span
            class={`vamp-debt__who ${d.state === 'filled' ? 'vamp-debt__who--cashed' : ''}`}
            onDblClick={() => { if (isEdit) editingField.value = 'who'; }}
            {...editKeys('who')}
          >{d.who || '(name)'}</span>
        )}
        {editingField.value === 'text' ? (
          <input
            class="vamp-debt__edit-input"
            aria-label="What for"
            value={textDraft.value}
            autoFocus
            onInput={(e) => {
              const val = (e.target as HTMLInputElement).value;
              textDraft.value = val;
              debouncedText(val);
            }}
            onBlur={flushField}
            onKeyDown={handleFieldKey}
          />
        ) : (
          <span
            class={`vamp-debt__text ${d.state === 'filled' ? 'vamp-debt__text--cashed' : ''}`}
            onDblClick={() => { if (isEdit) editingField.value = 'text'; }}
            {...editKeys('text')}
          >{d.text || '(description)'}</span>
        )}
      </span>
      {isEdit && (
        <button
          class="vamp-debt__remove"
          onClick={() => removeDebt(debtId)}
          aria-label={`Remove debt with ${who}`}
        >&times;</button>
      )}
    </div>
  );
}

function NewDebtForm({ direction, onDone }: { direction: 'owed' | 'owe'; onDone: () => void }) {
  const who = useSignal('');
  const text = useSignal('');
  const done = useSignal(false);
  const textRef = useRef<HTMLInputElement>(null);

  function save() {
    if (done.value) return;
    done.value = true;
    if (who.value.trim()) {
      addDebt(direction, who.value.trim(), text.value.trim());
    }
    onDone();
  }

  /* Chrome fires blur when the focused input is removed, which would run save() */
  function cancel() {
    done.value = true;
    onDone();
  }

  /* Firefox fires no blur on removal, so leaving edit mode mid-entry saves here instead */
  const owner = useRef(activeCharacterId.peek());
  useEffect(() => () => { if (owner.current === activeCharacterId.peek()) save(); }, []);

  return (
    <div class="vamp-debt vamp-debt--new">
      <div class="vamp-pip vamp-pip--empty" />
      <span class="vamp-debt__body">
        <input
          class="vamp-debt__edit-input vamp-debt__edit-input--who"
          placeholder="Who?"
          aria-label="Who"
          value={who.value}
          autoFocus
          onInput={(e) => { who.value = (e.target as HTMLInputElement).value; }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') textRef.current?.focus();
            if (e.key === 'Escape') cancel();
          }}
        />
        <input
          ref={textRef}
          class="vamp-debt__edit-input"
          placeholder="What for?"
          aria-label="What for"
          value={text.value}
          onInput={(e) => { text.value = (e.target as HTMLInputElement).value; }}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === 'Enter') save();
            if (e.key === 'Escape') cancel();
          }}
        />
      </span>
    </div>
  );
}

function DebtColumn({ direction, guarded }: { direction: 'owed' | 'owe'; guarded?: boolean }) {
  const allDebts = character.value.debts;
  const isEdit = editMode.value;
  const adding = useSignal(false);
  const filtered = allDebts.filter(d => d.direction === direction);

  useEffect(() => {
    if (!editMode.value) adding.value = false;
  }, [editMode.value]);

  return (
    <div class="vamp-debt-list">
      {filtered.length === 0 && !adding.value && (
        <div class="vamp-debt-list__empty">None</div>
      )}
      {filtered.map(d => (
        <DebtEntry key={d.id} debtId={d.id} guarded={guarded} />
      ))}
      {adding.value && (
        <NewDebtForm direction={direction} onDone={() => { adding.value = false; }} />
      )}
      {isEdit && !adding.value && (
        <button
          class="vamp-debt-list__add"
          onClick={() => { adding.value = true; }}
        >+ Add</button>
      )}
    </div>
  );
}

function DebtPanel() {
  return (
    <div class="vamp-debts-split">
      <div class="vamp-debts-split__col">
        <div class="vamp-debts-split__heading">Owed to you</div>
        <DebtColumn direction="owed" />
      </div>
      <div class="vamp-debts-split__divider" />
      <div class="vamp-debts-split__col">
        <div class="vamp-debts-split__heading">You owe</div>
        <DebtColumn direction="owe" guarded />
      </div>
    </div>
  );
}

const CONTENT_TAB_DEFS: { id: ContentTab; label: string; short: string }[] = [
  { id: 'vitals', label: 'Vitals', short: 'Vitals' },
  { id: 'disciplines', label: 'Disciplines', short: 'Disco' },
  { id: 'possessions', label: 'Possessions', short: 'Stuff' },
  { id: 'clocks', label: 'Clocks & Debts', short: 'Cs&Ds' },
  { id: 'notebook', label: 'Notebook', short: 'Notes' },
];

/* The icon previews the NEXT mode in the normal cycle, not the current one; after a
   maximize the 'off' title says Restore, since the press returns to the mode left. */
function SplitCycleButton({ state }: { state: 'off' | 'reflowing' | 'split-button' | 'merged' }) {
  const titles = {
    'off': splitRestoreMode.value ? 'Restore split view' : 'Split view (two tab bars)',
    'reflowing': 'Switch to split-button bar',
    'split-button': 'Exit split view',
    'merged': 'Exit split view (panes merged)',
  } as const;
  const cls = [
    'vamp-tabs__split-btn',
    state !== 'off' && 'vamp-tabs__split-btn--active',
    state === 'reflowing' && 'vamp-tabs__split-btn--to-sb',
    (state === 'split-button' || state === 'merged') && 'vamp-tabs__split-btn--to-off',
    state === 'merged' && 'vamp-tabs__split-btn--merged',
  ].filter(Boolean).join(' ');
  return (
    <button class={cls} onClick={cycleSplit} title={titles[state]} aria-label={titles[state]} />
  );
}

type Pane = 'a' | 'b';
const tabId = (pane: Pane, tab: ContentTab) => `vamp-tab-${pane}-${tab}`;
const panelId = (pane: Pane) => `vamp-tabpanel-${pane}`;

/* onMaximize is passed only while split, so the double-click hint shows only then */
function TabBar({ pane, tabs, selected, onSelect, onMaximize, showSplitButton, rowClass }: {
  pane: Pane;
  tabs: typeof CONTENT_TAB_DEFS;
  selected: ContentTab;
  onSelect: (tab: ContentTab, clickCount: number) => void;
  onMaximize?: (tab: ContentTab) => void;
  showSplitButton?: boolean;
  rowClass?: string;
}) {
  const idx = Math.max(0, tabs.findIndex(t => t.id === selected));
  return (
    <div class={`vamp-tabs__bar-row ${rowClass ?? ''}`}>
      <nav
        class="vamp-tabs__bar"
        role="tablist"
        style={`--tab-count: ${tabs.length}; --tab-active-idx: ${idx}`}
      >
        {tabs.map(tab => (
          <button
            key={tab.id}
            id={tabId(pane, tab.id)}
            role="tab"
            aria-selected={selected === tab.id}
            aria-controls={panelId(pane)}
            aria-label={tab.label}
            class={`vamp-tabs__tab ${selected === tab.id ? 'vamp-tabs__tab--active' : ''}`}
            title={onMaximize ? `${tab.label} (double-click to maximize)` : undefined}
            onClick={e => onSelect(tab.id, e.detail)}
            onDblClick={onMaximize && (() => onMaximize(tab.id))}
          >
            <span class="vamp-tabs__label--full">{tab.label}</span>
            <span class="vamp-tabs__label--short" aria-hidden="true">{tab.short}</span>
          </button>
        ))}
      </nav>
      {showSplitButton && <SplitCycleButton state={splitMode.value === 'reflowing' ? 'reflowing' : 'off'} />}
    </div>
  );
}

/* Split-button bar: one bar drives both panes. Each tab has two half-click zones
   (left → pane A, right → pane B); warm/cool tints mark which pane holds the tab. */
function SplitTabBar({ tabs, paneA, paneB, merged }: {
  tabs: typeof CONTENT_TAB_DEFS;
  paneA: ContentTab;
  paneB: ContentTab;
  merged: boolean;
}) {
  return (
    <div class="vamp-tabs__bar-row vamp-tabs__bar-row--sb">
      <nav class="vamp-tabs__bar vamp-tabs__bar--sb" aria-label="Content tabs">
        {tabs.map(tab => {
          const isA = paneA === tab.id;
          const isB = paneB === tab.id;
          return (
            <div
              key={tab.id}
              class={`vamp-tabs__tab vamp-split-tab ${isA ? 'vamp-split-tab--a' : ''} ${isB ? 'vamp-split-tab--b' : ''}`}
            >
              <span class="vamp-tabs__label--full" aria-hidden="true">{tab.label}</span>
              <span class="vamp-tabs__label--short" aria-hidden="true">{tab.short}</span>
              <button
                class="vamp-split-tab__half vamp-split-tab__half--a"
                aria-pressed={isA}
                aria-label={`${tab.label} in left pane`}
                title={`${tab.label} → left pane (double-click to maximize)`}
                onClick={e => clickPaneTab('a', tab.id, e.detail)}
                onDblClick={() => maximizeTab(tab.id)}
              />
              <button
                class="vamp-split-tab__half vamp-split-tab__half--b"
                aria-pressed={isB}
                aria-label={`${tab.label} in right pane`}
                title={`${tab.label} → right pane (double-click to maximize)`}
                onClick={e => clickPaneTab('b', tab.id, e.detail)}
                onDblClick={() => maximizeTab(tab.id)}
              />
            </div>
          );
        })}
      </nav>
      <SplitCycleButton state={merged ? 'merged' : 'split-button'} />
    </div>
  );
}

/* withTabs: a TabBar for this pane exists to label the panel; the split-button bar has none.
   hosts limits which tab trees mount here, so split panes never duplicate one. */
function TabPanels({ pane, selected, isViewing, paneClass, withTabs, hosts }: {
  pane: Pane;
  selected: ContentTab;
  isViewing: boolean;
  paneClass?: string;
  withTabs: boolean;
  hosts?: (tab: ContentTab) => boolean;
}) {
  const show = (tab: ContentTab) => (selected === tab ? undefined : 'none');
  const has = (tab: ContentTab) => !hosts || hosts(tab);
  const label = CONTENT_TAB_DEFS.find(t => t.id === selected)?.label ?? selected;
  const a11y = withTabs
    ? { id: panelId(pane), role: 'tabpanel' as const, 'aria-labelledby': tabId(pane, selected) }
    : { role: 'region' as const, 'aria-label': `${pane === 'a' ? 'Left' : 'Right'} pane: ${label}` };
  return (
    <div class={`vamp-tabs__panel ${paneClass ?? ''}`} {...a11y}>
      {has('vitals') && <div key="vitals" style={{ display: show('vitals') }}><VitalsTab /></div>}
      {has('disciplines') && <div key="disciplines" style={{ display: show('disciplines') }}><DisciplinesTab /></div>}
      {has('possessions') && <div key="possessions" style={{ display: show('possessions') }}><PossessionsTab /></div>}
      {has('clocks') && <div key="clocks" style={{ display: show('clocks') }}><ClocksDebtsTab /></div>}
      {!isViewing && has('notebook') && <div key="notebook" class="vamp-tab-pane--fill" style={{ display: show('notebook') }}><NotebookTab /></div>}
    </div>
  );
}

function ContentTabs() {
  const isViewing = viewingOtherSheet.value;
  const tabs = isViewing
    ? CONTENT_TAB_DEFS.filter(t => t.id !== 'notebook')
    : CONTENT_TAB_DEFS;
  const visible = (tab: ContentTab) => tabs.some(t => t.id === tab);
  const mode = splitMode.value;

  /* Fall back locally for this render; persist in an effect (no signal writes mid-render).
     Covers viewer filtering and a stale persisted pane-B tab. Same-tab panes are only
     normalized away in reflowing mode — in split-button mode they mean "merged." */
  const paneA = visible(activeContentTab.value) ? activeContentTab.value : 'vitals';
  const fallbackB = paneA === 'disciplines' ? 'vitals' : 'disciplines';
  const visB = visible(splitRightTab.value) ? splitRightTab.value : fallbackB;
  const paneB = mode === 'reflowing' && visB === paneA ? fallbackB : visB;
  useEffect(() => {
    if (!visible(activeContentTab.value)) activeContentTab.value = 'vitals';
    const normalizedA = activeContentTab.value;
    if (!visible(splitRightTab.value)
      || (splitMode.value === 'reflowing' && splitRightTab.value === normalizedA)) {
      splitRightTab.value = normalizedA === 'disciplines' ? 'vitals' : 'disciplines';
    }
  }, [tabs.length, mode, activeContentTab.value, splitRightTab.value]);

  const merged = mode === 'split-button' && paneA === paneB;
  const splitContainerRef = useRef<HTMLDivElement>(null);

  /* Pointer capture keeps events flowing to the divider even when the cursor leaves it,
     so no global listeners are needed. The rect is measured once per drag (the container
     can't resize mid-drag). Ratio persists to localStorage only — never Firestore. */
  function onDividerPointerDown(e: PointerEvent) {
    e.preventDefault();
    const target = e.currentTarget as HTMLElement;

    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();

    const onPointerMove = (ev: PointerEvent) => {
      const ratio = (ev.clientX - rect.left) / rect.width;
      splitRatio.value = Math.min(0.67, Math.max(0.33, ratio));
    };
    const onPointerUp = () => {
      target.removeEventListener('pointermove', onPointerMove);
      target.removeEventListener('pointerup', onPointerUp);
      target.removeEventListener('pointercancel', onPointerUp);
    };
    /* Listeners on before capture, so a same-tick release can't strand them */
    target.addEventListener('pointermove', onPointerMove);
    target.addEventListener('pointerup', onPointerUp);
    target.addEventListener('pointercancel', onPointerUp);
    target.setPointerCapture(e.pointerId);
  }

  function onDividerKeyDown(e: KeyboardEvent) {
    const step = { ArrowLeft: -0.02, ArrowRight: 0.02, Home: -1, End: 1 }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    splitRatio.value = Math.min(0.67, Math.max(0.33, splitRatio.value + step));
  }

  const divider = (
    <div
      class="vamp-tabs__divider"
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label="Resize panes"
      aria-valuemin={33}
      aria-valuemax={67}
      aria-valuenow={Math.round(splitRatio.value * 100)}
      onPointerDown={onDividerPointerDown}
      onKeyDown={onDividerKeyDown}
    />
  );

  if (mode === 'off') {
    return (
      <div class="vamp-tabs">
        <TabBar pane="a" tabs={tabs} selected={paneA} onSelect={tab => setPaneTab('a', tab)} showSplitButton />
        <TabPanels pane="a" withTabs selected={paneA} isViewing={isViewing} />
      </div>
    );
  }

  if (merged) {
    return (
      <div class="vamp-tabs vamp-tabs--merged">
        <SplitTabBar tabs={tabs} paneA={paneA} paneB={paneB} merged />
        <TabPanels pane="a" withTabs={false} selected={paneA} isViewing={isViewing} />
      </div>
    );
  }

  const splitVars = `--split-left: ${splitRatio.value}fr; --split-right: ${1 - splitRatio.value}fr`;
  /* Pane B mounts only its own tab; pane A keeps the rest warm behind display: none */
  const hostsA = (tab: ContentTab) => tab !== paneB;
  const hostsB = (tab: ContentTab) => tab === paneB;

  if (mode === 'split-button') {
    return (
      <div class="vamp-tabs vamp-tabs--split vamp-tabs--split-button" ref={splitContainerRef} style={splitVars}>
        <SplitTabBar tabs={tabs} paneA={paneA} paneB={paneB} merged={false} />
        {divider}
        <TabPanels pane="a" withTabs={false} selected={paneA} isViewing={isViewing} paneClass="vamp-tabs__panel--a" hosts={hostsA} />
        <TabPanels pane="b" withTabs={false} selected={paneB} isViewing={isViewing} paneClass="vamp-tabs__panel--b" hosts={hostsB} />
      </div>
    );
  }

  return (
    <div class="vamp-tabs vamp-tabs--split" ref={splitContainerRef} style={splitVars}>
      <TabBar pane="a" tabs={tabs} selected={paneA} onSelect={(tab, clicks) => clickPaneTab('a', tab, clicks)} onMaximize={maximizeTab} rowClass="vamp-tabs__bar-row--a" />
      <TabBar pane="b" tabs={tabs} selected={paneB} onSelect={(tab, clicks) => clickPaneTab('b', tab, clicks)} onMaximize={maximizeTab} showSplitButton rowClass="vamp-tabs__bar-row--b" />
      {divider}
      <TabPanels pane="a" withTabs selected={paneA} isViewing={isViewing} paneClass="vamp-tabs__panel--a" hosts={hostsA} />
      <TabPanels pane="b" withTabs selected={paneB} isViewing={isViewing} paneClass="vamp-tabs__panel--b" hosts={hostsB} />
    </div>
  );
}

function ClocksDebtsTab() {
  const mqc = masqueradeClock.value;
  const clocks = character.value.clocks;
  const isTourClocks = guideActive.value && isTourPhase.value
    && currentGuideStep.value.id === 'tour-clocks-debts';

  const demoFilled = useSignal(0);
  const demoComplete = useSignal(false);
  const demoPulse = useSignal(false);

  useEffect(() => {
    if (isTourClocks) {
      demoFilled.value = 0;
      demoComplete.value = false;
      demoPulse.value = false;
    }
  }, [isTourClocks]);

  useEffect(() => {
    if (!isTourClocks || demoComplete.value) return;
    if (demoFilled.value >= 8) {
      demoPulse.value = true;
      return;
    }
    const timer = setTimeout(() => {
      demoFilled.value = demoFilled.value + 1;
    }, 1_000);
    return () => clearTimeout(timer);
  }, [isTourClocks, demoFilled.value, demoComplete.value]);

  const demoClock: Clock = {
    id: 'mqc-demo',
    name: 'The Masquerade',
    segments: 8,
    filled: demoFilled.value,
  };

  function handleDemoClick() {
    if (!demoPulse.value) return;
    demoFilled.value = 0;
    demoPulse.value = false;
    demoComplete.value = true;
  }

  return (
    <>
      <SectionBox title="Debts">
        <DebtPanel />
      </SectionBox>

      <SectionBox title="Clocks">
        <div class="vamp-clocks">
          {isTourClocks && !demoComplete.value ? (
            <div
              class={`vamp-mqc-demo ${demoPulse.value ? 'vamp-mqc-demo--pulse' : ''}`}
              onDblClick={handleDemoClick}
            >
              <ClockDisplay
                clock={demoClock}
                gradient
                onFill={() => {}}
                onUnfill={() => {}}
                readOnly
              />
              {demoPulse.value && (
                <div class="vamp-mqc-demo__hint">Double-click to clear!</div>
              )}
            </div>
          ) : (
            <ClockDisplay
              clock={mqc}
              gradient
              onFill={fillMasquerade}
              onUnfill={unfillMasquerade}
            />
          )}
          {clocks.map(c => (
            <ClockDisplay
              key={c.id}
              clock={c}
              onFill={() => fillClockSegment(c.id)}
              onUnfill={() => unfillClockSegment(c.id)}
              onRemove={() => removeClock(c.id)}
            />
          ))}
          <NewClockWidget />
        </div>
      </SectionBox>
    </>
  );
}

function useSnippetContext(): SnippetContext {
  const char = character.value;
  const hp = maxHP.value;
  return {
    blood: char.stats.Blood,
    shadow: char.stats.Shadow,
    resolve: char.stats.Resolve,
    wits: char.stats.Wits,
    demeanor: char.stats.Demeanor,
    bp: char.bp,
    humanity: char.humanity,
    maxHp: hp,
    patronBp: char.ghoulPatron?.bp ?? 0,
  };
}

function SnippetBlock({ type, name, fullText, pill, nameClass, label, rootClass }: {
  type: string;
  name: string;
  fullText: string;
  pill?: string;
  nameClass?: string;
  label?: { text: string; className?: string };
  rootClass?: string;
}) {
  const expanded = useSignal(false);
  const ctx = useSnippetContext();
  const rawSnippet = getSnippet(type, name);
  const snippet = rawSnippet ? resolveSnippetTokens(rawSnippet, ctx) : null;
  const isEditing = editMode.value || creationMode.value;
  const hasSnippet = !isEditing && snippet && snippet !== fullText;

  const toggle = () => { expanded.value = !expanded.value; };

  // All rendered content comes from my own verified JSON parsers (trusted)
  return (
    <div
      class={`vamp-perk ${hasSnippet ? 'vamp-perk--expandable' : ''} ${expanded.value ? 'vamp-perk--expanded' : ''} ${rootClass ?? ''}`}
      onClick={hasSnippet ? toggle : undefined}
    >
      <div
        class="vamp-perk__header"
        role={hasSnippet ? 'button' : undefined}
        tabIndex={hasSnippet ? 0 : undefined}
        aria-expanded={hasSnippet ? expanded.value : undefined}
        onKeyDown={hasSnippet ? (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
        } : undefined}
      >
        {label && <span class={`vamp-perk__label ${label.className ?? ''}`}>{label.text}</span>}
        <span class={`vamp-perk__name ${nameClass ?? ''}`}>{name}</span>
        {pill && <span class="vamp-perk__pill">{pill}</span>}
        {hasSnippet && !expanded.value && <span class="vamp-snippet-label">Summary</span>}
        {hasSnippet && <span class="vamp-perk__chevron" />}
      </div>
      {hasSnippet && !expanded.value && (
        <div class="vamp-perk__text vamp-perk__text--snippet" dangerouslySetInnerHTML={{ __html: renderGameMarkdown(snippet) }} />
      )}
      {(!hasSnippet || expanded.value) && (
        <div class="vamp-perk__text" dangerouslySetInnerHTML={{ __html: renderGameMarkdown(fullText) }} />
      )}
    </div>
  );
}

/* A name with no game-data match still renders, so the list agrees with the header count. */
function MeritFlawEntry({ name, pill, selection, text }: { name?: string; pill?: string; selection?: string; text?: string }) {
  if (!name && !text) return null;
  return (
    <div class="vamp-mf-entry">
      {name && <div class="vamp-mf-entry__name">{name}</div>}
      {pill && <div class="vamp-mf-entry__pill">{pill}</div>}
      {selection && <div class="vamp-mf-entry__pill vamp-mf-entry__pill--selection">{selection}</div>}
      {text && <div dangerouslySetInnerHTML={{ __html: renderGameMarkdown(text) }} />}
    </div>
  );
}

function VitalsTab() {
  const playbook = currentPlaybook.value;
  const pt = currentPredatorType.value;
  const char = character.value;
  const disciplines = accessibleDisciplineData.value;

  const playbookPerks = playbook?.perks ?? [];
  const startingSlugs = startingDisciplineSlugs.value;
  const ptDiscipline = pt?.discipline ?? '';
  const disciplinePerks = disciplines
    .filter(d => d.perk)
    .map(d => ({ name: d.perk!.name, body: d.perk!.body, source: d.name, slug: d.slug }))
    .sort((a, b) => {
      const aPlaybook = startingSlugs.has(a.slug) ? 0 : 1;
      const bPlaybook = startingSlugs.has(b.slug) ? 0 : 1;
      if (aPlaybook !== bPlaybook) return aPlaybook - bPlaybook;
      const aPT = a.source === ptDiscipline ? 0 : 1;
      const bPT = b.source === ptDiscipline ? 0 : 1;
      return aPT - bPT;
    });

  return (
    <div class="vamp-vitals-stack">
      {(() => {
        const extras = gameData.value?.optionalExtras;
        const variant = extras?.clanBaneVariants.find(
          v => v.clan.toLowerCase() === (playbook?.name ?? '').toLowerCase(),
        );

        type BaneEntry = {
          key: string; type: string; name: string; fullText: string;
          nameClass: string; label: { text: string; className?: string };
        };
        const baneLabel = (text: string): { text: string; className: string } =>
          ({ text, className: 'vamp-perk__label--bane' });

        /* Primary bane: the variant replaces standard only when 'variant' is chosen alone. */
        const primary: BaneEntry = char.baneChoice === 'variant' && variant
          ? { key: 'bane', type: 'banes', name: variant.baneName, fullText: variant.consequences, nameClass: 'vamp-bane__name', label: baneLabel('Bloodline Bane:') }
          : { key: 'bane', type: 'banes', name: playbook?.baneName ?? 'Unknown', fullText: playbook?.baneDescription ?? '', nameClass: 'vamp-bane__name', label: baneLabel('Bloodline Bane:') };

        /* Compulsion is last: beside the final Bane when odd, full-width below when even */
        const compulsion: BaneEntry = {
          key: 'compulsion', type: 'compulsions',
          name: playbook?.compulsionName ?? 'None',
          fullText: playbook?.compulsionDescription ?? '',
          nameClass: 'vamp-bane__name--compulsion',
          label: { text: 'Compulsion:', className: 'vamp-perk__label--compulsion' },
        };

        const extraBanes: BaneEntry[] = [];
        if (char.baneChoice === 'both' && variant) {
          extraBanes.push({ key: `variant-${variant.baneName}`, type: 'banes', name: variant.baneName, fullText: variant.consequences, nameClass: 'vamp-bane__name', label: baneLabel('Variant Clan Bane:') });
        }
        for (const fb of char.folkloricBanes) {
          const full = extras?.folkloricBanes.find(b => b.baneName === fb.baneName);
          extraBanes.push({ key: `folk-${fb.baneName}`, type: 'banes', name: fb.baneName, fullText: full?.consequences ?? '', nameClass: 'vamp-bane__name', label: baneLabel('Folkloric Bane:') });
        }
        /* Baneful Blood: the patron Clan picked in the Flaw's dropdown curses the Ghoul too */
        const banefulBlood = char.flaws.find(f => f.name === 'Baneful Blood');
        const patronPb = banefulBlood?.selection
          ? gameData.value?.playbooks.find(p => p.name === banefulBlood.selection)
          : undefined;
        if (patronPb) {
          extraBanes.push({ key: `patron-${patronPb.name}`, type: 'banes', name: patronPb.baneName, fullText: patronPb.baneDescription, nameClass: 'vamp-bane__name', label: baneLabel("Patron's Bane:") });
        }
        extraBanes.sort((a, b) => a.name.localeCompare(b.name));

        const all = [primary, ...extraBanes, compulsion];
        const banesEven = (1 + extraBanes.length) % 2 === 0;

        const render = (e: BaneEntry) => (
          <SnippetBlock
            key={e.key} type={e.type} name={e.name} fullText={e.fullText}
            nameClass={e.nameClass}
            label={banesEven && e.key !== 'compulsion' ? undefined : e.label}
            rootClass={e.key === 'compulsion' ? 'vamp-bane-compulsion__compulsion' : undefined}
          />
        );

        return (
          <div class={`vamp-bane-compulsion ${banesEven ? 'vamp-bane-compulsion--even' : ''}`}>
            {all.map(render)}
          </div>
        );
      })()}

      <SectionBox title="Convictions & Touchstones" collapsible collapsedLabel="Convictions (& Touchstones)">
        {(collapsed: boolean) => {
          if (editMode.value || (guideActive.value && isCreationPhase.value && creationStep.value === 'convictions')) {
            return <ConvictionsCreationPanel />;
          }
          /* Touchstones always private to viewers & tuck away when collapsed. */
          const showTouchstones = !viewingOtherSheet.value && !collapsed;
          return (
            <div class="vamp-paired vamp-paired--grid">
              {char.convictions.map((conviction, i) => (
                <div class="vamp-paired__item" key={i}>
                  <div class="vamp-paired__conviction">{conviction ? `“${conviction}”` : '—'}</div>
                  {showTouchstones && char.touchstones[i] && char.touchstones[i].name && (
                    <div class="vamp-paired__touchstone">
                      {char.touchstones[i].name}
                      {char.touchstones[i].pronouns[0] && ` (${char.touchstones[i].pronouns.filter(Boolean).join('/')})`}
                      {char.touchstones[i].ageBracket && `, ${char.touchstones[i].ageBracket}`}
                      {char.touchstones[i].description && ` — ${char.touchstones[i].description}`}
                    </div>
                  )}
                </div>
              ))}
            </div>
          );
        }}
      </SectionBox>

      {(() => {
        const allPerks = [
          ...playbookPerks.map(p => ({ key: `playbook:${p.name}`, type: 'perks' as const, name: p.name, pill: playbook?.name ?? '', fullText: p.description })),
          ...disciplinePerks.map(p => ({ key: `${p.slug}:${p.name}`, type: 'perks' as const, name: p.name, pill: p.source, fullText: p.body })),
        ];
        const left = allPerks.filter((_, i) => i % 2 === 0);
        const right = allPerks.filter((_, i) => i % 2 === 1);
        return (
          <SectionBox title="Perks" collapsible collapsedLabel={`Perks (${allPerks.length})`}>
            <div class="vamp-perks-split">
              <div class="vamp-perks-split__col">
                {left.map(p => <SnippetBlock key={p.key} type={p.type} name={p.name} pill={p.pill} fullText={p.fullText} />)}
              </div>
              <div class="vamp-merits-flaws__divider" />
              <div class="vamp-perks-split__col">
                {right.map(p => <SnippetBlock key={p.key} type={p.type} name={p.name} pill={p.pill} fullText={p.fullText} />)}
              </div>
            </div>
          </SectionBox>
        );
      })()}

      <SectionBox
        title="Merits & Flaws"
        collapsible
        collapsedLabel={`Merits & Flaws (${(pt?.merit ? 1 : 0) + char.merits.length} & ${(pt?.flaw ? 1 : 0) + char.flaws.length})`}
      >
        <div class="vamp-merits-flaws">
          <div class="vamp-merits-flaws__col">
            <div class="vamp-merits-flaws__heading vamp-merits-flaws__heading--merit">Merits</div>
            {pt?.merit && (
              <MeritFlawEntry key="pt-merit" name={pt.merit.name} pill="Predator Type" text={pt.merit.description} />
            )}
            {char.merits.map((m, i) => {
              const full = gameData.value?.optionalExtras?.merits.find(x => x.name === m.name);
              return (
                <MeritFlawEntry
                  key={`${m.name}:${i}`}
                  name={m.name}
                  pill={full?.category}
                  selection={m.selection}
                  text={full?.description}
                />
              );
            })}
            {!pt?.merit && char.merits.length === 0 && (
              <div class="vamp-mf-empty">None</div>
            )}
          </div>
          <div class="vamp-merits-flaws__divider" />
          <div class="vamp-merits-flaws__col">
            <div class="vamp-merits-flaws__heading vamp-merits-flaws__heading--flaw">Flaws</div>
            {pt?.flaw && (
              <MeritFlawEntry key="pt-flaw" name={pt.flaw.name} pill="Predator Type" text={pt.flaw.description} />
            )}
            {char.flaws.map((f, i) => {
              const full = gameData.value?.optionalExtras?.flaws.find(x => x.name === f.name);
              return (
                <MeritFlawEntry
                  key={`${f.name}:${i}`}
                  name={f.name}
                  pill={full?.category}
                  selection={f.selection}
                  text={full?.description}
                />
              );
            })}
            {!pt?.flaw && char.flaws.length === 0 && (
              <div class="vamp-mf-empty">None</div>
            )}
          </div>
        </div>
      </SectionBox>
    </div>
  );
}


const HUMAN_AGE_BRACKETS = [
  "Baby", "Child", "Youth", "Teen", "Young Adult", "Mature Adult", "Senior",
  "Don't Ask", "Don't Know",
];

const MAX_CONVICTIONS = 4;

function ConvictionForm({ index }: { index: number }) {
  const char = character.value;
  const storedConviction = char.convictions[index] ?? '';
  const raw = char.touchstones[index];
  const storedTouchstone = {
    name: raw?.name ?? '',
    pronouns: raw?.pronouns ?? ['', ''] as [string, string],
    ageBracket: raw?.ageBracket ?? '',
    description: raw?.description ?? '',
  };

  const convDraft = useSignal(storedConviction);
  const tName = useSignal(storedTouchstone.name);
  const tPron0 = useSignal(storedTouchstone.pronouns[0]);
  const tPron1 = useSignal(storedTouchstone.pronouns[1]);
  const tAge = useSignal(storedTouchstone.ageBracket);
  const tDesc = useSignal(storedTouchstone.description);
  const dirty = useRef(false);

  const debouncedSave = useRef(
    charDebounce((conv: string, name: string, p0: string, p1: string, age: string, desc: string) => {
      dirty.current = false;
      const c = character.value;
      const convictions = [...c.convictions];
      while (convictions.length <= index) convictions.push('');
      convictions[index] = conv;
      const touchstones = [...c.touchstones];
      while (touchstones.length <= index) touchstones.push({ name: '', pronouns: ['', ''], ageBracket: '', description: '' });
      touchstones[index] = { name, pronouns: [p0, p1], ageBracket: age, description: desc };
      updateCharacter({ convictions, touchstones });
    }, 3000)
  ).current;

  useFlushOnLeave(debouncedSave);

  /* Resync from the store when it changes underneath (sync, creation reset), unless a local
     edit is still pending; a character switch always wins and drops the old pending edit. */
  const charId = activeCharacterId.value;
  const storedKey = JSON.stringify([storedConviction, storedTouchstone]);
  const seen = useRef({ key: storedKey, charId });
  if (seen.current.key !== storedKey || seen.current.charId !== charId) {
    if (seen.current.charId !== charId) { debouncedSave.cancel(); dirty.current = false; }
    seen.current = { key: storedKey, charId };
    if (!dirty.current) {
      convDraft.value = storedConviction;
      tName.value = storedTouchstone.name;
      tPron0.value = storedTouchstone.pronouns[0];
      tPron1.value = storedTouchstone.pronouns[1];
      tAge.value = storedTouchstone.ageBracket;
      tDesc.value = storedTouchstone.description;
    }
  }

  function schedSave() {
    dirty.current = true;
    debouncedSave(convDraft.value, tName.value, tPron0.value, tPron1.value, tAge.value, tDesc.value);
  }

  const hasAlwaysNever = /\b(always|never)\b/i.test(convDraft.value);
  const showWarning = convDraft.value.trim().length > 0 && !hasAlwaysNever;
  const descWordCount = tDesc.value.trim().split(/\s+/).filter(Boolean).length;
  const descTooShort = tDesc.value.trim().length > 0 && descWordCount < 3;
  const isEmpty = convDraft.value.trim() === '' && tName.value.trim() === '';

  function onConviction(e: Event) { convDraft.value = (e.target as HTMLInputElement).value; schedSave(); }
  function onName(e: Event) { tName.value = (e.target as HTMLInputElement).value; schedSave(); }
  function onPron0(e: Event) { tPron0.value = (e.target as HTMLInputElement).value; schedSave(); }
  function onPron1(e: Event) { tPron1.value = (e.target as HTMLInputElement).value; schedSave(); }
  function onDesc(e: Event) { tDesc.value = (e.target as HTMLInputElement).value; schedSave(); }
  function onAge(e: Event) { tAge.value = (e.target as HTMLSelectElement).value; schedSave(); }

  return (
    <div class={`vamp-conviction-form ${isEmpty ? 'vamp-conviction-form--empty' : ''}`}>
      <div class="vamp-conviction-form__heading">Conviction {index + 1}</div>

      <input
        class={`vamp-input vamp-conviction-form__conviction ${showWarning ? 'vamp-conviction-form__conviction--warn' : ''}`}
        type="text"
        placeholder={`Write an "Always" or "Never" statement...`}
        aria-label={`Conviction ${index + 1}`}
        value={convDraft.value}
        onInput={onConviction}
      />
      {showWarning && (
        <div class="vamp-conviction-form__warning">
          Convictions usually begin with "Always" or "Never."
        </div>
      )}

      {convDraft.value.trim() && (
        <div class="vamp-conviction-form__preview">"{convDraft.value}"</div>
      )}

      <div class="vamp-conviction-form__sub-heading">Linked Touchstone</div>

      <input
        class="vamp-input"
        type="text"
        placeholder="NPC name"
        aria-label={`Touchstone ${index + 1} name`}
        value={tName.value}
        onInput={onName}
      />

      <div class="vamp-conviction-form__row">
        <input
          class="vamp-input vamp-conviction-form__pronoun"
          type="text"
          placeholder="they"
          aria-label={`Touchstone ${index + 1} subject pronoun`}
          value={tPron0.value}
          onInput={onPron0}
        />
        <span class="vamp-conviction-form__slash">/</span>
        <input
          class="vamp-input vamp-conviction-form__pronoun"
          type="text"
          placeholder="them"
          aria-label={`Touchstone ${index + 1} object pronoun`}
          value={tPron1.value}
          onInput={onPron1}
        />
        <select
          class="creation-dropdown"
          aria-label={`Touchstone ${index + 1} age`}
          value={tAge.value}
          onChange={onAge}
        >
          <option value="">Age?</option>
          {HUMAN_AGE_BRACKETS.map(ab => <option key={ab} value={ab}>{ab}</option>)}
        </select>
      </div>

      <input
        class={`vamp-input ${descTooShort ? 'vamp-conviction-form__conviction--warn' : ''}`}
        type="text"
        placeholder="Who are they to you? (at least a few words)"
        aria-label={`Touchstone ${index + 1} description`}
        value={tDesc.value}
        onInput={onDesc}
      />
    </div>
  );
}

function ConvictionsCreationPanel() {
  const char = character.value;
  const filledCount = char.convictions.filter(c => c.trim() !== '').length;
  const showCount = Math.min(MAX_CONVICTIONS, Math.max(2, filledCount + 1));

  return (
    <div class="vamp-convictions-creation">
      <div class="vamp-convictions-creation__guide">
        Write a moral code your character lives by, then link each to a mortal who embodies it.
      </div>
      <div class="vamp-paired vamp-paired--grid">
        {Array.from({ length: showCount }, (_, i) => (
          <ConvictionForm key={i} index={i} />
        ))}
      </div>
      {showCount < MAX_CONVICTIONS && (
        <div class="vamp-convictions-creation__hint">
          Fill in the above to add another (up to {MAX_CONVICTIONS}).
        </div>
      )}
    </div>
  );
}

/* Stays open when focus moves to another bio field (Tab flow) */
function handleBioBlur(e: FocusEvent, close: () => void) {
  const related = (e as FocusEvent).relatedTarget as HTMLElement | null;
  const dualContainer = (e.currentTarget as HTMLElement).closest('.vamp-bio__field');
  if (dualContainer?.contains(related)) return;
  const bioContainer = (e.currentTarget as HTMLElement).closest('.vamp-bio');
  if (bioContainer?.contains(related)) return;
  close();
}

function BioDualField({ label, bio, variant, active, onActivate, onClose, onAdvance, onRetreat }: {
  label: string;
  bio: Bio;
  variant: 'ages' | 'pronouns';
  active: boolean;
  onActivate: () => void;
  onClose: () => void;
  onAdvance: () => boolean;
  onRetreat: () => boolean;
}) {
  const isEdit = editMode.value;
  const isCreatingName = guideActive.value && isCreationPhase.value && creationStep.value === 'name';
  const isAges = variant === 'ages';
  const v1 = isAges ? bio.vampiricAge : bio.pronouns[0];
  const v2 = isAges ? bio.apparentAge : bio.pronouns[1];
  const display = v1 || v2
    ? (isAges ? `${v1} (${v2})` : `${v1}/${v2}`)
    : '';

  const draft1 = useSignal(v1);
  const draft2 = useSignal(v2);
  const savedRef = useRef({ v1, v2 });
  const hasFocused = useRef(false);

  const debouncedSave = useRef(
    charDebounce((d1: string, d2: string) => {
      savedRef.current = { v1: d1, v2: d2 };
      const current = character.value.bio;
      if (isAges) {
        updateCharacter({ bio: { ...current, vampiricAge: d1, apparentAge: d2 } });
      } else {
        updateCharacter({ bio: { ...current, pronouns: [d1, d2] } });
      }
    }, 3000)
  ).current;

  useFlushOnLeave(debouncedSave);

  if (!active) {
    draft1.value = v1;
    draft2.value = v2;
    savedRef.current = { v1, v2 };
    hasFocused.current = false;
  }

  function restore() {
    debouncedSave.cancel();
    draft1.value = savedRef.current.v1;
    draft2.value = savedRef.current.v2;
  }

  function handleKey(e: KeyboardEvent, isLastInput: boolean, isFirstInput: boolean) {
    if (e.key === 'Enter') { debouncedSave.flush(); onClose(); }
    if (e.key === 'Escape') { restore(); onClose(); }
    /* No neighbor field: let native Tab move focus on, and blur closes this one. */
    if (e.key === 'Tab') {
      if (e.shiftKey && isFirstInput) { debouncedSave.flush(); if (onRetreat()) e.preventDefault(); }
      else if (!e.shiftKey && isLastInput) { debouncedSave.flush(); if (onAdvance()) e.preventDefault(); }
    }
  }

  if (active) {
    return (
      <div class="vamp-bio__field vamp-bio__field--dual">
        <span class="vamp-bio__label">{label}</span>
        <div class="vamp-bio__dual-row">
          <input class="vamp-bio__input vamp-bio__input--half" value={draft1.value}
            placeholder={isAges ? 'actual' : 'any'}
            aria-label={isAges ? 'Actual age' : 'Subject pronoun'}
            ref={(el) => { if (el && !hasFocused.current) { hasFocused.current = true; el.focus(); el.select(); } }}
            onInput={(e) => {
              draft1.value = (e.target as HTMLInputElement).value;
              debouncedSave(draft1.value, draft2.value);
            }}
            onBlur={(e) => { debouncedSave.flush(); handleBioBlur(e, onClose); }}
            onKeyDown={(e) => handleKey(e as unknown as KeyboardEvent, false, true)}
          />
          <span class="vamp-bio__sep">{isAges ? '(' : '/'}</span>
          <input class="vamp-bio__input vamp-bio__input--half" value={draft2.value}
            placeholder={isAges ? 'looks' : 'all'}
            aria-label={isAges ? 'Apparent age' : 'Object pronoun'}
            onInput={(e) => {
              draft2.value = (e.target as HTMLInputElement).value;
              debouncedSave(draft1.value, draft2.value);
            }}
            onBlur={(e) => { debouncedSave.flush(); handleBioBlur(e, onClose); }}
            onKeyDown={(e) => handleKey(e as unknown as KeyboardEvent, true, false)}
          />
          {isAges && <span class="vamp-bio__sep">)</span>}
        </div>
      </div>
    );
  }

  const editable = isEdit || isCreatingName;
  return (
    <div
      class="vamp-bio__field"
      onDblClick={() => { if (editable) onActivate(); }}
      {...(editable ? buttonProps(onActivate, `Edit ${label.toLowerCase()}: ${display || 'empty'}`) : {})}
    >
      <span class="vamp-bio__label">{label}</span>
      <span class="vamp-bio__value">{display || '—'}</span>
    </div>
  );
}

function BioField({ label, field, bio, active, onActivate, onClose, onAdvance, onRetreat }: {
  label: string;
  field: keyof Bio;
  bio: Bio;
  active: boolean;
  onActivate: () => void;
  onClose: () => void;
  onAdvance: () => boolean;
  onRetreat: () => boolean;
}) {
  const draft = useSignal(bio[field] as string);
  const savedRef = useRef(bio[field] as string);
  const hasFocused = useRef(false);
  const isEdit = editMode.value;
  const isCreatingName = guideActive.value && isCreationPhase.value && creationStep.value === 'name';
  const value = bio[field] as string;

  const debouncedSave = useRef(
    charDebounce((val: string) => {
      savedRef.current = val;
      updateCharacter({ bio: { ...character.value.bio, [field]: val } });
    }, 3000)
  ).current;

  useFlushOnLeave(debouncedSave);

  if (!active) {
    draft.value = value;
    savedRef.current = value;
    hasFocused.current = false;
  }

  if (active) {
    return (
      <div class="vamp-bio__field">
        <span class="vamp-bio__label">{label}</span>
        <input class="vamp-bio__input" value={draft.value}
          aria-label={label}
          ref={(el) => { if (el && !hasFocused.current) { hasFocused.current = true; el.focus(); el.select(); } }}
          onInput={(e) => {
            const val = (e.target as HTMLInputElement).value;
            draft.value = val;
            debouncedSave(val);
          }}
          onBlur={(e) => { debouncedSave.flush(); handleBioBlur(e, onClose); }}
          onKeyDown={(e) => {
            const key = (e as unknown as KeyboardEvent).key;
            if (key === 'Enter') { debouncedSave.flush(); onClose(); }
            if (key === 'Escape') {
              debouncedSave.cancel();
              draft.value = savedRef.current;
              onClose();
            }
            if (key === 'Tab') {
              debouncedSave.flush();
              const moved = (e as unknown as KeyboardEvent).shiftKey ? onRetreat() : onAdvance();
              if (moved) e.preventDefault();
            }
          }}
        />
      </div>
    );
  }

  const editable = isEdit || isCreatingName;
  return (
    <div
      class="vamp-bio__field"
      onDblClick={() => { if (editable) onActivate(); }}
      {...(editable ? buttonProps(onActivate, `Edit ${label.toLowerCase()}: ${value || 'empty'}`) : {})}
    >
      <span class="vamp-bio__label">{label}</span>
      <span class="vamp-bio__value">{value || '—'}</span>
    </div>
  );
}


const BIO_FIELDS = [
  { type: 'dual', label: 'Ages', variant: 'ages' },
  { type: 'dual', label: 'Pronouns', variant: 'pronouns' },
  { type: 'single', label: 'Height', field: 'height' },
  { type: 'single', label: 'Weight', field: 'weight' },
  { type: 'single', label: 'Style', field: 'style' },
  { type: 'single', label: 'Occupation', field: 'occupation' },
] as const;

function BioSection({ bio }: { bio: Bio }) {
  const activeIndex = useSignal<number | null>(null);

  function activate(i: number) { activeIndex.value = i; }
  function close() { activeIndex.value = null; }
  function advance(current: number) {
    const next = current + 1;
    if (next >= BIO_FIELDS.length) return false;
    activeIndex.value = next;
    return true;
  }
  function retreat(current: number) {
    const prev = current - 1;
    if (prev < 0) return false;
    activeIndex.value = prev;
    return true;
  }

  return (
    <div class="vamp-bio">
      {BIO_FIELDS.map((f, i) =>
        f.type === 'dual' ? (
          <BioDualField key={f.label} label={f.label} bio={bio} variant={f.variant}
            active={activeIndex.value === i} onActivate={() => activate(i)} onClose={close}
            onAdvance={() => advance(i)} onRetreat={() => retreat(i)} />
        ) : (
          <BioField key={f.label} label={f.label} field={f.field} bio={bio}
            active={activeIndex.value === i} onActivate={() => activate(i)} onClose={close}
            onAdvance={() => advance(i)} onRetreat={() => retreat(i)} />
        )
      )}
    </div>
  );
}

function MetaLines({ char }: { char: CharacterState }) {
  const open = () => switchTab('character');
  return (
    <>
      <div class="vamp-identity__meta">
        <span class="vamp-identity__link" onClick={open} {...buttonProps(open)}>{char.playbook || 'No Playbook'}</span>
      </div>
      <div class="vamp-identity__meta">
        <span class="vamp-identity__link" onClick={open} {...buttonProps(open, `Age: ${char.ageBracket || 'unset'}`)}>{char.ageBracket || '?'}</span>
        {char.predatorType && (
          <>
            <span class="vamp-identity__sep">|</span>
            <span class="vamp-identity__link" onClick={open} {...buttonProps(open)}>{char.predatorType}</span>
          </>
        )}
      </div>
    </>
  );
}

/* Identity bio: full meta + 2×3 grid, or a one-line summary. Renders both so a height
   media query can force the summary on short screens regardless of the manual toggle. */
function BioBlock({ char }: { char: CharacterState }) {
  const collapsed = char.bioCollapsed ?? false;
  const pronouns = char.bio.pronouns.filter(Boolean).join('/');
  const head = [`BP ${char.bp}`, char.ageBracket, char.playbook].filter(Boolean).join(' ');
  const summary = pronouns ? `${head}, ${pronouns}` : head;
  return (
    <div class="vamp-bioblock" data-collapsed={collapsed ? 'true' : 'false'}>
      <button
        class="vamp-bioblock__toggle"
        onClick={() => updateCharacter({ bioCollapsed: !collapsed })}
        aria-label={collapsed ? 'Expand bio details' : 'Collapse bio details'}
        aria-expanded={!collapsed}
      >
        <span class="vamp-bioblock__bat" />
      </button>
      <div class="vamp-bioblock__summary">{summary || '—'}</div>
      <div class="vamp-bioblock__full">
        <MetaLines char={char} />
        <BioSection bio={char.bio} />
      </div>
    </div>
  );
}

function NameField({ name, isCreating }: { name: string; isCreating: boolean }) {
  const editing = useSignal(false);
  const draft = useSignal(name);
  const savedRef = useRef(name);
  const isEdit = editMode.value;

  const displayRef = useRef<HTMLDivElement>(null);

  const debouncedSave = useRef(
    charDebounce((text: string) => {
      savedRef.current = text;
      updateCharacter({ name: smartQuotes(text) });
    }, 3000)
  ).current;

  useFlushOnLeave(debouncedSave);

  /* Full name, always: shrink the font until it fits two lines rather than
     truncating or pushing the sidebar down. */
  useLayoutEffect(() => {
    const el = displayRef.current;
    if (!el) return;
    const MAX = 1.2, MIN = 0.65, STEP = 0.04;
    const fit = () => {
      let size = MAX;
      el.style.fontSize = `${size}rem`;
      for (let i = 0; i < 32 && size > MIN; i++) {
        const lh = parseFloat(getComputedStyle(el).lineHeight) || size * 18.4;
        /* Prefer wrapping to 2 lines over shrinking; names wrap only at spaces/hyphens, width check only shrinks a long unbreakable token instead of letting it overflow. */
        const fits = el.scrollHeight <= lh * 2 + 1 && el.scrollWidth <= el.clientWidth + 1;
        if (fits) break;
        size = Math.max(MIN, size - STEP);
        el.style.fontSize = `${size}rem`;
      }
    };
    let cancelled = false;
    let lastWidth = -1;
    /* Font tweaks change height, which are ignored to avoid a loop. */
    const ro = new ResizeObserver(entries => {
      const w = entries[0].contentRect.width;
      if (Math.abs(w - lastWidth) < 0.5) return;
      lastWidth = w;
      fit();
    });
    ro.observe(el);
    document.fonts?.ready.then(() => { if (!cancelled) fit(); });
    return () => { cancelled = true; ro.disconnect(); };
  }, [name, editing.value, isCreating]);

  if (!editing.value && !isCreating) {
    draft.value = name;
    savedRef.current = name;
  }

  if (isCreating || editing.value) {
    return (
      <input
        class="vamp-identity__name-input"
        type="text"
        placeholder="Inscribe a name..."
        aria-label="Character name"
        value={draft.value}
        onInput={(e) => {
          const text = (e.target as HTMLInputElement).value;
          draft.value = text;
          debouncedSave(text);
        }}
        onBlur={() => { debouncedSave.flush(); editing.value = false; }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { debouncedSave.flush(); editing.value = false; }
          if (e.key === 'Escape') {
            debouncedSave.cancel();
            draft.value = savedRef.current;
            editing.value = false;
          }
        }}
        autoFocus={!isCreating}
      />
    );
  }

  return (
    <div
      ref={displayRef}
      class="vamp-identity__name"
      onDblClick={() => { if (isEdit) editing.value = true; }}
      {...(isEdit ? buttonProps(() => { editing.value = true; }, `Edit name: ${name || 'Unnamed'}`) : {})}
    >{name || 'Unnamed'}</div>
  );
}

function PortraitToggle() {
  const min = portraitMinimized.value;
  return (
    <button
      class={`vamp-portrait-toggle ${min ? 'vamp-portrait-toggle--min' : ''}`}
      onClick={() => { portraitMinimized.value = !min; }}
      aria-label={min ? 'Expand portrait' : 'Minimize portrait'}
      aria-pressed={min}
    >
      <span class="vamp-portrait-toggle__bat" />
    </button>
  );
}

function MiniIdentityCard() {
  const char = character.value;
  const p = char.portraits[0];
  const meta = [char.playbook, char.ageBracket, `BP ${char.bp}`].filter(Boolean).join(' | ');
  return (
    <div class="vamp-identity__mini">
      <div class="vamp-identity__mini-pic">
        <PortraitToggle />
        {p
          ? <img src={p.url} alt={char.name} style={cropStyle(p)} />
          : <span class="vamp-identity__mini-placeholder">?</span>}
      </div>
      <div class="vamp-identity__mini-info">
        <div class="vamp-identity__mini-name">{char.name || 'Unnamed'}</div>
        <div class="vamp-identity__mini-meta">{meta}</div>
      </div>
    </div>
  );
}

/* Preact runs a parent's cleanups before its children's, so the sheet's save waits a
   microtask for the fields' own unmount flushes to reach the store first. */
function flushSaveAfterFields() {
  queueMicrotask(() => { void flushSave(); });
}

export function CharacterSheet({ slug }: { slug?: string }) {
  const loading = useSignal(false);
  const loadError = useSignal<string | null>(null);
  const isViewing = viewingOtherSheet.value;

  useEffect(() => {
    /* A superseded load's .finally is ignored, so every early exit must clear the spinner */
    loading.value = false;
    if (isViewing) return;
    if (!slug || slug === 'new') return;

    if (activeCharacterId.value === slug) {
      if (!character.value.creationComplete) startGuide();
      return flushSaveAfterFields;
    }

    loading.value = true;
    loadError.value = null;
    /* A superseded load still resolves; only the latest slug's load may touch this sheet */
    let stale = false;
    loadCharacter(slug)
      .then(() => {
        if (!stale && !character.value.creationComplete) {
          startGuide();
        }
      })
      .catch(err => { if (!stale) loadError.value = err instanceof Error ? err.message : String(err); })
      .finally(() => { if (!stale) loading.value = false; });
    return () => { stale = true; flushSaveAfterFields(); };
  }, [slug, isViewing]);

  /* Keyed on the URLs, not the slug: the slug changes before the async load lands. */
  const portraitUrls = character.value.portraits.map(p => p.url).join('\n');
  useEffect(() => {
    preloadPortraits(portraitUrls ? portraitUrls.split('\n') : []);
  }, [portraitUrls]);

  /* Canonicalize to /vamp/{code}/{rosterSlug}; replaceState is invisible to preact-router */
  const coterieCode = activeCoterie.value;
  /* Keyed on the slug prop, not activeCharacterId (stale mid-navigation and on /vamp/new) */
  const rosterSlug = coterieCode && slug && slug !== 'new'
    ? coterieState.value.members.find(m => m.characterId === slug)?.slug
    : undefined;
  useEffect(() => {
    if (isViewing || !coterieCode || !rosterSlug) return;
    const clean = `/vamp/${coterieCode}/${rosterSlug}`;
    if (window.location.pathname !== clean) {
      window.history.replaceState(null, '', clean);
    }
  }, [isViewing, coterieCode, rosterSlug]);

  const guideOn = isViewing ? false : guideActive.value;
  const guideStep = guideOn ? currentGuideStep.value : null;

  useEffect(() => {
    if (!guideOn || !guideStep) return;
    if (guideStep.rightTab) {
      switchTab(guideStep.rightTab);
      if (rightColumnMinimized.value) {
        rightColumnMinimized.value = false;
        requestAnimationFrame(() => {
          rightColumnWidth.value = rightColumnMaxWidth();
        });
      } else {
        rightColumnWidth.value = rightColumnMaxWidth();
      }
    } else {
      rightColumnWidth.value = MIN_RIGHT_WIDTH;
    }
    if (guideStep.contentTab !== null) {
      activeContentTab.value = guideStep.contentTab;
    }
    let forcedEditOn = false;
    if (guideStep.id === 'tour-clocks-debts' && !editMode.value) {
      editMode.value = true;
      forcedEditOn = true;
    }
    return () => {
      if (forcedEditOn) editMode.value = false;
    };
  }, [guideOn, guideStep?.id]);

  if (loading.value) {
    return <div class="vamp-loading">Materializing...</div>;
  }
  if (loadError.value) {
    return <div class="vamp-loading vamp-loading--error">Failed to load character: {loadError.value}</div>;
  }

  const char = character.value;
  document.title = char.name ? `Vamp: ${char.name}` : 'Vamp: Coterie Character Sheet';
  const hp = maxHP.value;
  const statMap = moveStatMap.value;
  const others = otherMoves.value;

  const isCreating = guideOn && isCreationPhase.value;
  const isTour = guideOn && isTourPhase.value;
  const step = creationStep.value;
  const zone = isCreating ? STEP_ZONE[step] : null;
  const guideZone: TourZone | null = guideStep?.zone as TourZone | null ?? null;
  const statsDualHighlight = isCreating && step === 'playbook' && stepComplete.value.playbook;
  const playMode = !editMode.value && !isCreating && !isViewing;

  const hLvl = hungerLevel(char.hunger);
  const hungerTip = `${hLvl.name}: ${hLvl.text}`;
  const bpTip = char.bp === 0
    ? `${hp} HP, no Blood Surges, no Powers, no feeding restrictions`
    : `${hp} HP, Blood Surge ${char.bp}/night, level ${char.bp} Powers`;
  const humanityTip = 'Touchscreens, digest food ~1hr. Blush of Life with Advantage.';
  const harmThreshold = Math.ceil(hp / 2);
  const harmTip = `${char.harm.superficial} Superficial & ${char.harm.aggravated} Aggravated. | At 0 HP: ≥${harmThreshold} Agg. = Final Death | <${harmThreshold} = Torpor`;

  const sidebarGuideSpotlight = isTour && guideStep?.id === 'tour-basic-moves';
  const sidebarSpotlight = zone === 'sidebar' || zone === 'beside-sidebar' || statsDualHighlight || sidebarGuideSpotlight;

  const sheetClass = [
    'vamp-sheet',
    guideOn && 'vamp-sheet--guided',
  ].filter(Boolean).join(' ');

  return (
    <div class={sheetClass}>
      {guideOn && <SpotlightOverlay />}
      {guideOn && <GuideCard />}
      {!isViewing && <SheetShortcuts />}
      {!isViewing && <ConsentCeremony />}

      <aside class={`vamp-sheet__sidebar ${sidebarSpotlight ? 'guide-spotlight' : ''}`}>
        <div class="vamp-identity">
          {!isCreating && portraitMinimized.value ? (
            <MiniIdentityCard />
          ) : (
            <>
              <NameField name={char.name} isCreating={isCreating && step === 'name'} />
              <div class="vamp-identity__portrait-wrap">
                {!isCreating && <PortraitToggle />}
                <PortraitEditor portraits={char.portraits} name={char.name} />
              </div>
              {isCreating ? (
                <>
                  <MetaLines char={char} />
                  <BioSection bio={char.bio} />
                </>
              ) : (
                <BioBlock char={char} />
              )}
            </>
          )}
        </div>

        <div class="vamp-stat-list">
          {STAT_ORDER.map(statName => {
            const value = char.stats[statName];
            const entry = statMap.find(e => e.statName === statName);
            const moves = entry?.moves ?? [];

            const isEdit = editMode.value && !isCreating;
            const canRoll = !isEdit && !isCreating && !isViewing;
            const cap = statCap.value;
            const handleStatRoll = (stat: typeof statName, e: MouseEvent) => {
              performRoll(stat, rollOptionsFromEvent(e));
            };
            return (
              <div class="vamp-stat" key={statName}>
                <div class="vamp-stat__header">
                  {isEdit && (
                    <button
                      class="vamp-stat__adj vamp-stat__adj--minus"
                      disabled={value <= -1}
                      onClick={() => adjustStat(statName, -1, cap)}
                    />
                  )}
                  <div
                    class={`vamp-stat__circle ${canRoll ? 'vamp-stat__circle--rollable' : ''}`}
                    onClick={canRoll ? (e) => handleStatRoll(statName, e) : undefined}
                    role={canRoll ? 'button' : undefined}
                    tabIndex={canRoll ? 0 : undefined}
                    aria-label={canRoll ? `Roll +${statName}` : undefined}
                  >
                    {isNaN(value) ? '+0' : value >= 0 ? `+${value}` : value}
                  </div>
                  {isEdit && (
                    <button
                      class="vamp-stat__adj vamp-stat__adj--plus"
                      disabled={value >= cap}
                      onClick={() => adjustStat(statName, 1, cap)}
                    />
                  )}
                  <div
                    class={`vamp-stat__name ${canRoll ? 'vamp-stat__name--rollable' : ''}`}
                    onClick={canRoll ? (e) => handleStatRoll(statName, e) : undefined}
                  >
                    {statName}
                  </div>
                </div>
                {moves.length > 0 && (
                  <ul class="vamp-stat__moves">
                    {moves.map(m => {
                      const adv = char.advancedMoves.includes(m.name);
                      return (
                        <li
                          key={m.name}
                          class={`vamp-stat__move ${adv ? 'vamp-stat__move--advanced' : ''}`}
                          onClick={() => openMove(m.name)}
                        >
                          <strong>{m.name}</strong>
                          {m.altStat && <span class="vamp-stat__alt"> ({m.altStat})</span>}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            );
          })}
        </div>

        {others.length > 0 && (
          <div class="vamp-sidebar__universal">
            <div class="vamp-stat__name">Other Basic Moves</div>
            <ul class="vamp-stat__moves vamp-stat__moves--universal">
              {others.map(m => {
                const adv = char.advancedMoves.includes(m);
                return (
                  <li
                    key={m}
                    class={`vamp-stat__move ${adv ? 'vamp-stat__move--advanced' : ''}`}
                    onClick={() => openMove(m)}
                  >
                    <strong>{m}</strong>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        <RollLog />

        {statsDualHighlight && (
          <div class="vamp-sidebar__creation-hint">
            <p>This is your <strong>stat panel</strong>. Your five stats and their linked <strong>Basic Moves</strong> live here.</p>
            <p>When you roll dice, you'll click these to add your stat bonus. Try picking a different Archetype on the right and watch the numbers change!</p>
          </div>
        )}
      </aside>

      <div class="vamp-sheet__right">

        <div class={`vamp-vitals ${guideStep?.id === 'tour-vitals' ? 'guide-spotlight' : ''}`}>
          <div class="vamp-vitals__grid">

            <SectionBox title="Blood Potency" legendTip={bpTip}>
              <BPTracker canRoll={playMode} />
            </SectionBox>

            <SectionBox title="Humanity" legendTip={humanityTip}>
              <HumanityTracker key={`${char.humanity}-${char.stains}`} canRoll={playMode} />
            </SectionBox>

            <SectionBox title="XP">
              <XPTracker />
            </SectionBox>

            <SectionBox title="Hunger" legendTip={hungerTip}>
              <HungerTracker canRoll={playMode} />
            </SectionBox>

            <SectionBox title="Harm" legendTip={harmTip}>
              <HarmTracker key={`${hp}-${char.harm.superficial}-${char.harm.aggravated}`} hp={hp} canRoll={playMode} />
            </SectionBox>

          </div>
        </div>

        <div class="vamp-sheet__content">
          <div class="vamp-toolbar-row">
            <div class={`vamp-modifier-float ${guideZone === 'toolbar-left' || guideStep?.id === 'tour-modifiers' ? 'guide-spotlight' : ''}`}>
              <SectionBox title="Modifiers">
                <ModifierBar />
              </SectionBox>
            </div>
            <div class={`vamp-scene-float ${guideZone === 'toolbar-right' || guideStep?.id === 'tour-scene-tools' ? 'guide-spotlight' : ''}`}>
              <SectionBox title="Tools">
                <SceneTools />
              </SectionBox>
            </div>
          </div>
          <div class={`vamp-content-area ${
            guideZone === 'content'
            || guideStep?.creationStep === 'disciplines'
            || guideStep?.creationStep === 'convictions'
            || guideStep?.id === 'tour-vitals'
              ? 'guide-spotlight' : ''
          }`}>
            <ContentTabs />
          </div>
        </div>
      </div>

      <RightColumn class={guideZone === 'right' || guideZone === 'beside-right' || guideZone === 'beside-right-center' || zone === 'right' || zone === 'beside-right' || zone === 'beside-right-center' ? 'guide-spotlight' : undefined}>
        <RightPanelContent />
      </RightColumn>
    </div>
  );
}
