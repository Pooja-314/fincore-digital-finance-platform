import { isAccountId } from './forms';

/**
 * Names the customer gave to wallets they have paid, kept in this browser only. The API has
 * no recipient directory. Storage can be blocked, so every access may fail quietly.
 */
export interface Recipient {
  accountId: string;
  name: string;
}

const MAX_RECIPIENTS = 20;
const storageKey = (userId: string): string => `fincore.recipients.v1.${userId}`;

export function loadRecipients(userId: string): Recipient[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(storageKey(userId)) ?? '[]');
    if (!Array.isArray(value)) return [];
    return value.filter(
      (item: unknown): item is Recipient =>
        typeof item === 'object' &&
        item !== null &&
        'accountId' in item &&
        typeof item.accountId === 'string' &&
        isAccountId(item.accountId) &&
        'name' in item &&
        typeof item.name === 'string',
    );
  } catch {
    return [];
  }
}

export function saveRecipient(userId: string, recipient: Recipient): Recipient[] {
  const others = loadRecipients(userId).filter(
    ({ accountId }) => accountId !== recipient.accountId,
  );
  const next = [recipient, ...others].slice(0, MAX_RECIPIENTS);
  try {
    window.localStorage.setItem(storageKey(userId), JSON.stringify(next));
  } catch {
    // The transfer already succeeded; only the shortcut is lost.
  }
  return next;
}
