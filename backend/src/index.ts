import { createApp } from './app';
import { env } from './config/env';
import { pool } from './db/pool';
import { bootstrapStaff } from './modules/staff/team.service';
import { startReconciler } from './modules/bookings/reconcile';
import { startReminders } from './notifications/reminders';
import { priceDecemberStaffBookings } from './modules/bookings/bookings.service';

const app = createApp();

const server = app.listen(env.port, () => {
  const addr = server.address();
  const bind = typeof addr === 'object' && addr ? `${addr.address}:${addr.port}` : `:${env.port}`;
  console.log(`[cozy-den] API listening on ${bind} (${env.nodeEnv})`);
  // Break-glass only: promotes STAFF_ALLOWED_EMAILS accounts when the team is
  // empty. A no-op once anyone has staff access.
  bootstrapStaff().catch((err) => console.error('[cozy-den] staff bootstrap failed', err));
  // Safety net for redirect payments: confirms bookings that were paid but
  // never came back via redirect/webhook. No-op under the mock provider.
  startReconciler();
  // Emails (and bell notices) a reminder 3 hours before each paid booking.
  startReminders();
  // One-off and idempotent: December's staff bookings entered before prices.
  priceDecemberStaffBookings().catch((err) => console.error('[staff-price] backfill failed', err));
});

// Graceful shutdown so in-flight requests finish and the pool closes cleanly.
async function shutdown(signal: string) {
  console.log(`\n[cozy-den] ${signal} received, shutting down...`);
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}
// A stray rejected promise is logged, not allowed to take the server down
// (Node exits on one by default), which would drop payment returns in flight.
process.on('unhandledRejection', (reason) => {
  console.error('[process] unhandled promise rejection', reason);
});
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
