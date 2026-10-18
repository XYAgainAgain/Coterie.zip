import { signal, effect } from '@preact/signals';

export const editMode = signal(false);
export const disciplineBuyMode = signal(false);
export const portraitMinimized = signal(false);
/* Set when viewing another player's sheet via Coterie link */
export const viewingOtherSheet = signal(false);

/* Another player's sheet is never editable, whatever the lock state was on the own sheet. */
effect(() => {
  if (viewingOtherSheet.value && editMode.value) editMode.value = false;
});

/* Derived from the signal so direct writes (the tour) keep the CSS hook in sync. */
effect(() => {
  const on = editMode.value;
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-edit-mode', String(on));
  }
});

export function toggleEditMode() {
  if (viewingOtherSheet.value) return;
  editMode.value = !editMode.value;
}

export function enterDisciplineBuyMode() {
  disciplineBuyMode.value = true;
}

export function exitDisciplineBuyMode() {
  disciplineBuyMode.value = false;
}
