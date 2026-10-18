import { useRef, useEffect, useId } from 'preact/hooks';
import { activeDialog, closeDialog } from '../state/dialog';

/* Singleton themed modal driven by activeDialog, mounted once near the app root.
   Replaces the native browser dialogs that trip the "block this page" prompt on repeat use. */
export function VampDialog() {
  const req = activeDialog.value;
  const dlgRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const prevFocus = useRef<HTMLElement | null>(null);
  const downOnBackdrop = useRef(false);
  const upOnBackdrop = useRef(false);
  const titleId = useId();
  const messageId = useId();

  useEffect(() => {
    const dlg = dlgRef.current;
    if (!req) {
      const prev = prevFocus.current;
      prevFocus.current = null;
      if (prev?.isConnected) prev.focus();
      return;
    }
    if (!dlg) return;
    /* A superseding request keeps the original opener, not the dialog's own control. */
    if (!prevFocus.current) prevFocus.current = document.activeElement as HTMLElement | null;
    if (!dlg.open) dlg.showModal();
    if (req.kind === 'prompt') {
      inputRef.current?.focus();
      inputRef.current?.select();
    } else {
      dlg.focus();
    }
  }, [req]);

  if (!req) return null;

  const isPrompt = req.kind === 'prompt';
  const confirmLabel = req.opts.confirmLabel ?? (isPrompt ? 'Confirm' : 'Yes');
  const cancelLabel = req.opts.cancelLabel ?? (isPrompt ? 'Cancel' : 'No');

  const confirm = () => closeDialog(isPrompt ? (inputRef.current?.value ?? '') : true);
  const cancel = () => closeDialog(isPrompt ? null : false);

  return (
    <dialog
      ref={dlgRef}
      class="vamp-dialog"
      tabIndex={-1}
      aria-labelledby={req.opts.title ? titleId : undefined}
      aria-describedby={messageId}
      onCancel={e => { e.preventDefault(); cancel(); }}
      onPointerDown={e => { downOnBackdrop.current = e.target === dlgRef.current; }}
      onPointerUp={e => { upOnBackdrop.current = e.target === dlgRef.current; }}
      onClick={e => {
        /* click targets the common ancestor, so a press or release inside the panel still hits the dialog */
        const clean = downOnBackdrop.current && upOnBackdrop.current && e.target === dlgRef.current;
        downOnBackdrop.current = false;
        upOnBackdrop.current = false;
        if (clean) cancel();
      }}
      onKeyDown={e => {
        if (isPrompt || e.ctrlKey || e.metaKey || e.altKey) return;
        const key = e.key.toLowerCase();
        if (key === 'y') { e.preventDefault(); e.stopPropagation(); if (!e.repeat) confirm(); }
        else if (key === 'n') { e.preventDefault(); e.stopPropagation(); if (!e.repeat) cancel(); }
      }}
    >
      <div class="vamp-dialog__panel" key={req as unknown as string}>
        {req.opts.title && <h2 class="vamp-dialog__title" id={titleId}>{req.opts.title}</h2>}
        <p class="vamp-dialog__message" id={messageId}>{req.message}</p>
        {isPrompt && (
          <input
            ref={inputRef}
            class="vamp-dialog__input"
            type="text"
            defaultValue={req.opts.initial ?? ''}
            placeholder={req.opts.placeholder ?? ''}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); confirm(); } }}
          />
        )}
        <div class="vamp-dialog__actions">
          <button class="vamp-dialog__btn vamp-dialog__btn--cancel" type="button" onClick={cancel}>
            {cancelLabel}
          </button>
          <button
            class="vamp-dialog__btn vamp-dialog__btn--confirm"
            type="button"
            onClick={confirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </dialog>
  );
}
