import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, ApiError } from '../api/client';
import { checkoutToken } from '../checkoutToken';
import { DndFacts } from '../components/DndSection';
import { TermsDialog } from '../components/TermsDialog';
import { formatDay } from '../formatDay';
import { useI18n } from '../i18n';
import { isKuwaitPhone } from '../phone';
import { Booking } from '../types';

/**
 * Book a D&D session: a day, a Dungeon Master, a length and start, and 3 to 6
 * players. The server sends every session that is open and checks the choice and
 * the price again at checkout; it also finds the D&D table.
 */
interface Master {
  id: number;
  name: string;
  bio: string;
  photoUrl: string | null;
  feeCents: number;
}
interface Day {
  date: string;
  seatCents: number;
  masters: { id: number; starts: { timeSlot: string; lengths: number[] }[] }[];
}
interface Openings {
  masters: Master[];
  days: Day[];
  minPlayers: number;
  maxPlayers: number;
}

interface Draft {
  date: string;
  masterId: number;
  length: number;
  timeSlot: string;
  party: number;
  guestName: string;
  guestPhone: string;
}

// Kept across the payment page, so a failed payment comes back to a form that
// is ready to try again.
const DRAFT_KEY = 'cd_dnd_draft';
function saveDraft(d: Draft) {
  try {
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify(d));
  } catch {
    /* ignore */
  }
}
function readDraftOnReturn(): Draft | null {
  try {
    if (!new URLSearchParams(window.location.search).get('payment')) return null;
    const raw = sessionStorage.getItem(DRAFT_KEY);
    return raw ? (JSON.parse(raw) as Draft) : null;
  } catch {
    return null;
  }
}

/** The night runs past midnight, so a 00:00 start is on the next calendar day. */
const isAfterMidnight = (slot: string) => Number(slot.slice(0, 2)) < 14;

function endLabel(start: string, durationMin: number): string {
  const [h, m] = start.split(':').map(Number);
  const end = (h * 60 + m + durationMin) % (24 * 60);
  return `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
}

const PAY_MESSAGE: Record<string, string> = {
  failed: 'dnd.payFailed',
  error: 'bk.payError',
  review: 'bk.payReview',
  pending: 'bk.payPending',
};

export function DndPage() {
  const { t, money, lang } = useI18n();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [draft] = useState<Draft | null>(readDraftOnReturn);

  const [data, setData] = useState<Openings | null>(null);
  const [failed, setFailed] = useState(false);
  const [date, setDate] = useState(draft?.date ?? '');
  const [masterId, setMasterId] = useState<number | null>(draft?.masterId ?? null);
  const [length, setLength] = useState(draft?.length ?? 180);
  const [timeSlot, setTimeSlot] = useState(draft?.timeSlot ?? '');
  const [party, setParty] = useState(draft?.party ?? 4);
  const [guestName, setGuestName] = useState(draft?.guestName ?? '');
  const [guestPhone, setGuestPhone] = useState(draft?.guestPhone ?? '');
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [termsOpen, setTermsOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // A fast double tap must not start two payments.
  const sending = useRef(false);

  const load = useCallback(() => {
    setFailed(false);
    return api
      .get<Openings>(`/hosts/dnd?retry=${checkoutToken()}`)
      .then(setData)
      .catch(() => setFailed(true));
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    api
      .get<{ user: { name: string; phone: string | null } }>('/auth/me')
      .then((r) => {
        setGuestName((typed) => typed || r.user.name);
        if (r.user.phone) setGuestPhone((typed) => typed || r.user.phone!);
      })
      .catch(() => {});
  }, []);

  // What is chosen, kept only while it is still open.
  const day = data?.days.find((d) => d.date === date) ?? null;
  const open = day?.masters.find((m) => m.id === masterId) ?? null;
  const master = open ? data!.masters.find((m) => m.id === open.id) ?? null : null;
  const lengths = open ? [...new Set(open.starts.flatMap((s) => s.lengths))].sort((a, b) => a - b) : [];
  const len = lengths.includes(length) ? length : lengths[0];
  const starts = open ? open.starts.filter((s) => s.lengths.includes(len)) : [];
  const start = starts.some((s) => s.timeSlot === timeSlot) ? timeSlot : '';
  // The session kept from before is gone (returning from payment, or a reload).
  const lost = !!data && !!timeSlot && !start;

  const seatsCents = day ? day.seatCents * party : 0;
  const totalCents = seatsCents + (master?.feeCents ?? 0);
  const phoneOk = isKuwaitPhone(guestPhone);
  const ready = !!day && !!master && !!start && !!guestName.trim() && phoneOk && acceptedTerms;
  const payment = searchParams.get('payment') ?? '';
  const payMessage = PAY_MESSAGE[payment];
  // Money may already have been taken: no ready-to-pay form under the message.
  const settling = !!payMessage && payment !== 'failed';

  // Back from the payment page with the browser's Back button: the page comes
  // back as it was left, mid-request. Start again from what is open now.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      sending.current = false;
      setSubmitting(false);
      void load();
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, [load]);

  // A day kept from before may be further down the list than it shows.
  const daysRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = daysRef.current;
    const chosen = box?.querySelector<HTMLElement>('.active');
    if (box && chosen) box.scrollTop += chosen.getBoundingClientRect().top - box.getBoundingClientRect().top - 8;
    // Only when the list arrives, not on every tap.
  }, [data, settling]);

  function clearPayment() {
    if (!searchParams.has('payment')) return;
    searchParams.delete('payment');
    setSearchParams(searchParams, { replace: true });
  }

  async function submit() {
    if (!ready || sending.current) return;
    sending.current = true;
    setError(null);
    setSubmitting(true);
    try {
      const res = await api.post<{ booking?: Booking; redirectUrl?: string }>('/bookings/dnd', {
        dungeonMasterId: master!.id,
        date,
        timeSlot: start,
        durationMin: len,
        partySize: party,
        guestName: guestName.trim(),
        guestPhone,
        acceptedTerms,
        retryToken: checkoutToken(),
        expectedTotalCents: totalCents,
      });
      if (res.redirectUrl) {
        saveDraft({ date, masterId: master!.id, length: len, timeSlot: start, party, guestName, guestPhone });
        window.location.assign(res.redirectUrl);
        return; // keep the button busy while the browser leaves
      }
      if (res.booking) navigate(`/confirmation/${res.booking.verificationCode}`);
    } catch (e) {
      const reason = e instanceof ApiError ? (e.details as { reason?: string } | undefined)?.reason : undefined;
      setError(
        reason === 'taken'
          ? t('dnd.lost')
          : reason === 'price' || reason === 'notice'
            ? t(`dnd.err.${reason}`)
            : e instanceof ApiError
              ? e.message
              : t('bk.wrong'),
      );
      // Someone may have just taken it, or a price changed: show what is open now.
      if (e instanceof ApiError && e.status === 409) void load();
    }
    sending.current = false;
    setSubmitting(false);
  }

  return (
    <div className="card booking-card dnd-page">
      <header className="dnd-intro">
        <span className="booking-kicker">{t('dnd.kicker')}</span>
        <h1>{t('dnd.title')}</h1>
        <p>{t('dnd.sub')}</p>
        <DndFacts
          min={data?.minPlayers ?? 3}
          max={data?.maxPlayers ?? 6}
          from={data?.days.length ? money(Math.min(...data.days.map((d) => d.seatCents))) : null}
        />
        <p className="muted">{t('dnd.plusFee')}</p>
      </header>

      {payMessage && (
        <div className="alert error" role="alert">
          {t(payMessage)}
        </div>
      )}

      {settling ? (
        <div className="actions">
          <Link to="/account">{t('nav.mybookings')}</Link>
          <button
            type="button"
            onClick={() => {
              clearPayment();
              setTimeSlot('');
            }}
          >
            {t('dnd.another')}
          </button>
        </div>
      ) : failed && !data ? (
        <p className="wb-error" role="alert">
          {t('dnd.loadFailed')}{' '}
          <button type="button" className="link" onClick={() => void load()}>
            {t('wb.retry')}
          </button>
        </p>
      ) : !data ? (
        <p>{t('loading')}</p>
      ) : data.days.length === 0 ? (
        <p className="dnd-empty">{t('dnd.none')}</p>
      ) : (
        <>
          <section className="dnd-step">
            <h2 id="dnd-day">{t('dnd.day')}</h2>
            <div ref={daysRef} className="dnd-days" role="group" aria-labelledby="dnd-day">
              {data.days.map((d) => (
                <button
                  key={d.date}
                  type="button"
                  className={`booking-slot dnd-day ${d.date === date ? 'active' : ''}`}
                  aria-pressed={d.date === date}
                  onClick={() => {
                    clearPayment();
                    setDate(d.date);
                    setTimeSlot('');
                    // Only one Dungeon Master that day: nothing to choose.
                    if (d.masters.length === 1) setMasterId(d.masters[0].id);
                  }}
                >
                  <span>{formatDay(d.date, lang)}</span>
                  <small>{t('bk.perSeat', { amount: money(d.seatCents) })}</small>
                </button>
              ))}
            </div>
          </section>

          {day && (
            <section className="dnd-step">
              <h2 id="dnd-master">{t('dnd.master')}</h2>
              <div className="host-cards dnd-masters" role="group" aria-labelledby="dnd-master">
                {day.masters.map(({ id }) => {
                  const m = data.masters.find((x) => x.id === id)!;
                  return (
                    <button
                      key={id}
                      type="button"
                      className={`host-card ${id === masterId ? 'active' : ''}`}
                      aria-pressed={id === masterId}
                      onClick={() => {
                        setMasterId(id);
                        setTimeSlot('');
                      }}
                    >
                      <MasterFace master={m} />
                      <span className="host-card-text">
                        <strong>
                          <bdi>{m.name}</bdi>
                        </strong>
                        <small>{t('dnd.masterFee', { amount: money(m.feeCents) })}</small>
                        {m.bio && (
                          <span className="dnd-bio" dir="auto">
                            {m.bio}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {open && (
            <section className="dnd-step">
              <h2 id="dnd-length">{t('dnd.howLong')}</h2>
              <div className="share-choice dnd-lengths" role="group" aria-labelledby="dnd-length">
                {lengths.map((l) => (
                  <button
                    key={l}
                    type="button"
                    className={`share-option ${l === len ? 'active' : ''}`}
                    aria-pressed={l === len}
                    onClick={() => {
                      setLength(l);
                      // Not lost, only too late in the night for this length.
                      if (!open.starts.some((s) => s.timeSlot === timeSlot && s.lengths.includes(l))) {
                        setTimeSlot('');
                      }
                    }}
                  >
                    <strong>{t('dnd.hours', { n: l / 60 })}</strong>
                  </button>
                ))}
              </div>
              <h2 id="dnd-start">{t('dnd.start')}</h2>
              <div className="dnd-starts" role="group" aria-labelledby="dnd-start">
                {starts.map((s) => (
                  <button
                    key={s.timeSlot}
                    type="button"
                    className={`booking-slot ${s.timeSlot === start ? 'active' : ''}`}
                    aria-pressed={s.timeSlot === start}
                    onClick={() => setTimeSlot(s.timeSlot)}
                  >
                    <span dir="ltr">
                      {s.timeSlot}–{endLabel(s.timeSlot, len)}
                    </span>
                    {isAfterMidnight(s.timeSlot) && <small>{t('wb.afterMidnight')}</small>}
                  </button>
                ))}
              </div>
            </section>
          )}

          {lost && !error && (
            <div className="alert error" role="status">
              {t('dnd.lost')}
            </div>
          )}

          {day && master && start && (
            <section className="dnd-step">
              <label className="field">
                {t('dnd.howMany')}
                <select value={party} onChange={(e) => setParty(Number(e.target.value))}>
                  {Array.from(
                    { length: data.maxPlayers - data.minPlayers + 1 },
                    (_, i) => data.minPlayers + i,
                  ).map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>

              <h2>{t('dnd.details')}</h2>
              <label className="field">
                {t('bk.name')}
                <input value={guestName} maxLength={120} onChange={(e) => setGuestName(e.target.value)} />
              </label>
              <label className="field">
                {t('bk.phone')}
                <input
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  dir="ltr"
                  placeholder={t('auth.phonePh')}
                  value={guestPhone}
                  onChange={(e) => setGuestPhone(e.target.value)}
                  aria-invalid={guestPhone !== '' && !phoneOk}
                />
                <small className={`muted field-hint ${guestPhone !== '' && !phoneOk ? 'is-error' : ''}`}>
                  {guestPhone !== '' && !phoneOk ? t('bk.phoneInvalid') : t('bk.phoneHint')}
                </small>
              </label>

              <div className="summary">
                <p>
                  <strong>{formatDay(date, lang)}</strong> ·{' '}
                  <span dir="ltr">
                    {start}–{endLabel(start, len)}
                  </span>
                  {isAfterMidnight(start) && ` (${t('wb.afterMidnight')})`}{' '}
                  · {t('host.kind.dnd')}: <bdi>{master.name}</bdi>
                </p>
                <ul>
                  <li>
                    {t('dnd.seatLine', { n: party, each: money(day.seatCents) })} — {money(seatsCents)}
                  </li>
                  <li>
                    {t('dnd.masterLine')} — {money(master.feeCents)}
                  </li>
                </ul>
                <p className="total">
                  {t('bk.total')} {money(totalCents)}
                </p>
              </div>

              <label className="terms-check">
                <input
                  type="checkbox"
                  checked={acceptedTerms}
                  onChange={(e) => setAcceptedTerms(e.target.checked)}
                />
                <span>
                  {t('bk.terms1')}{' '}
                  <a
                    href="/terms"
                    onClick={(e) => {
                      e.preventDefault();
                      setTermsOpen(true);
                    }}
                  >
                    {t('bk.terms2')}
                  </a>{' '}
                  {t('bk.terms3')}
                </span>
              </label>
              {termsOpen && (
                <TermsDialog
                  onClose={() => setTermsOpen(false)}
                  onAgree={() => {
                    setAcceptedTerms(true);
                    setTermsOpen(false);
                  }}
                />
              )}

              <div className="pay-note">
                <span aria-hidden="true">🔒</span>
                <p className="muted">{t('bk.paySecure')}</p>
              </div>
              <div className="actions">
                <button type="button" className="primary" disabled={submitting || !ready} onClick={() => void submit()}>
                  {submitting ? t('bk.processing') : t('bk.pay', { amount: money(totalCents) })}
                </button>
              </div>
            </section>
          )}
          {error && (
            <div className="alert error" role="alert">
              {error}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** Their photo, or their initial when there is none or it does not load. */
function MasterFace({ master }: { master: Master }) {
  const [broken, setBroken] = useState(false);
  return master.photoUrl && !broken ? (
    <img src={master.photoUrl} alt="" width={64} height={64} onError={() => setBroken(true)} />
  ) : (
    <span className="host-initial" aria-hidden="true">
      {[...master.name.trim()][0]?.toUpperCase()}
    </span>
  );
}
