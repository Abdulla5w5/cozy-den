/**
 * Mail transport. Real SMTP when SMTP_URL is configured, otherwise the console
 * stub — so local development and any environment without credentials keeps
 * working instead of erroring on every send.
 *
 * SMTP_URL is provider-agnostic; it works with SES, Postmark, Resend, Mailgun,
 * Gmail app passwords, etc. Example:
 *   smtps://user:pass@smtp.eu-west-1.amazonaws.com:465
 */
import type { Transporter } from 'nodemailer';
import { env } from '../config/env';

export interface Mailer {
  send(msg: { to: string; subject: string; text: string }): Promise<void>;
}

class ConsoleMailer implements Mailer {
  async send(msg: { to: string; subject: string; text: string }): Promise<void> {
    // In production the body is withheld: these messages carry verification
    // links and booking codes, and this path already means the mail was never
    // delivered — no reason to also spill the contents into the log stream.
    if (env.isProd) {
      console.error(
        `[mailer] NOT DELIVERED (SMTP_URL unset) — to=${msg.to} subject=${msg.subject}`,
      );
      return;
    }
    console.log('\n===== [STUB EMAIL — set SMTP_URL to send for real] =====');
    console.log(`To:      ${msg.to}`);
    console.log(`Subject: ${msg.subject}`);
    console.log(msg.text);
    console.log('========================\n');
  }
}

class SmtpMailer implements Mailer {
  private transport: Transporter | undefined;

  constructor(private readonly url: string) {}

  private getTransport(): Transporter {
    if (this.transport) return this.transport;
    // SMTP is configured in production, but many processes serve only page and
    // catalogue traffic. Load Nodemailer on the first actual email and retain
    // the transport after that. A two-connection pool queues bursts while
    // bounding sockets and buffers on the 512 MB service instance.
    const nodemailer = require('nodemailer') as typeof import('nodemailer');
    // Pooled so a burst of staff notifications reuses one connection.
    // Options ride on the URL (nodemailer parses query params) because the
    // typed (url, defaults) overload treats the second argument as defaults.
    const separator = this.url.includes('?') ? '&' : '?';
    const pooled = `${this.url}${separator}pool=true&maxConnections=2&maxMessages=100`;
    this.transport = nodemailer.createTransport(pooled);
    return this.transport;
  }

  async send(msg: { to: string; subject: string; text: string }): Promise<void> {
    await this.getTransport().sendMail({ from: env.mailFrom, ...msg });
  }
}

function createMailer(): Mailer {
  if (!env.smtpUrl) {
    if (env.isProd) {
      console.error(
        '[mailer] ***** SMTP_URL IS NOT SET IN PRODUCTION *****\n' +
          '[mailer] No email leaves this server: booking receipts, email\n' +
          '[mailer] verification links, and complaint alerts are all dropped.\n' +
          '[mailer] Customers cannot confirm their address, which also means\n' +
          '[mailer] they cannot see their booking history.',
      );
    }
    return new ConsoleMailer();
  }
  console.log('[mailer] SMTP transport configured');
  return new SmtpMailer(env.smtpUrl);
}

export const mailer: Mailer = createMailer();

/** "18:30" + 240 minutes -> "22:30"; wraps past midnight for late sittings. */
function endTime(start: string, durationMin: number): string {
  const [h, m] = start.split(':').map(Number);
  const end = (h * 60 + m + durationMin) % (24 * 60);
  return `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
}

function hoursLabel(durationMin: number): string {
  const h = durationMin / 60;
  const n = Number.isInteger(h) ? String(h) : h.toFixed(1);
  return `${n}-hour`;
}

export function formatReceiptEmail(booking: {
  guestName: string;
  verificationCode: string;
  date: string;
  timeSlot: string;
  tableLabel: string;
  tableFeeCents: number;
  totalCents: number;
  durationMin: number;
  partySize: number;
  hostKind?: 'normal' | 'clocktower' | 'dnd' | null;
  hostName?: string | null;
  hostFeeCents?: number;
  /** The QR pass link, when the site's address is known. */
  passUrl?: string | null;
}): { subject: string; text: string } {
  const money = (c: number) => `KD ${(c / 100).toFixed(2)}`;
  // The length and headcount are what the customer paid for, so the receipt
  // must state them — a 4-hour, 4-seat booking described as "2-hour session"
  // reads as being charged for something they did not get.
  const session = `${booking.timeSlot}–${endTime(booking.timeSlot, booking.durationMin)} (${hoursLabel(booking.durationMin)} session)`;

  return {
    subject: `Your Cozy Den booking is confirmed — code ${booking.verificationCode}`,
    text: [
      `Hi ${booking.guestName},`,
      '',
      'Your table is booked! Show this code at the counter:',
      '',
      `    ${booking.verificationCode}`,
      '',
      ...(booking.passUrl
        ? ['Or open your QR pass and let staff scan it:', `    ${booking.passUrl}`, '']
        : []),
      `Date:  ${booking.date}`,
      `Time:  ${session}`,
      `Table: ${booking.tableLabel}`,
      `Party: ${booking.partySize} ${booking.partySize === 1 ? 'guest' : 'guests'}`,
      ...(booking.hostKind === 'dnd'
        ? [`Dungeon Master: ${booking.hostName ?? ''} (${money(booking.hostFeeCents ?? 0)})`]
        : booking.hostKind
        ? [
            `Host:  ${booking.hostKind === 'clocktower' ? 'Blood on the Clocktower host' : 'Private game host'} (${money(booking.hostFeeCents ?? 0)})`,
          ]
        : []),
      '',
      `Total paid: ${money(booking.totalCents)}`,
      '',
      'Games and the menu are waiting for you at the café.',
      '',
      'See you soon,',
      'The Cozy Den',
    ].join('\n'),
  };
}

/**
 * The staff copy of a confirmed booking. Leads with when and where, since that
 * is what the counter plans around. The verification code is deliberately left
 * out: it is the customer's claim to the table, and staff already see it on the
 * dashboard, so it has no reason to sit in every staff inbox as well.
 */
export function formatStaffBookingAlert(
  booking: {
    guestName: string;
    guestEmail: string | null;
    guestPhone: string | null;
    date: string;
    timeSlot: string;
    tableLabel: string;
    totalCents: number;
    durationMin: number;
    partySize: number;
    hostName?: string | null;
  },
  dashboardUrl?: string,
): { subject: string; text: string } {
  const money = (c: number) => `KD ${(c / 100).toFixed(2)}`;
  const session = `${booking.timeSlot}–${endTime(booking.timeSlot, booking.durationMin)} (${hoursLabel(booking.durationMin)} session)`;
  const party = `${booking.partySize} ${booking.partySize === 1 ? 'guest' : 'guests'}`;

  return {
    subject: `[Cozy Den] New booking: ${booking.tableLabel}, ${booking.date} ${booking.timeSlot} (${party})`,
    text: [
      'A booking has just been confirmed and paid.',
      '',
      `Date:  ${booking.date}`,
      `Time:  ${session}`,
      `Table: ${booking.tableLabel}`,
      `Party: ${party}`,
      ...(booking.hostName ? [`Host:  ${booking.hostName}`] : []),
      `Guest: ${booking.guestName}`,
      ...(booking.guestPhone ? [`Phone: ${booking.guestPhone}`] : []),
      ...(booking.guestEmail ? [`Email: ${booking.guestEmail}`] : []),
      `Paid:  ${money(booking.totalCents)}`,
      ...(dashboardUrl ? ['', `Open the dashboard: ${dashboardUrl}`] : []),
    ].join('\n'),
  };
}
