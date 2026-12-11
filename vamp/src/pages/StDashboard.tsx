import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { effect, useComputed, useSignal } from '@preact/signals';
import { route } from 'preact-router';
import { auth, authUid } from '../firebase';
import { loadCoterie, coterieLoadGeneration, stopCoterieListener, readStorytellerGate, subscribeStRoster, activeCoterie } from '../state/persistence';
import { coterieState } from '../state/coterie';
import { stFinishRemovals } from '../state/stHaven';
import { loadStState, stLoadGeneration, flushStState, resetStState, recoverStListener, stDashboardActive, stLiveCode, stState } from '../state/stState';
import { theme } from '../state/theme';
import { cycleTheme } from '../state/themeCycle';
import { applyCustomTheme, clearCustomTheme } from '../themes/customTheme';
import { isStorytellerOf, reuseRoster, withLiveIdentity, type StRosterEntry } from '../state/stRosterLogic';
import { showToast } from '../state/toasts';
import { isTypingContext } from '../utils/isTypingContext';
import { activeDialog } from '../state/dialog';
import { settingsOpen, settingsTab } from '../state/settings';
import { StRosterRail } from '../components/st/StRosterRail';
import { StCanvas } from '../components/st/StCanvas';

const GONE_MSG = 'This Coterie no longer exists.';
const NOT_ST_MSG = "You're no longer the Storyteller of this Coterie.";
const RELOAD_MSG = "Lost this Coterie's table. Reload to try again.";

/* Gated on a verified email and storytellerUid == uid; a non-ST is bounced home */
export function StDashboard({ coterieCode }: { coterieCode?: string }) {
  const resolving = useSignal(true);
  const error = useSignal<string | null>(null);
  const code = useSignal('');
  const roster = useSignal<StRosterEntry[]>([]);
  /* True only while the shared Coterie context and stState both belong to `code` */
  const live = useSignal(false);
  const bounced = useRef(false);
  /* Bumped in a layout cleanup: Preact defers passive cleanup, so an outgoing load can still route or reload */
  const epoch = useRef(0);
  useLayoutEffect(() => () => {
    epoch.current++;
    live.value = false;
    flushStState();
  }, [coterieCode]);

  function bounce(msg: string) {
    if (bounced.current) return;
    bounced.current = true;
    showToast(msg, 'warning');
    route('/vamp/', true);
  }

  useEffect(() => {
    if (!coterieCode) return;
    const mine = epoch.current;
    let torn = false;
    const isStale = () => torn || epoch.current !== mine;
    const c = coterieCode.trim().toUpperCase();
    resolving.value = true;
    error.value = null;
    roster.value = [];
    live.value = false;
    bounced.current = false;
    let stopRoster: (() => void) | null = null;
    let unsubRoster: (() => void) | null = null;
    let stopWatch: (() => void) | null = null;
    let stopAuth: (() => void) | null = null;
    /* Generations of the loads this mount started */
    let coterieGen: number | null = null;
    let stGen: number | null = null;
    const leave = (msg: string) => { if (!isStale()) bounce(msg); };
    const fail = (msg: string) => {
      if (isStale()) return;
      live.value = false;
      error.value = msg;
      resolving.value = false;
    };
    const user = auth.currentUser;
    const uid = user?.uid ?? null;

    /* Another tab's sign-in swaps the account under this page; its unsaved edits must not reach the new account */
    stopAuth = effect(() => {
      void authUid.value;
      if ((auth.currentUser?.uid ?? null) === uid) return;
      if (stGen !== null) resetStState(stGen);
      leave('You switched accounts, so the Storyteller dashboard closed.');
    });

    /* One re-acquire per mount, shared by a superseded load and a swapped context, so two loaders can't ping-pong */
    let retryLeft = true;

    /* The gate read comes first, so a deleted Coterie or a lost seat bounces and never spends the retry */
    async function acquireCoterie(first: boolean, reacquire: boolean): Promise<boolean> {
      const gate = await readStorytellerGate(c);
      if (isStale()) return false;
      if (!gate.exists) {
        if (first) fail(`No Coterie found with code “${c}”.`); else leave(GONE_MSG);
        return false;
      }
      if (!isStorytellerOf(gate.storytellerUid, uid)) {
        leave(first ? "You're not the Storyteller of this Coterie." : NOT_ST_MSG);
        return false;
      }
      if (reacquire) {
        if (!retryLeft) { fail(RELOAD_MSG); return false; }
        retryLeft = false;
      }
      document.title = `Storyteller: ${gate.typeName || c}`;
      const load = loadCoterie(c);
      coterieGen = coterieLoadGeneration();
      const result = await load;
      if (isStale()) return false;
      if (result === 'missing') { leave(GONE_MSG); return false; }
      if (result === 'superseded') return acquireCoterie(first, true);
      return true;
    }

    (async () => {
      if (!user?.emailVerified) {
        leave('Storytellers must link a verified email first.');
        return;
      }
      if (!await acquireCoterie(true, false)) return;
      code.value = c;
      const stLoad = loadStState(c);
      stGen = stLoadGeneration();
      const st = await stLoad;
      if (isStale()) return;
      if (st !== 'loaded') {
        fail(st === 'denied'
          ? "This Storyteller dashboard refused to open. If you just claimed the seat, reload in a moment."
          : "Couldn't load your Storyteller dashboard. Reload to try again.");
        return;
      }
      live.value = true;
      void stFinishRemovals();

      /* Another load, a reset, or the Coterie's deletion can swap the shared context */
      stopWatch = effect(() => {
        if (activeCoterie.value === c || !live.peek()) return;
        live.value = false;
        queueMicrotask(() => {
          acquireCoterie(false, true)
            .then(ok => {
              if (!ok || isStale()) return;
              if (activeCoterie.value === c) live.value = true; else fail(RELOAD_MSG);
            })
            .catch(err => fail(err instanceof Error ? err.message : String(err)));
        });
      });

      /* Keyed on member IDs and the claim, so summary-only updates (Hunger, name) don't churn listeners; identity joins at render */
      let memberKey: string | null = null;
      stopRoster = effect(() => {
        if (activeCoterie.value !== c) return;
        const { members, stClaimId } = coterieState.value;
        const key = `${stClaimId ?? ''}/${members.map(m => m.characterId).join('|')}`;
        if (key === memberKey) return;
        memberKey = key;
        unsubRoster?.();
        unsubRoster = subscribeStRoster(members, uid!, stClaimId, r => {
          roster.value = reuseRoster(roster.peek(), r);
          resolving.value = false;
        });
      });
    })().catch(err => fail(err instanceof Error ? err.message : String(err)));

    /* Shared state is torn down only while this load still owns it, so a newer route's load survives */
    return () => {
      torn = true;
      stopAuth?.();
      stopWatch?.();
      stopRoster?.();
      unsubRoster?.();
      if (stGen !== null) {
        flushStState();
        resetStState(stGen);
      }
      if (coterieGen !== null) stopCoterieListener(coterieGen);
    };
  }, [coterieCode]);

  useEffect(() => {
    const dispose = effect(() => { stLiveCode.value = live.value ? code.value : null; });
    return () => { dispose(); stLiveCode.value = null; };
  }, []);

  /* A kick-vote or step-down in another tab clears storytellerUid; bounce rather than strand a dead dashboard */
  useEffect(() => effect(() => {
    const stUid = coterieState.value.storytellerUid;
    if (!live.value || activeCoterie.value !== code.value) return;
    if (!isStorytellerOf(stUid, auth.currentUser?.uid ?? null)) bounce(NOT_ST_MSG);
    else void recoverStListener();
  }), []);

  /* Fresh array only when an entry really changed, so unrelated Coterie snapshots don't re-render every tile */
  const viewRef = useRef<StRosterEntry[]>([]);
  const view = useComputed(() => {
    viewRef.current = reuseRoster(viewRef.current, withLiveIdentity(roster.value, coterieState.value.members));
    return viewRef.current;
  });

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
    if (e.button !== 0) return;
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
        <StRosterRail code={code.value} roster={view.value} />
        <div
          class="vamp-st__split"
          onPointerDown={onSplitDown}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize roster rail"
          title="Drag to resize"
        />
        <section class="vamp-st__stage" aria-label="Dashboard canvas">
          <StCanvas roster={view.value} />
          <div class="vamp-st-guard" role="status">
            <p>The Storyteller’s table needs more room.</p>
          </div>
        </section>
      </div>
    </div>
  );
}
