import {
  CREATION_STEPS, STEP_LABELS,
  creationStep, stepComplete, exitCreationMode,
  type CreationStep,
} from '../../state/creation';
import { guideActive, jumpToCreationStep, incompleteCreationSteps } from '../../state/guide';
import { showToast } from '../../state/toasts';

/* Like the guide's finish, leaving recreation waits on every step, so a switch can't strand a broken sheet */
function finishRecreate() {
  const missing = incompleteCreationSteps();
  if (missing.length > 0) {
    showToast(`Still incomplete: ${missing.join(', ')}`, 'warning');
    return;
  }
  exitCreationMode();
}

export function CreationProgress() {
  const current = creationStep.value;
  const complete = stepComplete.value;
  /* First-run creation always runs the guide; recreate mode does not, and DONE is its exit */
  const recreateMode = !guideActive.value;

  return (
    <div class="creation-progress">
      {CREATION_STEPS.map((step, i) => (
        <button
          key={step}
          class={stepClass(step, current, complete, recreateMode)}
          onClick={() => jumpToCreationStep(step)}
          aria-label={`${STEP_LABELS[step]}${complete[step] ? ' (complete)' : recreateMode ? ' (incomplete)' : ''}`}
          aria-current={step === current ? 'step' : undefined}
        >
          <span class="creation-progress__dot" />
          <span class="creation-progress__label">{STEP_LABELS[step]}</span>
          {i < CREATION_STEPS.length - 1 && (
            <span class="creation-progress__connector" />
          )}
        </button>
      ))}
      {recreateMode && (
        <button class="creation-progress__done" onClick={finishRecreate}>
          Done
        </button>
      )}
    </div>
  );
}

function stepClass(
  step: CreationStep,
  current: CreationStep,
  complete: Record<CreationStep, boolean>,
  recreateMode: boolean,
): string {
  const classes = ['creation-progress__step'];
  if (step === current) classes.push('creation-progress__step--active');
  if (complete[step]) classes.push('creation-progress__step--complete');
  /* A recreated sheet started whole, so a step a switch broke stands out instead of looking unvisited */
  else if (recreateMode) classes.push('creation-progress__step--incomplete');
  return classes.join(' ');
}
