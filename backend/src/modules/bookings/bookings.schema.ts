import { z } from 'zod';
import { isValidStart, MAX_SESSION_MIN, SESSION_MIN, STEP_MIN } from '../../utils/slots';
import { isoDate } from '../../utils/dates';
import { kuwaitPhoneSchema } from '../../utils/phone';
import { retryTokenSchema } from '../../utils/retryToken';

// Length is validated against the specific start time in the service layer,
// where closing time and the table's other bookings are known. Here we only
// bound it to something structurally sane so nothing absurd reaches the query.
const durationMin = z
  .number()
  .int()
  .min(SESSION_MIN / 4)
  .max(MAX_SESSION_MIN)
  .refine((v) => v % STEP_MIN === 0, `duration must be a multiple of ${STEP_MIN} minutes`);

// The real ceiling is the table's capacity, checked in the service where the
// table row is loaded. This is the sanity rail.
const partySize = z.number().int().min(1).max(100);

// Postgres text cannot hold a NUL.
const guestName = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((v) => !v.includes('\u0000'), 'That name cannot be used.');

// Guest checkout: table only — no game pre-selection, no food/drink ordering.
// Payment is the flat table-holding fee (server-priced).
export const createBookingSchema = z.object({
  tableId: z.number().int().positive().max(2147483647),
  date: isoDate(),
  timeSlot: z
    .string()
    .refine(isValidStart, 'timeSlot must be a valid 30-minute start time within opening hours'),
  guestName,
  // The phone is how staff reach the customer, so every online booking has
  // one. The email only comes from a signed-in account (history, receipt).
  guestPhone: kuwaitPhoneSchema,
  guestEmail: z.string().trim().email().max(200).optional(),
  // The customer ticked "I agree to the terms" — no booking without it.
  acceptedTerms: z.literal(true, {
    errorMap: () => ({ message: 'Please agree to the terms and conditions to book.' }),
  }),
  durationMin: durationMin.optional(),
  partySize: partySize.optional(),
  // A group promo code; checked against the party in the service.
  promoCode: z.string().trim().max(40).optional(),
  // The browser's checkout token, so a retry can release its own abandoned
  // hold at once (utils/retryToken.ts).
  retryToken: retryTokenSchema,
  // A private game host to join the table (migration 051): the customer picks
  // the option, the server assigns the person. Priced per hour
  // for the whole group, checked in the service.
  hostKind: z.enum(['normal', 'clocktower']).optional(),
  // Book half of a big table, to share it with another small group.
  share: z.boolean().optional(),
  // Only the direct (mock) provider uses a client token. The redirect gateway
  // (Tap) collects payment on its own hosted page, so this is optional.
  paymentToken: z.string().min(1).max(200).optional(),
});

// A D&D session: the customer picks the Dungeon Master and the time; the server
// finds the D&D table. The rules and the price are checked in the service.
export const dndBookingSchema = createBookingSchema
  .pick({
    date: true,
    timeSlot: true,
    guestName: true,
    guestPhone: true,
    acceptedTerms: true,
    retryToken: true,
    paymentToken: true,
  })
  .extend({
    dungeonMasterId: z.number().int().positive().max(2147483647),
    durationMin,
    partySize,
    // What the customer was shown; refused if a price has changed since.
    expectedTotalCents: z.number().int().min(0).max(1000000).optional(),
  });

export type DndBookingInput = z.infer<typeof dndBookingSchema>;

export type CreateBookingInput = z.infer<typeof createBookingSchema>;

// What staff keep on a booking, for staff eyes only. Empty clears it.
export const staffNotes = z
  .string()
  .trim()
  .max(2000)
  // Postgres text cannot hold a NUL, and would answer with a 500.
  .refine((v) => !v.includes('\u0000'), 'Notes cannot contain that character.');
export const staffNotesSchema = z.object({ notes: staffNotes });

// Staff manual entry (phone/WhatsApp bookings): no payment step, contact may be
// a phone number or an email.
export const staffCreateBookingSchema = z.object({
  tableId: z.number().int().positive().max(2147483647),
  date: isoDate(),
  timeSlot: z
    .string()
    .refine(isValidStart, 'timeSlot must be a valid 30-minute start time within opening hours'),
  guestName,
  contact: z.string().trim().min(3).max(200),
  durationMin: durationMin.optional(),
  partySize: partySize.optional(),
  notes: staffNotes.optional(),
  share: z.boolean().optional(),
  // A host the group asked for, picked by staff from those free then.
  host: z
    .object({
      kind: z.enum(['normal', 'clocktower', 'dnd']),
      hostId: z.number().int().positive().max(2147483647),
    })
    .optional(),
});

export type StaffCreateBookingInput = z.infer<typeof staffCreateBookingSchema>;

// Money taken by hand for a booking: the new running total, and the total the
// form started from, so two staff cannot lose each other's entries.
export const counterMoneySchema = z.object({
  counterCents: z.number().int().min(-1000000).max(1000000),
  expectedCents: z.number().int().min(-1000000).max(1000000),
});

// The price of a booking staff entered, with the price the form showed.
export const bookingPriceSchema = z.object({
  priceCents: z.number().int().min(0).max(1000000),
  expectedCents: z.number().int().min(0).max(1000000),
});

// Staff changing a booking: only what is changing is sent, with the booking as
// the form loaded it. If it no longer matches, someone else changed it first.
export const changeBookingSchema = z
  .object({
    tableId: z.number().int().positive().max(2147483647).optional(),
    timeSlot: z
      .string()
      .refine(isValidStart, 'timeSlot must be a valid 30-minute start time within opening hours')
      .optional(),
    durationMin: durationMin.optional(),
    partySize: partySize.optional(),
    // 1 or 2 for a half of a shared table, null for the whole table.
    half: z.union([z.literal(1), z.literal(2), z.null()]).optional(),
    expected: z
      .object({
        tableId: z.number().int(),
        timeSlot: z.string(),
        durationMin: z.number().int(),
        partySize: z.number().int(),
        half: z.number().int().nullable().optional(),
        // The night it was on: a member may have moved it to another day since.
        date: z.string().max(10).optional(),
      })
      .optional(),
  })
  .refine(
    (c) => [c.tableId, c.timeSlot, c.durationMin, c.partySize, c.half].some((v) => v !== undefined),
    'Nothing to change.',
  );

export type BookingChanges = z.infer<typeof changeBookingSchema>;

export const codeParamSchema = z.object({
  code: z.string().trim().min(4).max(32),
});
