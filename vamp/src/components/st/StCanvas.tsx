import { useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { stState, stDocExisted, setStLayout, seedStDefaults, addStNote, closeNoteTile, reopenNoteTile, setStRollMode } from '../../state/stState';
import { noteTitle, tilelessNotes, type StTile, type StRollMode } from '../../state/stStateLogic';
import {
  GRID_COLS, GRID_COLS_NARROW,
  reflowLayout, moveTile, resizeTile, addTile, removeTile, toggleMinimize,
  fitsAt, layoutRows, addableTypes, tileMeta, tileType, clampColSpan, clampRowSpan,
  type StTileType,
} from '../../state/stCanvasLogic';
import type { StRosterEntry } from '../../state/stRosterLogic';
import { PromptReferenceTile } from './tiles/PromptReferenceTile';
import { StNotesTile } from './tiles/StNotesTile';
import { HavenTile } from './tiles/HavenTile';
import { AllClocksTile } from './tiles/AllClocksTile';
import { InitiativeTile } from './tiles/InitiativeTile';
import { DebtTrackerTile } from './tiles/DebtTrackerTile';
import { RollLogTile } from './tiles/RollLogTile';
import { QuickRefTile } from './tiles/QuickRefTile';

function noteIdOf(tileId: string): string {
  return tileId.slice(tileId.indexOf(':') + 1);
}

/* Below this canvas width the grid drops to 8 columns. Measured on the canvas, so the fixed rail is netted out. */
const WIDE_MIN_PX = 960;
/* rem; ST_GRID_VERSION 2 */
const ROW_UNIT_REM = 4.5;
/* Empty rows below the lowest tile during a drag */
const DROP_HEADROOM = 6;

function remPx(): number {
  return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
}

function TileBody({ id, roster }: { id: string; roster: StRosterEntry[] }) {
  switch (tileType(id)) {
    case 'prompts': return <PromptReferenceTile />;
    case 'notes': return <StNotesTile noteId={noteIdOf(id)} />;
    case 'haven': return <HavenTile roster={roster} />;
    case 'clocks': return <AllClocksTile roster={roster} />;
    case 'initiative': return <InitiativeTile roster={roster} />;
    case 'debts': return <DebtTrackerTile roster={roster} />;
    case 'rolllog': return <RollLogTile />;
    case 'quickref': return <QuickRefTile />;
    default: return null;
  }
}

function CanvasTile({ tile, cols, stored, roster, resizing, onResizeStart, onResizeEnd, onResize, onCommitMove, onRemove, onToggleMin, onDragStart, onDragEnd }: {
  tile: StTile;
  cols: number;
  stored: StTile[];
  roster: StRosterEntry[];
  resizing: boolean;
  onResizeStart: (id: string) => void;
  onResizeEnd: () => void;
  onResize: (id: string, colSpan: number, rowSpan: number) => void;
  onCommitMove: (id: string, col: number, row: number) => void;
  onRemove: (id: string) => void;
  onToggleMin: (id: string) => void;
  onDragStart: () => void;
  onDragEnd: () => void;
}) {
  const ref = useRef<HTMLElement | null>(null);
  /* Forced to resolve before a re-grab, so a stale timer can't clobber the new drag */
  const settleRef = useRef<(() => void) | null>(null);
  const meta = tileMeta(tile.id);
  const interactive = cols === GRID_COLS; // placement and resize only at full width
  const isNotes = tileType(tile.id) === 'notes';

  /* An invalid drop snaps back to the anchor */
  function onHeadDown(e: PointerEvent) {
    if (e.button !== 0 || !interactive || (e.target as HTMLElement).closest('.vamp-st-tile__x, .vamp-st-tile__min')) return;
    const el = ref.current;
    const grid = el?.offsetParent as HTMLElement | null;
    if (!el || !grid) return;
    e.preventDefault();
    settleRef.current?.();
    onDragStart();

    const cellW = grid.clientWidth / GRID_COLS;
    const rowH = ROW_UNIT_REM * remPx();
    const baseLeft = el.offsetLeft, baseTop = el.offsetTop;
    const startX = e.clientX, startY = e.clientY;
    let target: { col: number; row: number } | null = null;

    el.classList.add('is-dragging');

    const move = (ev: PointerEvent) => {
      const left = baseLeft + (ev.clientX - startX);
      const top = baseTop + (ev.clientY - startY);
      el.style.insetInlineStart = `${left}px`;
      el.style.insetBlockStart = `${top}px`;
      const col = Math.max(1, Math.min(Math.round(left / cellW) + 1, GRID_COLS - tile.colSpan + 1));
      const row = Math.max(1, Math.round(top / rowH) + 1);
      const valid = fitsAt(stored, tile.id, col, row, GRID_COLS);
      target = valid ? { col, row } : null;
      el.classList.toggle('is-invalid', !valid);
    };

    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      onDragEnd();
      el.classList.remove('is-dragging', 'is-invalid');
      void el.offsetWidth; // flush the transition:none removal before animating the snap

      const committed = target && (target.col !== tile.col || target.row !== tile.row) ? target : null;
      const destLeft = committed ? (committed.col - 1) * cellW : baseLeft;
      const destTop = committed ? (committed.row - 1) * rowH : baseTop;
      el.style.insetInlineStart = `${destLeft}px`;
      el.style.insetBlockStart = `${destTop}px`;

      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        el.removeEventListener('transitionend', finish);
        if (settleRef.current === finish) settleRef.current = null;
        el.style.transition = 'none';
        el.style.insetInlineStart = '';
        el.style.insetBlockStart = '';
        if (committed) onCommitMove(tile.id, committed.col, committed.row);
        requestAnimationFrame(() => { el.style.transition = ''; });
      };
      settleRef.current = finish;
      el.addEventListener('transitionend', finish);
      const timer = window.setTimeout(finish, 240); // a zero-distance snap fires no transitionend
    };

    /* A cancelled gesture snaps back instead of committing the last previewed cell */
    const cancel = () => { target = null; up(); };

    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  }

  /* The rect freezes at grab */
  function onGripDown(e: PointerEvent) {
    if (e.button !== 0 || !interactive) return;
    e.preventDefault();
    e.stopPropagation();
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const unitW = rect.width / tile.colSpan;
    const unitH = rect.height / tile.rowSpan;
    const startX = e.clientX, startY = e.clientY;
    let lastC = tile.colSpan, lastR = tile.rowSpan;
    onResizeStart(tile.id);

    const move = (ev: PointerEvent) => {
      const nc = clampColSpan(tile.id, Math.round((rect.width + (ev.clientX - startX)) / unitW), cols);
      const nr = clampRowSpan(Math.round((rect.height + (ev.clientY - startY)) / unitH));
      if (nc !== lastC || nr !== lastR) { lastC = nc; lastR = nr; onResize(tile.id, nc, nr); }
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      onResizeEnd();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  const style = {
    '--c': String(tile.col),
    '--r': String(tile.row),
    '--w': String(tile.colSpan),
    '--h': String(tile.min ? 1 : tile.rowSpan),
  } as Record<string, string>;

  const label = isNotes
    ? (noteTitle(stState.value.notes.find(n => n.id === noteIdOf(tile.id))?.text ?? '') || 'ST Notes')
    : (meta?.label ?? tile.id);

  /* Closing keeps the note for the reopen list; deletion lives behind the editor's trash control */
  function handleRemove() {
    if (isNotes) closeNoteTile(noteIdOf(tile.id));
    else onRemove(tile.id);
  }

  return (
    <section ref={ref} class={`vamp-st-tile ${resizing ? 'is-resizing' : ''} ${tile.min ? 'is-minimized' : ''}`} style={style}>
      <header class="vamp-st-tile__head" onPointerDown={onHeadDown} style={{ cursor: interactive ? 'grab' : 'default' }}>
        <span class="vamp-st-tile__grip" aria-hidden="true">⠿</span>
        <span class="vamp-st-tile__title">{label}</span>
        <button
          class="vamp-st-tile__min"
          onClick={() => onToggleMin(tile.id)}
          aria-label={tile.min ? `Expand ${label} tile` : `Minimize ${label} tile`}
          aria-expanded={!tile.min}
        >
          <svg viewBox="0 0 12 12" width="12" height="12" class={tile.min ? '' : 'is-open'}>
            <path d="M2 4 L6 8 L10 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
        <button
          class="vamp-st-tile__x"
          onClick={handleRemove}
          aria-label={isNotes ? `Close ${label} tile (keeps the note)` : `Remove ${label} tile`}
          title={isNotes ? 'Close tile — the note is kept, reopen it from + ADD TILE' : undefined}
        >×</button>
      </header>
      <div class="vamp-st-tile__body">
        <TileBody id={tile.id} roster={roster} />
      </div>
      {interactive && !tile.min && (
        <span class="vamp-st-tile__resize" onPointerDown={onGripDown} title="Drag to resize" role="separator" aria-label="Resize tile" />
      )}
    </section>
  );
}

/* Renders in the global header on the ST route */
export function AddTilePicker() {
  const open = useSignal(false);
  const st = stState.value;
  const tiles = st.layout;
  const options = addableTypes(tiles);
  const closedNotes = tilelessNotes(st.notes, tiles);

  return (
    <div class="vamp-st-add">
      <button class="vamp-st-btn vamp-st-add__btn" onClick={() => { open.value = !open.value; }} aria-expanded={open.value}>
        + ADD TILE
      </button>
      {open.value && (
        <div class="vamp-st-add__menu">
          <button class="vamp-st-add__item" onClick={() => { addStNote(); open.value = false; }}>+ ST Note</button>
          {options.map(t => (
            <button
              key={t}
              class="vamp-st-add__item"
              onClick={() => { setStLayout(addTile(tiles, t as StTileType, GRID_COLS)); open.value = false; }}
            >{tileMeta(t)?.label ?? t}</button>
          ))}
          {closedNotes.length > 0 && (
            <>
              <span class="vamp-st-add__heading">Reopen note</span>
              {closedNotes.map(n => (
                <button
                  key={n.id}
                  class="vamp-st-add__item vamp-st-add__item--reopen"
                  onClick={() => { reopenNoteTile(n.id); open.value = false; }}
                >{n.title}</button>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

const ST_ROLL_MODE_META: { id: StRollMode; label: string; title: string }[] = [
  { id: 'public', label: 'Public', title: 'Your rolls post to the shared log, attributed to the Storyteller' },
  { id: 'secret', label: 'Secret', title: 'Players see only “Storyteller rolled something.” — no dice or total' },
  { id: 'hidden', label: 'Hidden', title: 'The roll stays on your screen only; nothing is shared' },
];

export function StRollModeToggle() {
  const mode = stState.value.stRollMode;
  return (
    <div class="vamp-st-rollmode" role="group" aria-label="Storyteller roll visibility">
      <span class="vamp-st-rollmode__label" aria-hidden="true">Rolls</span>
      {ST_ROLL_MODE_META.map(m => (
        <button
          key={m.id}
          class={`vamp-st-rollmode__btn ${mode === m.id ? 'is-active' : ''}`}
          title={m.title}
          aria-pressed={mode === m.id}
          onClick={() => setStRollMode(m.id)}
        >{m.label}</button>
      ))}
    </div>
  );
}

export function StCanvas({ roster }: { roster: StRosterEntry[] }) {
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const cols = useSignal(GRID_COLS);
  const resizingId = useSignal<string | null>(null);
  const interacting = useSignal(false);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(entries => {
      const w = entries[0]?.contentRect.width ?? 0;
      cols.value = w >= WIDE_MIN_PX ? GRID_COLS : GRID_COLS_NARROW;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /* Seed only when no stState doc exists; a persisted empty layout means the canvas was cleared on purpose */
  useEffect(() => {
    if (!stDocExisted.value && stState.value.layout.length === 0) seedStDefaults();
  }, []);

  const stored = stState.value.layout;
  /* The narrow view repacks for display only, never persisted */
  const display = cols.value >= GRID_COLS ? stored : reflowLayout(stored, cols.value);
  /* Headroom rows appear only mid-interaction, so there's no dead scroll at rest */
  const rows = layoutRows(display) + (interacting.value ? DROP_HEADROOM : 0);

  return (
    <div class="vamp-st-canvas" ref={canvasRef}>
      {display.length === 0 ? (
        <p class="vamp-st-canvas__empty">Every tile is put away. Add one to set the table.</p>
      ) : (
        <div class={`vamp-st-canvas__grid ${interacting.value ? 'is-active' : ''}`} style={{ '--st-rows': String(rows), '--st-cols': String(cols.value), '--st-row-unit': `${ROW_UNIT_REM}rem` } as Record<string, string>}>
          {/* Commits read the LIVE layout: the settle timer fires after render, so a stale `stored` could resurrect a removed tile */}
          {display.map(t => (
            <CanvasTile
              key={t.id}
              tile={t}
              cols={cols.value}
              stored={stored}
              roster={roster}
              resizing={resizingId.value === t.id}
              onResizeStart={(id) => { resizingId.value = id; interacting.value = true; }}
              onResizeEnd={() => { resizingId.value = null; interacting.value = false; }}
              onResize={(id, c, r) => setStLayout(resizeTile(stState.value.layout, id, c, r, GRID_COLS))}
              onCommitMove={(id, c, r) => setStLayout(moveTile(stState.value.layout, id, c, r, GRID_COLS))}
              onRemove={(id) => setStLayout(removeTile(stState.value.layout, id))}
              onToggleMin={(id) => setStLayout(toggleMinimize(stState.value.layout, id, GRID_COLS))}
              onDragStart={() => { interacting.value = true; }}
              onDragEnd={() => { interacting.value = false; }}
            />
          ))}
        </div>
      )}
    </div>
  );
}
