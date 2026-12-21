import { query } from '../../db/pool';
import { paymentProvider } from '../../payment';
import { expireHold, finalizeCharge } from './bookings.service';
import {
  PAYMENT_HOLD_EXPIRY_MINUTES,
  PAYMENT_RECONCILE_AFTER_MINUTES,
} from '../../payment/constants';
import {
  finalizeSeatCharge,
  listStaleSeatHolds,
  releaseSeats,
} from '../events/events.service';
import { expireMove, finalizeMoveCharge, listStaleMoves, recheckReleasedMoves } from './bookings.customer';
import {
  finalizeListingCharge,
  listStaleListingHolds,
  releaseListing,
} from '../wanted/wanted.service';

/**
 * Reconciliation sweep for redirect payments (Tap). Does two jobs.
 *
 * 1. SETTLE. The primary confirmation is the browser return redirect, backed up
 *    by the webhook. This is the third safety net: if a customer paid but never
 *    came back (tab closed, phone died) and no webhook is configured, their
 *    money is captured while the booking sits at 'pending_payment'. The sweep
 *    re-checks against Tap and settles from the authoritative status.
 *
 * 2. EXPIRE. A checkout that was simply abandoned never reaches a terminal
 *    status at all — Tap leaves it INITIATED indefinitely, so job 1 keeps
 *    reporting "still in flight" and never resolves it. Since the exclusion
 *    constraint counts every non-cancelled row, that booking holds its 2-hour
 *    window against real customers forever, at no cost to whoever opened it.
 *    Past HOLD_EXPIRY_MIN we release the window ourselves.
 *
 * Runs in-process (not a droplet cron) because this is where the Tap secret key
 * and finalizeCharge live — a cron would mean copying the secret onto the box.
 *
 * Idempotent and safe to run concurrently with the return/webhook paths and
 * with itself: both transitions are UPDATEs guarded on 'pending_payment', so a
 * payment that lands mid-sweep wins and the expiry no-ops.
 */

// Give a real payment time to complete before we consider a booking stuck.
const STALE_AFTER_MIN = PAYMENT_RECONCILE_AFTER_MINUTES;
// Past this, an unsettled hold is treated as abandoned and the window freed.
// Tap is explicitly configured to expire first; the remaining buffer allows
// delayed KNET/3DS completion and webhook delivery before local release.
const HOLD_EXPIRY_MIN = PAYMENT_HOLD_EXPIRY_MINUTES;
const BATCH = 50;

/**
 * Migration 018 labels historical cancelled charge rows honestly as unknown.
 * Re-fetch each exactly once (successful observations leave that legacy state)
 * so existing late captures become visible review items instead of staying
 * ambiguous forever. With today's data this is six calls, then zero thereafter.
 */
async function reconcileLegacyCancelledPayments(): Promise<number> {
  const { rows } = await query<{ provider_charge_id: string }>(
    `SELECT provider_charge_id
       FROM payments
      WHERE provider = 'tap' AND state = 'legacy_cancelled'
      ORDER BY created_at
      LIMIT ${BATCH}`,
  );

  for (const row of rows) {
    try {
      await finalizeCharge(row.provider_charge_id, 'reconcile');
    } catch (err) {
      console.error('[reconcile] legacy cancelled payment check failed', err);
    }
  }
  if (rows.length > 0) {
    console.log(`[reconcile] checked ${rows.length} legacy cancelled payments`);
  }
  return rows.length;
}

/**
 * Late captures. A booking's hold can be cancelled (local expiry, or a failed
 * status) and the money still be captured a little later — a slow KNET
 * session, or a webhook that arrived during a database blip. finalizeCharge
 * turns that into a staff review item, but only if something asks Tap again.
 * This re-asks for recently expired or failed Tap payments, at most every 30
 * minutes each and only for six hours, which is far longer than any payment
 * page stays open.
 */
async function reconcileLateCaptures(): Promise<number> {
  const { rows } = await query<{ provider_charge_id: string }>(
    `SELECT provider_charge_id
       FROM payments
      WHERE provider = 'tap' AND state IN ('expired', 'failed')
        AND provider_charge_id LIKE 'chg_%'
        AND created_at > now() - interval '6 hours'
        AND (last_checked_at IS NULL OR last_checked_at < now() - interval '30 minutes')
      ORDER BY last_checked_at NULLS FIRST
      LIMIT 20`,
  );
  for (const row of rows) {
    try {
      // Only a capture matters here. Anything else (still INITIATED after the
      // hold was released, say) is an abandoned checkout, not something for
      // staff to review — so just note that it was looked at.
      const status = await paymentProvider.retrieveCharge!(row.provider_charge_id);
      if (status.paid) {
        await finalizeCharge(row.provider_charge_id, 'reconcile');
      } else {
        await query(
          `UPDATE payments SET last_checked_at = now()
            WHERE provider = 'tap' AND provider_charge_id = $1`,
          [row.provider_charge_id],
        );
      }
    } catch (err) {
      console.error('[reconcile] late-capture check failed', err);
    }
  }
  return rows.length;
}

export async function reconcilePendingPayments(): Promise<{
  checked: number;
  confirmed: number;
  cancelled: number;
  expired: number;
}> {
  // Only redirect gateways have charges to reconcile; mock is a no-op.
  if (paymentProvider.kind !== 'redirect' || !paymentProvider.retrieveCharge) {
    return { checked: 0, confirmed: 0, cancelled: 0, expired: 0 };
  }

  // No upper age bound: rows stranded before this sweep existed still hold their
  // windows, so the backlog has to drain too, not just new arrivals.
  const { rows } = await query<{ id: number; payment_ref: string | null; expirable: boolean }>(
    `SELECT b.id, b.payment_ref,
            b.created_at < now() - ($2 || ' minutes')::interval AS expirable
       FROM bookings b
       LEFT JOIN payments p
         ON p.provider = 'tap' AND p.provider_charge_id = b.payment_ref
      WHERE b.status = 'pending_payment'
        AND b.created_at < now() - ($1 || ' minutes')::interval
        AND COALESCE(p.state, '') <> 'review'
      ORDER BY b.created_at
      LIMIT ${BATCH}`,
    [String(STALE_AFTER_MIN), String(HOLD_EXPIRY_MIN)],
  );

  let confirmed = 0;
  let cancelled = 0;
  let expired = 0;
  for (const row of rows) {
    try {
      // No charge id means checkout died before Tap was ever called (a crash
      // between reserving the window and opening the charge). Nothing to ask
      // Tap about — the window is simply held for a payment that cannot exist.
      if (!row.payment_ref?.startsWith('chg_')) {
        if (row.expirable && (await expireHold(row.id))) expired++;
        continue;
      }

      const { outcome } = await finalizeCharge(row.payment_ref, 'reconcile');
      if (outcome === 'paid') confirmed++;
      else if (outcome === 'failed') cancelled++;
      // 'pending' = Tap has no terminal answer. Before HOLD_EXPIRY_MIN that's a
      // customer mid-payment; after it, an abandoned checkout squatting a table.
      else if (outcome === 'pending' && row.expirable && (await expireHold(row.id))) expired++;
    } catch (err) {
      console.error('[reconcile] finalize failed for booking', row.id, err);
    }
  }

  if (rows.length > 0) {
    console.log(
      `[reconcile] checked ${rows.length}, confirmed ${confirmed}, ` +
        `cancelled ${cancelled}, expired ${expired}`,
    );
  }
  return { checked: rows.length, confirmed, cancelled, expired };
}

/**
 * The same two jobs, for the other two things a customer can hold by starting a
 * checkout: seats at an event, and a Wanted Board listing.
 *
 * Both count toward availability from the moment the hold is written — that is
 * what stops two people buying the last seat during the redirect — so both need
 * the same release valve. Without it an abandoned checkout holds its seats or
 * its listing forever, and an event can sit permanently "full" having taken no
 * money at all.
 *
 * Settle first, expire second, exactly as bookings do: a charge that turns out
 * to be paid is confirmed rather than thrown away, and only a hold that is both
 * unresolved and past the expiry is released.
 */
async function reconcileHolds<T extends { id: number; paymentRef: string | null; expirable: boolean }>(
  label: string,
  list: (staleAfterMin: number, expiryMin: number, limit: number) => Promise<T[]>,
  finalize: (chargeId: string) => Promise<'paid' | 'failed' | 'pending' | 'review'>,
  release: (id: number) => Promise<void>,
): Promise<void> {
  const rows = await list(STALE_AFTER_MIN, HOLD_EXPIRY_MIN, BATCH);
  let confirmed = 0;
  let cancelled = 0;
  let expired = 0;

  for (const row of rows) {
    try {
      // No charge id means checkout died before the gateway was ever called.
      // There is nothing to ask about — the hold is waiting on a payment that
      // cannot exist.
      if (!row.paymentRef?.startsWith('chg_')) {
        if (row.expirable) {
          await release(row.id);
          expired++;
        }
        continue;
      }
      const outcome = await finalize(row.paymentRef);
      if (outcome === 'paid') confirmed++;
      else if (outcome === 'failed') cancelled++;
      // 'review': money was taken but does not match the hold. The seats stay
      // held for staff; releasing them would resell what someone paid for.
      else if (outcome === 'review') continue;
      else if (row.expirable) {
        await release(row.id);
        expired++;
      }
    } catch (err) {
      console.error(`[reconcile] ${label} finalize failed for`, row.id, err);
    }
  }

  if (rows.length > 0) {
    console.log(
      `[reconcile] ${label}: checked ${rows.length}, confirmed ${confirmed}, ` +
        `cancelled ${cancelled}, expired ${expired}`,
    );
  }
}

let timer: NodeJS.Timeout | undefined;
let running = false;

/** Start the periodic sweep. No-op unless a redirect gateway is configured. */
export function startReconciler(intervalMs = 2 * 60 * 1000): void {
  if (paymentProvider.kind !== 'redirect') return;
  if (timer) return;
  const run = async () => {
    // Do not stack sweeps if Tap is temporarily slow; one active batch is enough.
    if (running) return;
    running = true;
    try {
      await reconcileLegacyCancelledPayments();
      await reconcilePendingPayments();
      await reconcileLateCaptures();
      await reconcileHolds('event seats', listStaleSeatHolds, finalizeSeatCharge, releaseSeats);
      await reconcileHolds(
        'wanted listings',
        listStaleListingHolds,
        finalizeListingCharge,
        releaseListing,
      );
      await reconcileHolds('booking moves', listStaleMoves, finalizeMoveCharge, expireMove);
      await recheckReleasedMoves();
    } catch (err) {
      console.error('[reconcile] sweep error', err);
    } finally {
      running = false;
    }
  };
  timer = setInterval(run, intervalMs);
  // Don't let the sweep keep the process alive on shutdown.
  if (typeof timer.unref === 'function') timer.unref();
  console.log(`[reconcile] pending-payment sweep every ${Math.round(intervalMs / 1000)}s`);
  // A first pass shortly after boot catches anything stranded across a restart.
  setTimeout(run, 30 * 1000).unref?.();
}
