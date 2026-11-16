import { activeCoterie, activeCharacterId } from '../../../state/persistence';
import { coterieState } from '../../../state/coterie';
import { rollLog } from '../../../dice/rollLog';
import { RollLogList } from '../../RollLog';

/* Falls back to the local log when no Coterie is loaded */
export function RollLogTile() {
  const entries = activeCoterie.value ? coterieState.value.diceRolls : rollLog.value;
  return (
    <div class="vamp-st-rolllog">
      <RollLogList entries={entries} mine={activeCharacterId.value} />
    </div>
  );
}
