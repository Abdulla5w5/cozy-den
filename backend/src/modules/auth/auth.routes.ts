import { Response, Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate';
import { loginLimiter, mailLimiter } from '../../middleware/rateLimit';
import { AUTH_COOKIE, requireAuth, signToken } from '../../middleware/auth';
import { env } from '../../config/env';
import {
  authenticateUser,
  getAccountFlags,
  registerUser,
  upsertGoogleUser,
  verifyGoogleToken,
  UserRow,
} from './auth.service';
import { getBookingsByEmail } from '../bookings/bookings.service';
import { ownBookingActions } from '../bookings/bookings.customer';
import { requestPasswordReset, resetPassword } from './passwordReset';
import {
  sendVerificationEmail,
  verifyEmailToken,
  isEmailVerified,
} from './verification';
import { kuwaitPhoneSchema } from '../../utils/phone';

export const authRouter = Router();

const cookieOpts = {
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: env.cookieSecure,
  // Matches JWT_EXPIRES_IN: one sign-in covers a staff member's whole shift.
  maxAge: 10 * 60 * 60 * 1000,
  path: '/',
};

// Issue the session cookie and return the public user shape.
async function issueSession(res: Response, user: UserRow) {
  const token = signToken({ sub: user.id, email: user.email, name: user.name });
  res.cookie(AUTH_COOKIE, token, cookieOpts);
  return {
    email: user.email,
    name: user.name,
    ...(await getAccountFlags(user.id)),
  };
}

const registerSchema = z.object({
  email: z.string().trim().email().max(200),
  name: z.string().trim().min(1).max(120),
  phone: kuwaitPhoneSchema,
  password: z.string().min(8).max(200),
});

// POST /api/auth/register — universal sign up (auto-signs in).
authRouter.post('/register', mailLimiter, validate(registerSchema), async (req, res, next) => {
  try {
    const user = await registerUser(req.body.email, req.body.name, req.body.phone, req.body.password);
    // New self-registered accounts start unverified; email the confirm link.
    // Caught here: a failed token write must not become an unhandled rejection.
    sendVerificationEmail({ id: user.id, name: user.name, email: user.email }).catch((e) =>
      console.error('[verify] could not send verification email', e),
    );
    res.status(201).json({ user: await issueSession(res, user) });
  } catch (err) {
    next(err);
  }
});

const loginSchema = z.object({
  email: z.string().trim().email().max(200),
  password: z.string().min(1).max(200),
});

// POST /api/auth/login
authRouter.post('/login', loginLimiter, validate(loginSchema), async (req, res, next) => {
  try {
    const user = await authenticateUser(req.body.email, req.body.password);
    res.json({ user: await issueSession(res, user) });
  } catch (err) {
    next(err);
  }
});

const googleSchema = z.object({
  idToken: z.string().min(10).max(5000),
  // Existing Google accounts can sign in without re-entering contact details;
  // creating a new Google account still requires this in the service below.
  phone: kuwaitPhoneSchema.optional(),
});

// POST /api/auth/google — verify a Google ID token, then create/login the user.
authRouter.post('/google', loginLimiter, validate(googleSchema), async (req, res, next) => {
  try {
    const g = await verifyGoogleToken(req.body.idToken);
    const user = await upsertGoogleUser(g.email, g.name, g.emailVerified, req.body.phone);
    res.json({ user: await issueSession(res, user) });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/logout
authRouter.post('/logout', (_req, res) => {
  res.clearCookie(AUTH_COOKIE, { ...cookieOpts, maxAge: undefined });
  res.json({ ok: true });
});

// GET /api/auth/bookings — the signed-in user's own booking history.
//
// Guest checkout only ever collects an email, so history is matched on that
// address alone. That makes a CONFIRMED address the thing standing between an
// account and someone else's booking: anyone could register as a guest's email
// and read their reservation — including its verification code, which is the
// capability that gets you the table at the counter. So an unverified account
// gets an empty list and a flag the UI turns into "confirm your email first".
authRouter.get('/bookings', requireAuth, async (req, res, next) => {
  try {
    if (!(await isEmailVerified(req.user!.sub))) {
      res.json({ bookings: [], emailUnverified: true });
      return;
    }
    const bookings = await getBookingsByEmail(req.user!.email, req.user!.sub);
    res.json({
      // Only the member's own bookings (those with their code) can be changed online.
      bookings: bookings.map((b) =>
        b.verificationCode && b.rescheduled !== undefined
          ? {
              ...b,
              ...ownBookingActions({
                status: b.status,
                source: b.source,
                date: b.date,
                timeSlot: b.timeSlot,
                hostKind: b.hostKind,
                rescheduled: b.rescheduled,
              }),
            }
          : b,
      ),
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/auth/me — current session (incl. staff flag).
authRouter.get('/me', requireAuth, async (req, res, next) => {
  try {
    res.json({
      user: {
        email: req.user!.email,
        name: req.user!.name,
        ...(await getAccountFlags(req.user!.sub)),
      },
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/auth/verify-email?token=... — the link target from the email. Marks
// the account verified, then redirects the browser to a friendly result page.
authRouter.get('/verify-email', async (req, res) => {
  const site = env.publicUrl || `${req.protocol}://${req.get('host')}`;
  const ok = await verifyEmailToken(String(req.query.token || '')).catch(() => false);
  res.redirect(`${site}/verify-email?status=${ok ? 'ok' : 'invalid'}`);
});

// POST /api/auth/resend-verification — re-send the link for the signed-in user.
authRouter.post('/resend-verification', mailLimiter, requireAuth, async (req, res, next) => {
  try {
    if (await isEmailVerified(req.user!.sub)) {
      res.json({ alreadyVerified: true });
      return;
    }
    await sendVerificationEmail({
      id: req.user!.sub,
      name: req.user!.name,
      email: req.user!.email,
    });
    res.json({ sent: true });
  } catch (err) {
    next(err);
  }
});

const forgotSchema = z.object({ email: z.string().trim().email().max(200) });

// POST /api/auth/forgot-password — email a reset link.
//
// Always answers the same, whether or not the address has an account. Varying
// the response (or the timing, or the status code) would turn this into a way
// to discover which of our customers' emails are registered.
authRouter.post('/forgot-password', mailLimiter, validate(forgotSchema), async (req, res, next) => {
  try {
    await requestPasswordReset(req.body.email);
    res.json({ sent: true });
  } catch (err) {
    next(err);
  }
});

const resetSchema = z.object({
  token: z.string().trim().min(32).max(200),
  password: z.string().min(8).max(200),
});

// POST /api/auth/reset-password — redeem the link and set a new password.
// Signs the user in afterwards, since they have just proven both inbox access
// and knowledge of the new password.
authRouter.post('/reset-password', loginLimiter, validate(resetSchema), async (req, res, next) => {
  try {
    await resetPassword(req.body.token, req.body.password);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
