import { useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { stState, setStInitiative } from '../../../state/stState';
import { coterieState } from '../../../state/coterie';
import { stSetMemberInitiative, liveTarget, type StWriteTarget } from '../../../state/stHaven';
import { showToast } from '../../../state/toasts';
import {
  addOpponent, renameOpponent, setOpponentTpr, removeOpponent, setTurnPosition,
  nextTurn, prevTurn, mergeLadder, resolveTurn, keepCurrent, clampTpr, MAX_TPR,
  type InitiativeState,
  type PcLadderInput, type LadderRow,
} from '../../../state/stInitiativeLogic';
import type { StRosterEntry } from '../../../state/stRosterLogic';

type PcRowT = Extract<LadderRow, { kind: 'pc' }>;
type NpcRowT = Extract<LadderRow, { kind: 'npc' }>;

const fmtInit = (n: number | null) => (n == null ? '' : String(n));

/* How long a saved draft waits for the snapshot to match before the live value takes over */
const SETTLE_MS = 4000;
/* A save unanswered this long stops holding up the corrections behind it */
const SAVE_STALL_MS = 8000;

interface PendingInit { value: number | null; written: boolean; timer?: ReturnType<typeof setTimeout> }
interface QueuedInit { p: PendingInit; target: StWriteTarget | null; characterId: string; name: string }

/* Initiative is table-owned: the ST edits it here and the player's SceneTools edits the same value */
function PcRow({ row, current }: { row: PcRowT; current: boolean }) {
  const draft = useSignal(fmtInit(row.initiative));
  const editing = useRef(false);
  const rowRef = useRef(row);
  rowRef.current = row;
  /* The newest sent value; it shows until its write resolves and the snapshot matches, or SETTLE_MS passes */
  const pending = useRef<PendingInit | null>(null);
  /* One save runs at a time, so a quick correction can't land before the value it corrects; a newer commit replaces the waiting one */
  const sending = useRef(false);
  const waiting = useRef<QueuedInit | null>(null);

  const settle = (p: PendingInit) => {
    if (pending.current !== p) return;
    clearTimeout(p.timer);
    pending.current = null;
    if (!editing.current) draft.value = fmtInit(rowRef.current.initiative);
  };
  if (pending.current?.written && row.initiative === pending.current.value) settle(pending.current);
  if (!editing.current && !pending.current) draft.value = fmtInit(row.initiative);
  useEffect(() => () => clearTimeout(pending.current?.timer), []);

  function commit() {
    if (!editing.current) return; // the blur after an Enter commit is a no-op
    editing.current = false;
    const t = draft.value.trim();
    const parsed = t === '' ? null : Math.trunc(Number(t));
    const n = parsed !== null && Number.isFinite(parsed) ? parsed : null;
    const intended = pending.current ? pending.current.value : row.initiative;
    if (n === intended) { draft.value = fmtInit(n); return; }
    if (pending.current) clearTimeout(pending.current.timer);
    const p: PendingInit = { value: n, written: false };
    pending.current = p;
    draft.value = fmtInit(n);
    waiting.current = { p, target: liveTarget(), characterId: row.characterId, name: row.name };
    pump();
  }

  function pump() {
    const q = waiting.current;
    if (sending.current || !q) return;
    waiting.current = null;
    sending.current = true;
    const { p, name } = q;
    const who = name ? `${name}'s` : 'that';
    let advanced = false;
    const advance = () => {
      if (advanced) return;
      advanced = true;
      sending.current = false;
      pump();
    };
    const stall = setTimeout(() => {
      showToast(`Still saving ${who} Initiative. Check your connection.`, 'warning');
      advance();
    }, SAVE_STALL_MS);
    void stSetMemberInitiative(q.characterId, p.value, q.target, () => pending.current === p).then(ok => {
      clearTimeout(stall);
      advance();
      if (pending.current !== p) return;
      if (!ok) {
        settle(p);
        showToast(`Couldn't save ${who} Initiative.`, 'warning');
        return;
      }
      p.written = true;
      if (rowRef.current.initiative === p.value) settle(p);
      else p.timer = setTimeout(() => settle(p), SETTLE_MS);
    });
  }

  const edge = row.accent ?? 'var(--v-border-accent)';
  return (
    <div
      class={`vamp-st-init__row vamp-st-init__row--pc ${current ? 'is-current' : ''}`}
      style={{ '--row-color': edge } as Record<string, string>}
      data-ladder-row
    >
      <span class="vamp-st-init__kind" title="Player character" aria-hidden="true">◆</span>
      <span class="vamp-st-init__name vamp-st-init__name--pc" title={row.name}>{row.name || 'Unnamed'}</span>
      <input
        class="vamp-input vamp-st-init__val" type="number" inputMode="numeric" value={draft.value}
        aria-label={`${row.name || 'Player'} initiative`}
        onFocus={() => { editing.current = true; }}
        onInput={(e) => { editing.current = true; draft.value = (e.target as HTMLInputElement).value; }}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') commit(); }}
      />
    </div>
  );
}

/* Every row of an opponent carries the shared controls, so any row edits the whole opponent */
function NpcRow({ row, current, dragging, onGripDown, apply }: {
  row: NpcRowT; current: boolean; dragging: boolean; onGripDown: (e: PointerEvent, turnId: string) => void;
  apply: (next: InitiativeState) => void;
}) {
  const confirmDel = useSignal(false);
  const init = () => stState.value.initiative;

  return (
    <div
      class={`vamp-st-init__row vamp-st-init__row--npc ${current ? 'is-current' : ''} ${dragging ? 'is-dragging' : ''}`}
      style={{ '--row-color': row.color } as Record<string, string>}
      data-ladder-row
    >
      <span
        class="vamp-st-init__grip" title="Drag to reorder this turn" aria-label="Drag to reorder"
        onPointerDown={(e) => onGripDown(e, row.turnId)}
      >⠿</span>
      <input
        class="vamp-input vamp-st-init__name" value={row.rawName} placeholder="Opponent" title={row.name}
        onInput={(e) => setStInitiative(renameOpponent(init(), row.opponentId, (e.target as HTMLInputElement).value))}
      />
      {row.badge && <span class="vamp-st-init__seq" aria-hidden="true">{row.badge}</span>}
      <span class="vamp-st-init__tpr" title="Turns Per Round: how many turns this opponent gets">
        <button class="vamp-st-init__step" aria-label="Fewer turns per round" onClick={() => apply(setOpponentTpr(init(), row.opponentId, row.tpr - 1))}>−</button>
        <span class="vamp-st-init__tpr-badge">TPR {row.tpr}</span>
        <button class="vamp-st-init__step" aria-label="More turns per round" disabled={row.tpr >= MAX_TPR} onClick={() => apply(setOpponentTpr(init(), row.opponentId, row.tpr + 1))}>+</button>
      </span>
      <button
        class={`vamp-st-btn vamp-st-btn--del ${confirmDel.value ? 'is-danger' : ''}`}
        onMouseLeave={() => { confirmDel.value = false; }}
        onClick={() => { confirmDel.value ? apply(removeOpponent(init(), row.opponentId)) : (confirmDel.value = true); }}
        aria-label={`Remove ${row.baseName || 'opponent'}`}
      >{confirmDel.value ? '?' : '×'}</button>
    </div>
  );
}

function AddForm({ apply }: { apply: (next: InitiativeState) => void }) {
  const name = useSignal('');
  const tpr = useSignal('1');

  function commit() {
    if (!name.value.trim()) return;
    apply(addOpponent(stState.value.initiative, name.value, clampTpr(Number(tpr.value))));
    name.value = '';
    tpr.value = '1';
  }

  return (
    <div class="vamp-st-init__add">
      <input
        class="vamp-input vamp-st-init__name" placeholder="Add opponent…" value={name.value}
        onInput={(e) => { name.value = (e.target as HTMLInputElement).value; }}
        onKeyDown={(e) => { if (e.key === 'Enter') commit(); }}
      />
      <input
        class="vamp-input vamp-st-init__tpr-input" type="number" inputMode="numeric" min={1} max={MAX_TPR} value={tpr.value}
        aria-label="Turns per round" title="Turns Per Round"
        onInput={(e) => { tpr.value = (e.target as HTMLInputElement).value; }}
        onKeyDown={(e) => { if (e.key === 'Enter') commit(); }}
      />
      <button class="vamp-st-btn vamp-st-btn--primary" disabled={!name.value.trim()} onClick={commit}>Add</button>
    </div>
  );
}

export function InitiativeTile({ roster }: { roster: StRosterEntry[] }) {
  const st = stState.value.initiative;
  const members = coterieState.value.members;
  const listRef = useRef<HTMLDivElement | null>(null);
  const dragTurnId = useSignal<string | null>(null);
  /* Insert index (0..count) in the merged list; -1 when not dragging */
  const dropIndex = useSignal(-1);

  const pcs: PcLadderInput[] = roster
    .filter(r => r.consented)
    .map(r => ({
      characterId: r.characterId,
      name: r.name,
      initiative: members.find(m => m.characterId === r.characterId)?.initiative ?? null,
      portraitUrl: r.portraitUrl,
      accent: r.themeAccent,
    }));

  const merged = mergeLadder(pcs, st);
  const count = merged.length;
  const keys = merged.map(r => r.key);
  const turn = resolveTurn(st, count, keys);
  const currentName = count ? (merged[turn].name || 'Unnamed') : '—';

  /* Drag handlers outlive the render that created them, so they read the live PC list here */
  const pcsRef = useRef(pcs);
  pcsRef.current = pcs;
  const apply = (next: InitiativeState) => setStInitiative(keepCurrent(stState.value.initiative, next, pcsRef.current));
  const findTurn = (turnId: string) => mergeLadder(pcsRef.current, stState.value.initiative).findIndex(r => r.kind === 'npc' && r.turnId === turnId);

  /* The whole ladder is a drop zone; the insert index comes from row midpoints */
  function onGripDown(e: PointerEvent, turnId: string) {
    const list = listRef.current;
    if (e.button !== 0 || !list || dragTurnId.value != null) return; // primary button only; ignore re-entrant grabs mid-drag
    e.preventDefault();
    dragTurnId.value = turnId;
    dropIndex.value = findTurn(turnId);

    const compute = (clientY: number) => {
      const els = Array.from(list.querySelectorAll<HTMLElement>('[data-ladder-row]'));
      let idx = els.length;
      for (let i = 0; i < els.length; i++) {
        const rect = els[i].getBoundingClientRect();
        if (clientY < rect.top + rect.height / 2) { idx = i; break; }
      }
      dropIndex.value = idx;
    };

    const move = (ev: PointerEvent) => compute(ev.clientY);
    const teardown = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      dragTurnId.value = null;
      dropIndex.value = -1;
    };
    const up = (ev: PointerEvent) => {
      compute(ev.clientY);
      const to = dropIndex.value;
      teardown();
      const from = findTurn(turnId);
      if (to < 0 || from < 0) return;
      /* Insert before the drop target; removing the dragged row shifts a later target down one. */
      const insertIndex = from < to ? to - 1 : to;
      apply(setTurnPosition(stState.value.initiative, pcsRef.current, turnId, insertIndex));
    };
    /* pointercancel aborts without committing; teardown still runs so listeners never leak */
    const cancel = () => teardown();
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  }

  const dragging = dragTurnId.value;
  const showLineAt = (i: number) => dragging != null && dropIndex.value === i;

  return (
    <div class="vamp-st-init">
      <div class="vamp-st-init__controls">
        <button class="vamp-st-btn" disabled={!count} onClick={() => setStInitiative(prevTurn(st, count, keys))} aria-label="Previous turn">‹ Prev</button>
        <div class="vamp-st-init__status">
          <span class="vamp-st-init__round">Round {st.round}</span>
          <span class="vamp-st-init__turn" title="Whose turn it is">{currentName}</span>
        </div>
        <button class="vamp-st-btn vamp-st-btn--primary" disabled={!count} onClick={() => setStInitiative(nextTurn(st, count, keys))} aria-label="Next turn">Next ›</button>
      </div>

      <div class={`vamp-st-init__list ${dragging != null ? 'is-dragging-active' : ''}`} ref={listRef}>
        {count ? merged.flatMap((r, i) => {
          const nodes = [];
          if (showLineAt(i)) nodes.push(<div key={`line:${i}`} class="vamp-st-init__dropline" aria-hidden="true" />);
          nodes.push(r.kind === 'pc'
            ? <PcRow key={r.key} row={r} current={i === turn} />
            : <NpcRow key={r.key} row={r} current={i === turn} dragging={dragging === r.turnId} onGripDown={onGripDown} apply={apply} />);
          if (i === count - 1 && showLineAt(count)) nodes.push(<div key="line:tail" class="vamp-st-init__dropline" aria-hidden="true" />);
          return nodes;
        }) : (
          <p class="vamp-st-tile__empty">No combatants yet. Consented players appear automatically; add opponents below.</p>
        )}
      </div>

      <AddForm apply={apply} />
    </div>
  );
}
