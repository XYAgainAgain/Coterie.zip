import type { ComponentChildren } from 'preact';
import { character } from '../state/character';
import { vampConfirm } from '../state/dialog';
import { refundOverflow } from '../state/purchases';

/* Live so a sync landing while the dialog is open can't leave a stale balance. */
function XPAfter({ cost }: { cost: number }) {
  return <>{character.value.xp - cost}</>;
}

/* Every XP buy confirms first. `deferred` buys queue for New Night instead of landing now. */
export function confirmSpend(cost: number, action: ComponentChildren, deferred = false): Promise<boolean> {
  return vampConfirm(
    <>
      Spend {cost} XP to {action}? You'll have <XPAfter cost={cost} /> XP left.{' '}
      {deferred
        ? 'It takes effect at New Night, and you can refund it until then.'
        : 'You can refund it from the Advancement tab until New Night.'}
    </>,
    { title: 'Spend XP', confirmLabel: `Spend ${cost} XP`, cancelLabel: 'Cancel' },
  );
}

/* The 10 XP cap still applies, so warn before a refund or a gain throws part of itself away. */
async function confirmUnderCap(amount: number, gives: string, title: string, confirmLabel: string): Promise<boolean> {
  const lost = refundOverflow(character.value.xp, amount);
  if (lost === 0) return true;
  return vampConfirm(
    `You can hold 10 XP at most, so ${gives} ${amount - lost} of its ${amount} XP.`,
    { title, confirmLabel, cancelLabel: 'Cancel' },
  );
}

export const confirmRefund = (cost: number) => confirmUnderCap(cost, 'this refund only gives back', 'Refund', 'Refund Anyway');
export const confirmGain = (gain: number) => confirmUnderCap(gain, 'this only gives you', 'Gain XP', 'Take It Anyway');
