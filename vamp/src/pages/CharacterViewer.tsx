import { useLayoutEffect } from 'preact/hooks';
import { signal } from '@preact/signals';
import { route } from 'preact-router';
import { CharacterSheet } from './CharacterSheet';
import { character } from '../state/character';
import { loadCharacterForViewing, loadCharacterPublic, activeCharacterId, loadCoterie, releaseOwnCharacter } from '../state/persistence';
import { viewingOtherSheet } from '../state/ui';

const viewerLoading = signal(false);
const viewerError = signal<string | null>(null);
const viewerReady = signal(false);

export function CharacterViewer({ coterieCode, charSlug, charId }: {
  coterieCode?: string;
  charSlug?: string;
  charId?: string;
}) {
  /* Layout effect: a plain useEffect cleanup runs after paint and flashes viewer UI on your own sheet */
  useLayoutEffect(() => {
    const isCoteriePath = coterieCode && charSlug;
    const isDirectPath = charId;
    if (!isCoteriePath && !isDirectPath) return;
    /* A slow load landing after navigation away hijacks the shared character signal */
    let cancelled = false;
    releaseOwnCharacter();

    viewerLoading.value = true;
    viewerError.value = null;
    viewerReady.value = false;

    const load = isCoteriePath
      ? loadCharacterForViewing(coterieCode!, charSlug!)
          .then(({ state, coterieId, isOwner }) => ({ state, coterieId, isOwner }))
      : loadCharacterPublic(charId!)
          .then(({ state, coterieId, isOwner }) => ({ state, coterieId, isOwner }));

    load
      .then(async ({ state, coterieId, isOwner }) => {
        if (cancelled) return;
        if (isOwner) {
          const ownId = charId ?? activeCharacterId.value;
          if (ownId) { route(`/vamp/${ownId}`, true); return; }
        }

        /* Autosave keys on activeCharacterId: clear it or the viewed state saves into the viewer's own doc */
        releaseOwnCharacter();
        activeCharacterId.value = null;
        /* The target enters the signal before viewing flips on, so the theme never applies your own palette mid-load */
        character.value = state;
        viewingOtherSheet.value = true;

        if (coterieId) await loadCoterie(coterieId);

        viewerReady.value = true;
      })
      .catch(err => {
        if (!cancelled) viewerError.value = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        if (!cancelled) viewerLoading.value = false;
      });

    return () => { cancelled = true; viewingOtherSheet.value = false; };
  }, [coterieCode, charSlug, charId]);

  if (viewerLoading.value) {
    return <div class="vamp-loading">Materializing...</div>;
  }

  if (viewerError.value) {
    return (
      <div class="vamp-loading vamp-loading--error">
        {viewerError.value}
      </div>
    );
  }

  if (!viewerReady.value) {
    return <div class="vamp-loading">Materializing...</div>;
  }

  return <CharacterSheet />;
}
