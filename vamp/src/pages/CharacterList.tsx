import { useEffect } from 'preact/hooks';
import { useSignal } from '@preact/signals';
import { route } from 'preact-router';
import {
  characterList,
  loadCharacterList,
  createCharacter,
  deleteCharacter,
  OfflineDeleteError,
  activeCharacterId,
  maxCharacters,
  loadMyChronicles,
  type StClaimStatus,
} from '../state/persistence';
import { vampConfirm } from '../state/dialog';
import { showToast } from '../state/toasts';
import { ChroniclesColumn, StorytellerClaimEntry, readStCodes, writeStCodes } from '../components/st/StorytellerHome';

let creating = false;

export function CharacterList() {
  const loading = useSignal(true);
  const deleting = useSignal<string | null>(null);
  const chronicles = useSignal<StClaimStatus[]>([]);

  /* Add-only, so an offline code is never dropped */
  async function refreshChronicles() {
    await loadChronicles(false);
  }

  async function loadChronicles(seatedOnly: boolean) {
    const found = await loadMyChronicles(readStCodes(), seatedOnly);
    writeStCodes([...new Set([...readStCodes(), ...found.map(s => s.code)])]);
    chronicles.value = found;
  }

  useEffect(() => {
    activeCharacterId.value = null;
    document.title = 'Vamp: Coterie Character Sheet';
    Promise.all([
      loadCharacterList(),
      refreshChronicles().catch(() => { /* degrades internally */ }),
    ]).finally(() => { loading.value = false; });
  }, []);

  /* Players consent on other devices, so a seated Storyteller's counts refresh on return to the tab, throttled */
  useEffect(() => {
    let last = Date.now();
    let busy = false;
    const onReturn = () => {
      if (document.visibilityState !== 'visible' || !navigator.onLine || busy || Date.now() - last < 10_000) return;
      if (!chronicles.peek().some(c => c.isStoryteller)) return;
      last = Date.now();
      busy = true;
      loadChronicles(true).catch(() => { /* degrades internally */ }).finally(() => { busy = false; });
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, []);

  if (loading.value) {
    return <div class="vamp-loading">Materializing...</div>;
  }

  const list = characterList.value;

  async function handleCreate() {
    /* createCharacter counts existing sheets before writing, so a double-click passes the cap twice */
    if (creating) return;
    creating = true;
    try {
      const id = await createCharacter();
      route(`/vamp/${id}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to create character', 'error');
    } finally {
      creating = false;
    }
  }

  async function handleDelete(id: string) {
    const ok = await vampConfirm(
      "Are you sure you want to delete this character? They'll meet Final Death and be gone forever!",
      { title: 'Final Death', confirmLabel: 'Delete', cancelLabel: 'Cancel' },
    );
    if (!ok) return;
    deleting.value = id;
    try {
      await deleteCharacter(id);
    } catch (err) {
      if (err instanceof OfflineDeleteError) showToast(err.message, 'warning');
      else showToast('Failed to delete character.', 'error');
    } finally {
      deleting.value = null;
    }
  }

  const characters = (
    <>
      {list.length === 0 && (
        <div class="vamp-character-list__empty">
          No characters yet. Create one below.
        </div>
      )}

      {list.map(c => (
        <div class="vamp-character-list__card" key={c.id} onClick={() => route(`/vamp/${c.id}`)}>
          <button
            class="vamp-character-list__delete"
            onClick={(e) => {
              e.stopPropagation();
              handleDelete(c.id);
            }}
            disabled={deleting.value === c.id}
            aria-label={`Delete ${c.name || 'character'}`}
          >
            {deleting.value === c.id ? '...' : (
              <svg viewBox="0 0 16 16" width="10" height="10" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
                <line x1="2" y1="2" x2="14" y2="14" />
                <line x1="14" y1="2" x2="2" y2="14" />
              </svg>
            )}
          </button>
          {c.portraitUrl && (
            <img
              class="vamp-character-list__portrait"
              src={c.portraitUrl}
              alt=""
              loading="lazy"
            />
          )}
          <div>
            {/* The link is the name, not the card, since the card also holds the delete button */}
            <div
              class="vamp-character-list__name"
              role="link"
              tabIndex={0}
              aria-label={[c.name || 'Unnamed', c.playbook, c.ageBracket].filter(Boolean).join(', ')}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                route(`/vamp/${c.id}`);
              }}
            >{c.name || 'Unnamed'}</div>
            <div class="vamp-character-list__playbook">
              {[c.playbook, c.ageBracket].filter(Boolean).join(' · ')}
            </div>
          </div>
        </div>
      ))}

      {list.length < maxCharacters() && (
        <div
          class="vamp-character-list__new"
          role="button"
          tabIndex={0}
          onClick={handleCreate}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            handleCreate();
          }}
        >
          + New Character
        </div>
      )}

      {list.length >= maxCharacters() && (
        <div class="vamp-character-list__limit">
          Character limit reached ({maxCharacters()})
        </div>
      )}
    </>
  );

  if (chronicles.value.length > 0) {
    return (
      <div class="vamp-home vamp-home--split">
        <section class="vamp-home__col">
          <h2 class="vamp-home__col-title">Your <em><strong>Coterie</strong></em> Vamps</h2>
          {characters}
        </section>
        <ChroniclesColumn chronicles={chronicles.value} onChange={refreshChronicles} />
      </div>
    );
  }

  return (
    <div class="vamp-character-list">
      <h2 style={{ fontFamily: 'var(--v-font-display)', color: 'var(--v-text-accent)', marginBottom: '1.5rem', textAlign: 'center', fontSize: '2rem' }}>
        Your <em><strong>Coterie</strong></em> Vamps
      </h2>
      {characters}
      <StorytellerClaimEntry onChange={refreshChronicles} />
    </div>
  );
}
