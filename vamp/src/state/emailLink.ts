/* Firebase-free so the account-switch rule stays testable */

export type EmailLinkPath = 'link-anonymous' | 'sign-in' | 'other-account';

/* Only a signed-in email account opening a link for another address gets the Switch/Stay question */
export function emailLinkPath(current: { isAnonymous: boolean; email: string | null } | null, email: string): EmailLinkPath {
  if (current?.isAnonymous) return 'link-anonymous';
  if (current?.email && current.email.toLowerCase() !== email.toLowerCase()) return 'other-account';
  return 'sign-in';
}

/* Null for a blank answer, which ends the prompt */
export function typedEmail(raw: string | null | undefined): string | null {
  return raw?.trim() || null;
}
