import { useRef } from 'preact/hooks';
import { useSignal } from '@preact/signals';
import { sendEmailLink, linkedEmail } from '../firebase';
import { showToast, forceToast } from '../state/toasts';

/* Firebase's own messages read like "Firebase: Error (auth/invalid-email)." */
export function emailLinkErrorMessage(err: unknown): string {
  const code = err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : '';
  switch (code) {
    case 'auth/invalid-email': return "That email address doesn't look right. Check it and try again.";
    case 'auth/missing-email': return 'Enter an email address first.';
    case 'auth/too-many-requests': return 'Too many tries. Wait a few minutes, then try again.';
    case 'auth/quota-exceeded': return 'Sign-in emails are maxed out for today. Try again tomorrow.';
    case 'auth/network-request-failed': return "Couldn't reach the sign-in server. Check your connection and try again.";
    default: return 'Failed to send email link.';
  }
}

export function EmailLinkPrompt() {
  const open = useSignal(false);
  const email = useSignal('');
  const sending = useSignal(false);
  /* The input unmounts on close, so hand focus back to the button that opened it */
  const refocusTrigger = useRef(false);
  const linked = linkedEmail.value;

  function close() {
    refocusTrigger.current = true;
    open.value = false;
  }

  if (linked) {
    return (
      <button
        class="vamp-email-btn vamp-email-btn--linked"
        title={`Linked to ${linked}`}
        aria-label={`Email linked: ${linked}`}
      >
        <span class="vamp-email-btn__icon" />
      </button>
    );
  }

  if (!open.value) {
    return (
      <button
        class="vamp-email-btn"
        ref={el => { if (el && refocusTrigger.current) { refocusTrigger.current = false; el.focus(); } }}
        onClick={() => { open.value = true; }}
        title="Link email for cross-device access"
        aria-label="Link email"
      >
        <span class="vamp-email-btn__icon" />
      </button>
    );
  }

  async function handleSend() {
    const addr = email.value.trim();
    if (!addr || !addr.includes('@')) {
      showToast('Enter a valid email address.', 'error');
      return;
    }
    sending.value = true;
    try {
      await sendEmailLink(addr);
      forceToast('Sign-in link sent! Check your email.', 'info', undefined, { bg: 'hsl(120 40% 15%)', border: 'hsl(120 70% 50%)' });
      close();
    } catch (err) {
      showToast(emailLinkErrorMessage(err), 'error');
    } finally {
      sending.value = false;
    }
  }

  return (
    <div class="vamp-email-prompt">
      <input
        class="vamp-email-prompt__input"
        type="email"
        aria-label="Email address"
        placeholder="your@email.com"
        value={email.value}
        onInput={(e) => { email.value = (e.target as HTMLInputElement).value; }}
        onKeyDown={(e) => { if (e.key === 'Enter') handleSend(); if (e.key === 'Escape') close(); }}
        autoFocus
        disabled={sending.value}
      />
      <button
        class="vamp-email-prompt__send"
        onClick={handleSend}
        disabled={sending.value}
      >
        {sending.value ? '...' : 'Link'}
      </button>
      <button
        class="vamp-email-prompt__close"
        onClick={close}
        aria-label="Cancel"
      >&times;</button>
    </div>
  );
}
