import { describe, it, expect, vi } from 'vitest';
import { signal } from '@preact/signals';

vi.mock('../firebase', () => ({
  db: {},
  auth: { currentUser: null },
  linkedEmail: signal<string | null>(null),
  sendEmailLink: vi.fn(),
}));
vi.mock('firebase/firestore', () => ({
  collection: vi.fn(), doc: vi.fn(), getDoc: vi.fn(), getDocs: vi.fn(), getDocFromServer: vi.fn(), setDoc: vi.fn(), updateDoc: vi.fn(),
  deleteDoc: vi.fn(), deleteField: vi.fn(), query: vi.fn(), where: vi.fn(),
  serverTimestamp: vi.fn(), onSnapshot: vi.fn(), runTransaction: vi.fn(),
}));

import { stripMetadata, clampGiftQty, migrateRow } from '../state/persistence';
import { isPending } from '../state/charSync';
import { emailLinkErrorMessage } from '../components/EmailLinkPrompt';
import { emailLinkPath, typedEmail } from '../state/emailLink';

describe('stripMetadata', () => {
  it('blanks null touchstone slots in place so Convictions stay index-aligned', () => {
    const state = stripMetadata({ touchstones: [{ name: 'Ana' }, null, { name: 'Cy' }] });
    expect(state.touchstones.map(t => t.name)).toEqual(['Ana', '', 'Cy']);
  });

  it('drops null item slots instead of throwing', () => {
    const state = stripMetadata({ items: [null, { id: 'a', name: 'Knife' }] });
    expect(state.items.map(i => i.id)).toEqual(['a']);
  });

  it('keeps children of a bag that is a container only by its Container tag', () => {
    const state = stripMetadata({
      items: [
        { id: 'bag', name: 'Bag', tags: [{ base: 'Container' }], isContainer: false },
        { id: 'coin', name: 'Coin', containerId: 'bag' },
      ],
    });
    expect(state.items.find(i => i.id === 'coin')?.containerId).toBe('bag');
  });

  it('still heals a child pointing at a non-container', () => {
    const state = stripMetadata({
      items: [
        { id: 'rock', name: 'Rock' },
        { id: 'coin', name: 'Coin', containerId: 'rock' },
      ],
    });
    expect(state.items.find(i => i.id === 'coin')?.containerId).toBeNull();
  });
});

describe('migrateRow', () => {
  it('takes the baseline from the normalized state, so a clean old row with legacy portrait fields has nothing to push', () => {
    const row = migrateRow({
      id: 'c1', ownerId: 'u', coterieId: null, slug: 'ana', public: false, schemaVersion: 1, updatedAt: 0,
      name: 'Ana', portraitUrl: 'a.png', giftReceipts: { g1: {} },
    } as unknown as Parameters<typeof migrateRow>[0]);
    expect(row.portraits).toEqual([{ url: 'a.png', x: 50, y: 50, scale: 1 }]);
    expect(isPending(stripMetadata(row as unknown as Record<string, unknown>), row)).toBe(false);
    expect(row).not.toHaveProperty('giftReceipts');
  });
});

describe('clampGiftQty', () => {
  it('falls back to 1 for non-finite input', () => {
    expect(clampGiftQty(NaN, 5)).toBe(1);
    expect(clampGiftQty(Infinity, 5)).toBe(1);
  });

  it('floors and clamps to the stack', () => {
    expect(clampGiftQty(2.7, 5)).toBe(2);
    expect(clampGiftQty(9, 5)).toBe(5);
    expect(clampGiftQty(0, 5)).toBe(1);
  });
});

describe('emailLinkErrorMessage', () => {
  it('maps known Firebase auth codes to readable copy', () => {
    expect(emailLinkErrorMessage({ code: 'auth/too-many-requests' })).toMatch(/Too many tries/);
    expect(emailLinkErrorMessage({ code: 'auth/invalid-email' })).not.toMatch(/auth\//);
  });

  it('never leaks a raw Firebase message for unknown errors', () => {
    expect(emailLinkErrorMessage(new Error('Firebase: Error (auth/weird).'))).toBe('Failed to send email link.');
  });
});

describe('email link account switch', () => {
  it('asks only a signed-in email account opening another address', () => {
    expect(emailLinkPath({ isAnonymous: false, email: 'a@x.com' }, 'b@x.com')).toBe('other-account');
    expect(emailLinkPath({ isAnonymous: false, email: 'A@x.com' }, 'a@X.com')).toBe('sign-in');
    expect(emailLinkPath({ isAnonymous: true, email: null }, 'b@x.com')).toBe('link-anonymous');
    expect(emailLinkPath(null, 'b@x.com')).toBe('sign-in');
  });

  it('trims a typed address once and treats a blank one as cancel', () => {
    expect(typedEmail('  b@x.com ')).toBe('b@x.com');
    expect(typedEmail('   ')).toBeNull();
    expect(typedEmail(null)).toBeNull();
  });
});
