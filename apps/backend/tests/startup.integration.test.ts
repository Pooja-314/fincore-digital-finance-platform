import { describe, expect, it } from 'vitest';

describe('FinCore Milestone 4 Stage B — executable backend entry point', () => {
  it('does not start the server or register shutdown handlers when imported', async () => {
    const sigintBefore = process.listenerCount('SIGINT');
    const sigtermBefore = process.listenerCount('SIGTERM');

    // The entry module must be side-effect free unless it is the process entry file.
    await import('../src/main.js');

    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
  });
});
