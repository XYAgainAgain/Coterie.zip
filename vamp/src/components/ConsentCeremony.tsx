import { signal, useSignalEffect } from '@preact/signals';
import { coterieState } from '../state/coterie';
import { activeStConsent, activeStDeclined, shouldPromptConsent, needsConsentDecision } from '../state/storyteller';
import { activeCharacterId, setStConsent, setStDeclined } from '../state/persistence';
import { guideActive } from '../state/guide';
import { vampConfirm, activeDialog } from '../state/dialog';
import { showToast } from '../state/toasts';
import { auth } from '../firebase';

/* Module-level so a remount can't stack a second ceremony on top of an open one. The tick
   re-runs the effect after each ceremony resolves, catching an ST who claimed mid-dialog. */
let prompting = false;
const ceremonyTick = signal(0);

/* One signal gate covers every trigger: creation end, code entry or sheet load, and mid-session claims */
export function ConsentCeremony() {
  useSignalEffect(() => {
    void ceremonyTick.value;
    const stUid = coterieState.value.storytellerUid;
    const claimId = coterieState.value.stClaimId;
    const charId = activeCharacterId.value;
    if (!charId || !stUid || prompting) return;

    /* Your own characters consent silently, but stConsent still lands so tallies treat them like the rest */
    if (stUid === auth.currentUser?.uid) {
      if (!needsConsentDecision(activeStConsent.value, stUid, claimId)) return;
      prompting = true;
      /* No tick bump on failure, or a rejected write retries in a tight loop; success re-runs via the consent signal */
      setStConsent(charId, stUid, claimId)
        .catch(() => {})
        .finally(() => { prompting = false; });
      return;
    }

    const eligible = !guideActive.value && !activeDialog.value
      && shouldPromptConsent(activeStConsent.value, activeStDeclined.value, stUid, claimId);
    if (!eligible) return;
    prompting = true;
    (async () => {
      try {
        /* Escape or backdrop dismissal declines; the Coterie-tab row is the undo */
        const approved = await vampConfirm(
          <>Someone has claimed the <strong>Storyteller&rsquo;s</strong> seat for your Coterie. Approving opens your whole character sheet to them; everything <em>except</em> your private notes. Is this your Storyteller?</>,
          { title: 'A Storyteller Rises', confirmLabel: "YEP THAT'S THEM", cancelLabel: 'NOPE, WRONG HAVEN' },
        );
        /* The table can shift mid-dialog (kick, step-down, character switch); persist only for the current ST */
        const now = coterieState.value;
        if (now.storytellerUid !== stUid || now.stClaimId !== claimId || activeCharacterId.value !== charId) return;
        if (approved) await setStConsent(charId, stUid, claimId);
        else await setStDeclined(charId, stUid, claimId);
      } catch {
        showToast('Could not save your Storyteller decision. It will ask again.', 'warning');
      } finally {
        prompting = false;
        ceremonyTick.value++;
      }
    })();
  });
  return null;
}
