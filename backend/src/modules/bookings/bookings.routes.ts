import { Request, Response, Router } from 'express';
import { validate } from '../../middleware/validate';
import { bookingLimiter, promoLimiter } from '../../middleware/rateLimit';
import { ApiError } from '../../middleware/error';
import { env } from '../../config/env';
import { paymentProvider } from '../../payment';
import { z } from 'zod';
import { createBookingSchema, codeParamSchema, dndBookingSchema } from './bookings.schema';
import {
  activeNewcomerCode,
  codeRefusal,
  findActiveCode,
  hasBookedBefore,
} from '../promo/codes.service';
import { optionalAuth, requireAuth } from '../../middleware/auth';
import {
  cancelOwnBooking,
  finalizeMoveCharge,
  moveOwnBooking,
  ownMoveOptions,
  previewOwnCancel,
  previewOwnMove,
} from './bookings.customer';
import { getCodeFee } from '../../utils/pricing';
import { isoDate } from '../../utils/dates';
import {
  createBooking,
  dndCheckoutInput,
  finalizeCharge,
  getBookingByCode,
  OnlineBookingInput,
  startBookingCheckout,
} from './bookings.service';

export const bookingsRouter = Router();

// Absolute base for gateway redirect/webhook URLs. Falls back to the request
// origin in dev if PUBLIC_URL is unset.
function publicBase(req: { protocol: string; get(h: string): string | undefined }): string {
  return env.publicUrl || `${req.protocol}://${req.get('host')}`;
}

// POST /api/bookings — guest checkout.
// Direct provider (mock): create + charge + confirm synchronously, return the
// booking. Redirect provider (Tap): reserve + open a charge, return a
// redirectUrl the frontend sends the browser to.
bookingsRouter.post(
  '/',
  bookingLimiter,
  optionalAuth,
  validate(createBookingSchema, 'body'),
  async (req, res, next) => {
    try {
      await checkout(req, res, req.body, '/api/bookings/tap/return');
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/bookings/dnd — a D&D session with a chosen Dungeon Master.
bookingsRouter.post(
  '/dnd',
  bookingLimiter,
  optionalAuth,
  validate(dndBookingSchema, 'body'),
  async (req, res, next) => {
    try {
      await checkout(req, res, await dndCheckoutInput(req.body, req.user), '/api/bookings/tap/return/dnd');
    } catch (err) {
      next(err);
    }
  },
);

async function checkout(req: Request, res: Response, input: OnlineBookingInput, returnPath: string) {
  if (paymentProvider.kind === 'redirect') {
    const base = publicBase(req);
    const start = await startBookingCheckout(
      input,
      { returnUrl: `${base}${returnPath}`, webhookUrl: `${base}/api/bookings/tap/webhook` },
      req.user,
    );
    // A retry can discover that the earlier attempt actually succeeded. Hand
    // back that booking rather than a second payment page.
    if (start.booking) {
      res.status(201).json({ booking: start.booking });
      return;
    }
    res.status(201).json({ redirectUrl: start.redirectUrl, code: start.code });
    return;
  }
  res.status(201).json({ booking: await createBooking(input, req.user) });
}

// GET /api/bookings/tap/return — Tap redirects the customer's browser here with
// ?tap_id=chg_xxx after they pay. We verify with Tap, then bounce the browser
// to the confirmation (or the booking page with an error). Public by design —
// it trusts nothing from the query beyond the charge id, which it re-verifies.
// A D&D session comes back on /tap/return/dnd, to its own page.
bookingsRouter.get(['/tap/return', '/tap/return/dnd'], async (req, res) => {
  const page = req.path.endsWith('/dnd') ? 'dnd' : 'book';
  const site = env.publicUrl || `${req.protocol}://${req.get('host')}`;
  const chargeId = String(req.query.tap_id || '');
  if (!chargeId) return res.redirect(`${site}/${page}?payment=error`);
  try {
    const { outcome, code } = await finalizeCharge(chargeId, 'return');
    if (outcome === 'paid' && code) return res.redirect(`${site}/confirmation/${code}`);
    if (outcome === 'review') return res.redirect(`${site}/${page}?payment=review`);
    if (outcome === 'pending') return res.redirect(`${site}/${page}?payment=pending`);
    return res.redirect(`${site}/${page}?payment=failed`);
  } catch (err) {
    console.error('[tap] return handler failed', err);
    return res.redirect(`${site}/${page}?payment=error`);
  }
});

// POST /api/bookings/tap/webhook — Tap's server-to-server notification. The
// reliable confirmation path: it fires even if the customer closes the tab
// before the redirect. We re-verify with Tap rather than trusting the body, so
// it's safe without parsing Tap's drift-prone signature. 200 once handled, so
// Tap stops; 500 if handling failed, so Tap tries again.
bookingsRouter.post('/tap/webhook', async (req, res) => {
  try {
    const chargeId = String(req.body?.id || '');
    if (chargeId) await finalizeCharge(chargeId, 'webhook');
  } catch (err) {
    // A 5xx makes Tap retry. Settling is idempotent, so a retry is safe, and
    // without one a payment that hit a database blip would never be settled.
    console.error('[tap] webhook handler failed', err);
    res.status(500).json({ received: false });
    return;
  }
  res.status(200).json({ received: true });
});

// ---------- A member's own booking: cancel, or move it once ----------

const ownIdParam = z.object({ id: z.coerce.number().int().positive().max(2147483647) });
const moveSchema = z.object({
  date: isoDate(),
  timeSlot: z.string().max(5),
  // What the member was shown; refused if the price has changed since.
  expectedPayCents: z.number().int().min(0).max(1000000).optional(),
});
const cancelSchema = z.object({ expectedRefundCents: z.number().int().min(0).max(1000000).optional() });
const moveOptionsQuery = z.object({ date: isoDate() });

// GET /api/bookings/mine/:id/move-options?date= — the starts it can move to.
bookingsRouter.get(
  '/mine/:id/move-options',
  requireAuth,
  validate(ownIdParam, 'params'),
  validate(moveOptionsQuery, 'query'),
  async (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store');
      res.json({ starts: await ownMoveOptions(Number(req.params.id), req.user!.sub, String(req.query.date)) });
    } catch (err) {
      next(err);
    }
  },
);

// GET /api/bookings/mine/:id/cancel-preview — what cancelling now gives back.
bookingsRouter.get('/mine/:id/cancel-preview', requireAuth, validate(ownIdParam, 'params'), async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await previewOwnCancel(Number(req.params.id), req.user!.sub));
  } catch (err) {
    next(err);
  }
});

// POST /api/bookings/mine/:id/cancel — the refund is worked out again here.
bookingsRouter.post('/mine/:id/cancel', requireAuth, validate(ownIdParam, 'params'), validate(cancelSchema), async (req, res, next) => {
  try {
    res.json(await cancelOwnBooking(Number(req.params.id), req.user!, req.body.expectedRefundCents));
  } catch (err) {
    next(err);
  }
});

// POST /api/bookings/mine/:id/move-preview — what moving to this time costs extra.
bookingsRouter.post(
  '/mine/:id/move-preview',
  requireAuth,
  validate(ownIdParam, 'params'),
  validate(moveSchema),
  async (req, res, next) => {
    try {
      res.json(await previewOwnMove(Number(req.params.id), req.user!.sub, req.body.date, req.body.timeSlot));
    } catch (err) {
      next(err);
    }
  },
);

// POST /api/bookings/mine/:id/move — moved now, or a payment page for the difference.
bookingsRouter.post(
  '/mine/:id/move',
  bookingLimiter,
  requireAuth,
  validate(ownIdParam, 'params'),
  validate(moveSchema),
  async (req, res, next) => {
    try {
      const base = publicBase(req);
      res.json(
        await moveOwnBooking(
          Number(req.params.id),
          req.user!,
          req.body.date,
          req.body.timeSlot,
          {
            returnUrl: `${base}/api/bookings/move/return`,
            webhookUrl: `${base}/api/bookings/move/webhook`,
          },
          req.body.expectedPayCents,
        ),
      );
    } catch (err) {
      next(err);
    }
  },
);

// GET /api/bookings/move/return — the browser back from paying for a move.
bookingsRouter.get('/move/return', async (req, res) => {
  const site = publicBase(req);
  const chargeId = String(req.query.tap_id || '');
  if (!chargeId) return res.redirect(`${site}/account?move=error`);
  try {
    const outcome = await finalizeMoveCharge(chargeId);
    return res.redirect(`${site}/account?move=${outcome}`);
  } catch (err) {
    console.error('[tap] move return failed', err);
    return res.redirect(`${site}/account?move=error`);
  }
});

// POST /api/bookings/move/webhook — settles a move even if the tab was closed.
bookingsRouter.post('/move/webhook', async (req, res) => {
  try {
    const chargeId = String(req.body?.id || '');
    if (chargeId) await finalizeMoveCharge(chargeId);
  } catch (err) {
    console.error('[tap] move webhook failed', err);
    res.status(500).json({ received: false });
    return;
  }
  res.status(200).json({ received: true });
});

const promoCheckQuery = z.object({
  code: z.string().trim().min(1).max(40),
  date: isoDate(),
});

// GET /api/bookings/newcomer-offer — the newcomer code for the site banner;
// null when staff have switched it off, or for a member who has booked before.
bookingsRouter.get('/newcomer-offer', optionalAuth, async (req, res, next) => {
  try {
    if (req.user && (await hasBookedBefore(req.user.email))) {
      res.json({ offer: null });
      return;
    }
    const c = await activeNewcomerCode();
    res.json({ offer: c ? { code: c.code, percentOff: c.percentOff } : null });
  } catch (err) {
    next(err);
  }
});

// GET /api/bookings/promo-check?code=&date= — is this promo code valid, and
// what does it charge on that date (its percentage, or its hourly prices: null
// on a day it has none, or a holiday priced by hand)? Display only: checkout checks the code again. Rate-limited with
// bookings so codes cannot be guessed by the thousand. Registered before
// /:code, which would otherwise swallow it.
bookingsRouter.get(
  '/promo-check',
  promoLimiter,
  optionalAuth,
  validate(promoCheckQuery, 'query'),
  async (req, res, next) => {
    try {
      const found = await findActiveCode(String(req.query.code));
      if (!found) throw new ApiError(404, 'That promo code is not valid.');
      // A newcomer code is refused up front (signed out, or booked before).
      // A group code's size rule is left to the page, since the party can
      // still change there.
      const refusal =
        found.kind === 'newcomer' ? await codeRefusal(found, 1, req.user) : null;
      res.json({
        code: found.code,
        kind: found.kind,
        minParty: found.minParty,
        percentOff: found.percentOff,
        refusal: refusal?.code ?? null,
        fee: found.hourly ? await getCodeFee(found.hourly, String(req.query.date)) : null,
      });
    } catch (err) {
      next(err);
    }
  },
);

// GET /api/bookings/:code — confirmation lookup. The unguessable code is the
// capability, so no auth is needed; anyone without the code cannot enumerate.
bookingsRouter.get(
  '/:code',
  validate(codeParamSchema, 'params'),
  async (req, res, next) => {
    try {
      const booking = await getBookingByCode(req.params.code);
      if (!booking) throw new ApiError(404, 'Booking not found.');
      // Carries the QR pass key, so never kept by a cache along the way.
      res.set('Cache-Control', 'no-store');
      res.json({ booking });
    } catch (err) {
      next(err);
    }
  }
);
