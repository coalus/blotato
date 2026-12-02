import { randomUUID } from 'node:crypto';
import type { Store } from './db.ts';
import { expireWaits } from './engine.ts';
import type { Action, Adapter, Delivery } from './types.ts';

export async function recover(db: Store, now?: number): Promise<void> {
  await db.command('CALL automation.recover_queue($1)', [now ?? null]);
}

interface Claim { action: Action; expiresAt: number }

export async function sendOne(
  db: Store, adapter: Adapter,
  { now, leaseMs = 30_000 }: { now?: () => number; leaseMs?: number } = {},
): Promise<boolean> {
  if (!Number.isInteger(leaseMs) || leaseMs <= 0 || leaseMs > 2_147_483_647) {
    throw new RangeError('leaseMs must fit a positive timer interval');
  }
  const sweepAt = now?.();
  await expireWaits(db, sweepAt);
  await recover(db, sweepAt);

  const token = randomUUID();
  const started = performance.now();
  const [row] = await db.command<{ p_claim: Claim | null }>(
    'CALL automation.claim_send($1,$2,$3,NULL)', [now?.() ?? null, leaseMs, token],
  );
  if (!row.p_claim) return false;
  const { action, expiresAt } = row.p_claim;
  // Subtract the entire round trip rather than assume the database shares our clock.
  const remaining = now ? Math.min(leaseMs, expiresAt - now()) : leaseMs - (performance.now() - started);
  if (remaining <= 0) {
    await db.command('CALL automation.release_unsent($1,$2)', [action.id, token]);
    return true;
  }

  const finish = (status: Delivery['status'] | 'late_receipt', remoteId?: string, at?: number, retryAt?: number) =>
    db.command('CALL automation.finish_send($1,$2,$3,$4,$5,$6,$7)',
      [action.id, token, status, remoteId ?? null, at ?? null, retryAt ?? null, now?.() ?? null]);
  const controller = new AbortController();
  const deadline = Promise.withResolvers<Delivery>();
  const timer = setTimeout(() => {
    deadline.resolve({ status: 'unknown' });
    controller.abort();
  }, remaining);
  let result: Delivery;
  try {
    const response = adapter.send(action, controller.signal).then(async delivery => {
      if (controller.signal.aborted && delivery.status === 'accepted') {
        await finish('late_receipt', delivery.receipt.id, delivery.receipt.at);
      }
      return delivery;
    });
    result = await Promise.race([deadline.promise, response]);
  } catch {
    result = { status: 'unknown' };
  } finally { clearTimeout(timer); }

  if (result.status === 'accepted') await finish('accepted', result.receipt.id, result.receipt.at);
  else if (result.status === 'retry') await finish('retry', undefined, undefined, result.at);
  else await finish(result.status);
  return true;
}
