import { useEffect, useLayoutEffect } from 'preact/hooks';
import { effect, useSignal } from '@preact/signals';
import { route } from 'preact-router';
import { auth } from '../firebase';
import { loadCoterie, stopCoterieListener, readStorytellerGate, subscribeStRoster, activeCoterie } from '../state/persistence';
import { coterieState } from '../state/coterie';
import { loadStState, flushStState, resetStState, stDashboardActive, stState } from '../state/stState';
import { theme } from '../state/theme';
import { cycleTheme } from '../state/themeCycle';
import { applyCustomTheme, clearCustomTheme } from '../themes/customTheme';
import { isStorytellerOf, type StRosterEntry } from '../state/stRosterLogic';
import { showToast } from '../state/toasts';
import { isTypingContext } from '../utils/isTypingContext';
import { activeDialog } from '../state/dialog';
import { settingsOpen, settingsTab } from '../state/settings';
import { StRosterRail } from '../components/st/StRosterRail';
import { StCanvas } from '../components/st/StCanvas';

/* Gated on storytellerUid == uid; a non-ST is bounced home */
export function StDashboard({ coterieCode }: { coterieCode?: string }) {
  const resolving = useSignal(true);
  const error = useSignal<string | null>(null);
  const code = useSignal('');
  const roster = useSignal<StRosterEntry[]>([]);

  useEffect(() => {
    if (!coterieCode) return;
    let cancelled = false;
    const c = coterieCode.trim().toUpperCase();
    resolving.value = true;
    error.value = null;
    roster.value = [];
    let stopRoster: (() => void) | null = null;
    let unsubRoster: (() => void) | null = null;

    (async () => {
      const uid = auth.currentUser?.uid ?? null;
      const gate = await readStorytellerGate(c);
      if (cancelled) return;
      if (!gate.exists) { error.value = `No Coterie found with code “${c}”.`; resolving.value = false; return; }
      if (!isStorytellerOf(gate.storytellerUid, uid)) {
        showToast("You're not the Storyteller of this Coterie.", 'warning');
        route('/vamp/', true);
        return;
      }
      code.value = c;
      document.title = `Storyteller: ${gate.typeName || c}`;
      await loadCoterie(c);
      await loadStState(c);
      if (cancelled) return;
      /* Keyed on member IDs, so summary-only updates (Hunger, name) don't churn listeners */
      let memberKey: string | null = null;
      stopRoster = effect(() => {
        if (activeCoterie.value !== c) return;
        const members = coterieState.value.members;
        const key = members.map(m => m.characterId).join('|');
        if (key === memberKey) return;
        memberKey = key;
        unsubRoster?.();
        unsubRoster = subscribeStRoster(members, uid!, r => {
          roster.value = r;
          resolving.value = false;
        });
      });
    })().catch(err => {
      if (!cancelled) { error.value = err instanceof Error ? err.message : String(err); resolving.value = false; }
    });

    return () => {
      cancelled = true;
      stopRoster?.();
      unsubRoster?.();
      flushStState();   // commits pending edits before the reset
      resetStState();
      stopCoterieListener();
    };
  }, [coterieCode]);

  /* A kick-vote or step-down in another tab clears storytellerUid; bounce rather than strand a dead dashboard */
  useEffect(() => effect(() => {
    const stUid = coterieState.value.storytellerUid;
    if (resolving.value || !code.value || activeCoterie.value !== code.value) return;
    if (!isStorytellerOf(stUid, auth.currentUser?.uid ?? null)) {
      showToast("You're no longer the Storyteller of this Coterie.", 'warning');
      route('/vamp/', true);
    }
  }), []);

  /* Reskins only /st; the lifecycle effect defers while mounted, and cleanup restores the device theme */
  useLayoutEffect(() => {
    const dispose = effect(() => {
      const ct = stState.value.theme;
      if (ct) applyCustomTheme(ct); else clearCustomTheme(theme.value);
    });
    return () => { dispose(); clearCustomTheme(theme.value); };
  }, []);

  /* Declared AFTER the theme effect: cleanups run in declaration order, so this flips false last
     and customThemeLifecycle re-applies the player theme before the next paint. */
  useLayoutEffect(() => {
    stDashboardActive.value = true;
    return () => { stDashboardActive.value = false; };
  }, []);

  /* T cycles the theme on /st (−/+/F bind globally in TextRocker); the shared cycleTheme keeps one model */
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (isTypingContext(e.target) || activeDialog.value) return;
      if (settingsOpen.value && settingsTab.value !== 'keys') return;
      if (e.key.toLowerCase() !== 't') return;
      cycleTheme();
      e.preventDefault();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  /* Device-local display preference, not stState */
  const railW = useSignal(Math.min(28, Math.max(16, parseFloat(localStorage.getItem('vamp-st-rail-w') ?? '') || 16)));
  function onSplitDown(e: PointerEvent) {
    e.preventDefault();
    const startX = e.clientX, startW = railW.value;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const move = (ev: PointerEvent) => {
      railW.value = Math.min(28, Math.max(16, startW + (ev.clientX - startX) / rem));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      localStorage.setItem('vamp-st-rail-w', railW.value.toFixed(2));
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  if (resolving.value) return <div class="vamp-loading">Materializing the table...</div>;
  if (error.value) return <div class="vamp-loading vamp-loading--error">{error.value}</div>;

  return (
    <div class="vamp-st-dash">
      <div class="vamp-st__body" style={{ gridTemplateColumns: `${railW.value}rem auto minmax(0, 1fr)` }}>
        <StRosterRail code={code.value} roster={roster.value} />
        <div
          class="vamp-st__split"
          onPointerDown={onSplitDown}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize roster rail"
          title="Drag to resize"
        />
        <section class="vamp-st__stage" aria-label="Dashboard canvas">
          <StCanvas roster={roster.value} />
          <div class="vamp-st-guard" role="status">
            <p>The Storyteller’s table needs more room.</p>
          </div>
        </section>
      </div>
    </div>
  );
}
