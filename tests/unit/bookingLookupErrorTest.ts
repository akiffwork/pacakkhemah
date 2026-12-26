import { lookupFailureKind, lookupFailureCopy } from '@/lib/bookingLookupError';

const err = (code: string) => Object.assign(new Error(code), { code });

describe('booking search failure messages', () => {
  test('App Check token missing or rejected reads as a browser check failure', () => {
    expect(lookupFailureKind(err('functions/unauthenticated'), true)).toBe('check');
    expect(lookupFailureKind(err('functions/permission-denied'), true)).toBe('check');
    expect(lookupFailureKind(err('appCheck/throttled'), true)).toBe('check');
  });

  test('offline or unreachable reads as a connection problem', () => {
    expect(lookupFailureKind(err('functions/internal'), false)).toBe('offline');
    expect(lookupFailureKind(err('functions/unavailable'), true)).toBe('offline');
    expect(lookupFailureKind(err('functions/deadline-exceeded'), true)).toBe('offline');
  });

  test('a rejected phone number asks for the number again', () => {
    expect(lookupFailureKind(err('functions/invalid-argument'), true)).toBe('number');
  });

  test('anything else is a general failure', () => {
    expect(lookupFailureKind(err('functions/internal'), true)).toBe('other');
    expect(lookupFailureKind(new Error('boom'), true)).toBe('other');
    expect(lookupFailureKind(undefined, true)).toBe('other');
  });

  test('every kind has a message and a retry label in both languages', () => {
    for (const kind of ['check', 'offline', 'number', 'other'] as const) {
      for (const lang of ['en', 'ms'] as const) {
        const c = lookupFailureCopy(kind, lang);
        expect(c.title).toBeTruthy();
        expect(c.body).toBeTruthy();
        expect(c.retry).toBeTruthy();
      }
    }
    expect(lookupFailureCopy('check', 'ms').retry).toBe('Cuba lagi');
  });
});
