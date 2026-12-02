import { randomUUID } from 'node:crypto';
import type { Adapter } from './types.ts';

const day = 86_400_000;

// Local stand-in for the existing integration. It never contacts Instagram.
export const consoleAdapter: Adapter = {
  async send(action) {
    const now = Date.now();
    // Both initial actions require the comment to be eligible for a private reply.
    const window = action.step === 'link' ? day : 7 * day;
    if (now >= action.sourceAt + window) return { status: 'rejected' };
    console.log(`[${action.account}] ${action.step} → ${action.target}: ${action.body}`);
    return { status: 'accepted', receipt: { id: randomUUID(), at: now } };
  },
};
