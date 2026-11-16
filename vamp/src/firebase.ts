import { initializeApp } from 'firebase/app';
import { initializeFirestore } from 'firebase/firestore';
import {
  getAuth, signInAnonymously, onAuthStateChanged,
  sendSignInLinkToEmail, isSignInWithEmailLink, signInWithEmailLink,
  EmailAuthProvider, linkWithCredential, signOut,
} from 'firebase/auth';
import { showToast } from './state/toasts';
import { vampConfirm, vampPrompt } from './state/dialog';

const firebaseConfig = {
  apiKey: 'AIzaSyAEHxHwfggbE_O51EAkgTA1tq10aGqR5BU',
  authDomain: 'coterie-ttrpg.firebaseapp.com',
  databaseURL: 'https://coterie-ttrpg-default-rtdb.firebaseio.com',
  projectId: 'coterie-ttrpg',
  storageBucket: 'coterie-ttrpg.firebasestorage.app',
  messagingSenderId: '673995949420',
  appId: '1:673995949420:web:0702b25fb6db7c9acb5f49',
};

const app = initializeApp(firebaseConfig);
/* Otherwise an unset optional makes setDoc throw before the network, silently freezing the cloud copy */
export const db = initializeFirestore(app, { ignoreUndefinedProperties: true });
export const auth = getAuth(app);

/* Reuses an existing session, else signs in anonymously */
export const authReady: Promise<string> = new Promise((resolve, reject) => {
  const unsub = onAuthStateChanged(auth, user => {
    unsub();
    if (user) {
      resolve(user.uid);
    } else {
      signInAnonymously(auth)
        .then(cred => resolve(cred.user.uid))
        .catch(reject);
    }
  });
});

const EMAIL_STORAGE_KEY = 'vamp-email-for-signin';

const actionCodeSettings = {
  url: typeof window !== 'undefined'
    ? `${window.location.origin}/vamp/`
    : 'https://coterie.zip/vamp/',
  handleCodeInApp: true,
};

export async function sendEmailLink(email: string): Promise<void> {
  await sendSignInLinkToEmail(auth, email, actionCodeSettings);
  localStorage.setItem(EMAIL_STORAGE_KEY, email);
}

/* Never throws, so a dead link can't brick boot; anonymous users link the credential to keep their UID */
export async function handleEmailLinkRedirect(): Promise<boolean> {
  if (!isSignInWithEmailLink(auth, window.location.href)) return false;

  /* A submitted code leaves the URL so a reload can't replay it; a cancelled prompt keeps the link for a retry */
  let codeSubmitted = false;
  let email: string | null = null;
  try { email = localStorage.getItem(EMAIL_STORAGE_KEY); } catch {}
  const emailFromStorage = !!email;
  try {
    if (!email) {
      email = await vampPrompt('Confirm your email address for sign-in:', {
        title: 'Confirm Email',
        placeholder: 'you@example.com',
      });
      if (!email) return false;
    }

    codeSubmitted = true;
    const credential = EmailAuthProvider.credentialWithLink(email, window.location.href);

    if (auth.currentUser?.isAnonymous) {
      try {
        await linkWithCredential(auth.currentUser, credential);
      } catch (err: unknown) {
        const code = err instanceof Error && 'code' in err ? (err as { code: string }).code : '';
        if (code === 'auth/email-already-in-use' || code === 'auth/credential-already-in-use') {
          /* Signing in (not linking) abandons the anon session and its characters */
          const proceed = await vampConfirm(
            'This email already has an account. Signing in will switch to it, and any '
            + 'characters created in this browser while signed out will be left behind '
            + '(the site owner can transfer them later). Continue?',
            { title: 'Account Already Exists', confirmLabel: 'Continue', cancelLabel: 'Stay Signed Out' },
          );
          if (!proceed) {
            showToast('Sign-in cancelled. You are still on your signed-out session.', 'warning');
            return false;
          }
          await signInWithEmailLink(auth, email, window.location.href);
          showToast('Signed in to your existing account. Any characters created while signed out are not attached to it — ask the site owner if one is missing.', 'warning');
        } else {
          throw err;
        }
      }
    } else {
      await signInWithEmailLink(auth, email, window.location.href);
    }

    localStorage.removeItem(EMAIL_STORAGE_KEY);
    refreshLinkedEmail();
    return true;
  } catch (err: unknown) {
    const code = err instanceof Error && 'code' in err ? (err as { code: string }).code : '';
    console.error('[Auth] Email link sign-in failed:', err);
    /* A remembered address from an older request mismatches; forget it so the next click asks */
    if (code === 'auth/invalid-email' && emailFromStorage) {
      try { localStorage.removeItem(EMAIL_STORAGE_KEY); } catch {}
      showToast('That link was sent to a different address. Click it in your email again and confirm the address it went to.', 'error');
      return false;
    }
    showToast(
      code === 'auth/invalid-action-code'
        ? 'That sign-in link is expired or already used. Request a fresh one, and only click the newest email.'
        : 'Email sign-in failed. Request a fresh link and try again.',
      'error',
    );
    return false;
  } finally {
    if (codeSubmitted) window.history.replaceState(null, '', '/vamp/');
  }
}

import { signal } from '@preact/signals';

export const linkedEmail = signal<string | null>(null);

function refreshLinkedEmail() {
  const user = auth.currentUser;
  if (!user) { linkedEmail.value = null; return; }
  const emailProvider = user.providerData.find(p => p.providerId === 'password');
  linkedEmail.value = emailProvider?.email ?? null;
}

/* Boot surfaces an auth failure itself; this only keeps the derived promise from going unhandled */
authReady.then(() => refreshLinkedEmail(), () => {});

/* Leaves no current user (authReady's listener is one-shot), so callers must reload */
export async function signOutUser(): Promise<void> {
  await signOut(auth);
  linkedEmail.value = null;
}
