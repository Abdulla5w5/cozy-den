import { FormEvent, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, ApiError } from '../api/client';
import { useI18n } from '../i18n';
import { Booking, formatHours, Game, HistoryEntry } from '../types';
import { QrPass } from '../components/QrPass';

/** Customer profile: booking history + the games they've logged playing. */
export function MyBookings() {
  const navigate = useNavigate();
  const { t, money } = useI18n();
  const [bookings, setBookings] = useState<Booking[] | null>(null);
  // The API withholds history until the address is confirmed — see
  // auth.routes.ts. Distinguish that from a genuinely empty history.
  const [unverified, setUnverified] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  // One booking's cancel or move panel open at a time.
  const [panel, setPanel] = useState<{ id: number; what: 'cancel' | 'move' } | null>(null);
  // While a cancel or move is being sent, nothing else on the cards can start.
  const [busy, setBusy] = useState(false);
  // Kept as a key, so it follows a language switch.
  const [notice, setNotice] = useState<{ tone: 'ok' | 'info' | 'error'; key: string; vars?: Record<string, string> } | null>(
    null,
  );
  const noticeRef = useRef<HTMLDivElement>(null);
  const [reload, setReload] = useState(0);
  const [params, setParams] = useSearchParams();

  useEffect(() => {
    api
      .get<{ bookings: Booking[]; emailUnverified?: boolean }>('/auth/bookings')
      .then((r) => {
        setBookings(r.bookings);
        setUnverified(r.emailUnverified === true);
        setLoadFailed(false);
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) navigate('/register');
        // A failed load is not "no bookings": the list on screen stays.
        else setLoadFailed(true);
      });
  }, [navigate, reload]);

  // Back from the payment page with the browser's Back button: the page comes
  // back as it was left, mid-request. Start again from what the server has.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      setBusy(false);
      setPanel(null);
      setReload((n) => n + 1);
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  // Back from paying for a move.
  useEffect(() => {
    const move = params.get('move');
    if (!move) return;
    const key = ['paid', 'failed', 'pending', 'review'].includes(move) ? move : 'error';
    setNotice({ tone: key === 'paid' ? 'ok' : key === 'pending' ? 'info' : 'error', key: `acct.move.${key}` });
    params.delete('move');
    setParams(params, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A result is shown at the top of the list: bring it into view.
  useEffect(() => {
    if (!notice) return;
    noticeRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    noticeRef.current?.focus({ preventScroll: true });
  }, [notice]);

  function done(key: string, vars?: Record<string, string>) {
    setPanel(null);
    setBusy(false);
    setNotice({ tone: 'ok', key, vars });
    setReload((n) => n + 1);
  }

  function toggle(id: number, what: 'cancel' | 'move') {
    setNotice(null);
    setPanel(panel?.id === id && panel.what === what ? null : { id, what });
  }

  return (
    <div>
      <header className="page-header left">
        <span className="eyebrow">{t('nav.mybookings')}</span>
        <h1>{t('acct.title')}</h1>
        <p className="muted">{t('acct.sub')}</p>
      </header>

      {/* Always present, so screen readers hear what is put in it. */}
      <div ref={noticeRef} tabIndex={-1} role={notice?.tone === 'error' ? 'alert' : 'status'}>
        {notice && (
          <p className={notice.tone === 'error' ? 'alert error' : 'alert booking-change-notice'}>
            {t(notice.key, notice.vars)}
          </p>
        )}
      </div>
      {loadFailed && (
        <p className="alert error" role="alert">
          {t('wb.loadFailed')}{' '}
          <button type="button" className="link" onClick={() => setReload((n) => n + 1)}>
            {t('wb.retry')}
          </button>
        </p>
      )}
      {bookings === null ? (
        !loadFailed && <p>{t('loading')}</p>
      ) : unverified ? (
        <div className="card">
          <p className="muted">{t('acct.verifyFirst')}</p>
        </div>
      ) : bookings.length === 0 ? (
        <div className="card">
          <p className="muted">{t('acct.empty')}</p>
          <Link to="/book" className="cta button" style={{ marginTop: '1rem' }}>
            {t('home.book')}
          </Link>
        </div>
      ) : (
        <div className="feature-grid">
          {bookings.map((b) => (
            <div className={`feature-card ${panel?.id === b.id ? 'has-panel' : ''}`} key={b.id}>
              <div className="mcard-top">
                <span className={`status ${b.status}`}>{t(`status.${b.status}`)}</span>
                <span className="price">
                  {money(b.totalCents)}
                  {b.source === 'staff_manual' && <small> · {t('acct.payAtCafe')}</small>}
                </span>
              </div>
              <h3>{b.tableLabel}</h3>
              <p className="muted">
                {b.date} · {b.timeSlot}
                {Number(b.timeSlot.slice(0, 2)) < 14 ? ` (${t('wb.afterMidnight')})` : ''} (
                {t('bk.sessionHours', { n: formatHours(b.durationMin) })})
              </p>
              {/* Only bookings made from this account carry their code; one
                  staff entered under the same email does not. */}
              {b.verificationCode ? (
                <span className="tag">{b.verificationCode}</span>
              ) : (
                <span className="muted">{t('acct.codeAtCounter')}</span>
              )}
              {b.rescheduled && <span className="tag">{t('acct.movedOnce')}</span>}
              {b.checkinToken && <BookingPass booking={b} />}
              {(b.canMove || b.canCancel) && (
                <div className="booking-own-actions">
                  {b.canMove && (
                    <button
                      type="button"
                      className="link"
                      disabled={busy}
                      aria-expanded={panel?.id === b.id && panel.what === 'move'}
                      onClick={() => toggle(b.id, 'move')}
                    >
                      {t('acct.moveBtn')}
                    </button>
                  )}
                  {b.canCancel && (
                    <button
                      type="button"
                      className="link danger"
                      disabled={busy}
                      aria-expanded={panel?.id === b.id && panel.what === 'cancel'}
                      onClick={() => toggle(b.id, 'cancel')}
                    >
                      {t('acct.cancelBtn')}
                    </button>
                  )}
                </div>
              )}
              {panel?.id === b.id && panel.what === 'cancel' && (
                <CancelOwn booking={b} busy={busy} setBusy={setBusy} onClose={() => setPanel(null)} onDone={done} />
              )}
              {panel?.id === b.id && panel.what === 'move' && (
                <MoveOwn booking={b} busy={busy} setBusy={setBusy} onClose={() => setPanel(null)} onDone={done} />
              )}
            </div>
          ))}
        </div>
      )}

      <SeatPasses />

      <GameHistory />
    </div>
  );
}

/** Cancel one's own booking: the refund by the Terms, shown before confirming. */
function CancelOwn({
  booking,
  busy,
  setBusy,
  onClose,
  onDone,
}: {
  booking: Booking;
  busy: boolean;
  setBusy: (b: boolean) => void;
  onClose: () => void;
  onDone: (key: string, vars?: Record<string, string>) => void;
}) {
  const { t, money } = useI18n();
  const [preview, setPreview] = useState<{ paidCents: number; refundCents: number; rule: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setError(null);
    api
      .get<{ paidCents: number; refundCents: number; rule: string }>(`/bookings/mine/${booking.id}/cancel-preview`)
      .then((p) => active && setPreview(p))
      .catch((e) => active && setError(e instanceof Error ? e.message : t('wb.loadFailed')));
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booking.id, attempt]);

  async function go() {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      // The server refuses if the refund changed since it was shown (the 2-hour mark passed).
      const r = await api.post<{ refundCents: number }>(`/bookings/mine/${booking.id}/cancel`, {
        expectedRefundCents: preview.refundCents,
      });
      onDone(r.refundCents > 0 ? 'acct.cancelledRefund' : 'acct.cancelledNoRefund', {
        amount: money(r.refundCents),
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : t('wb.failed'));
      setBusy(false);
      setAttempt((n) => n + 1);
    }
  }

  return (
    <div className="own-panel">
      {!preview && !error && <p>{t('loading')}</p>}
      {preview && (
        <>
          <p>
            {t(`acct.cancelRule.${preview.rule}`, {
              amount: money(preview.refundCents),
              paid: money(preview.paidCents),
            })}
          </p>
          <p className="muted">{t('acct.cancelNote')}</p>
        </>
      )}
      {error && (
        <p className="alert error" role="alert">
          {error}
        </p>
      )}
      <div className="host-actions">
        <button type="button" className="primary" disabled={busy || !preview} onClick={go}>
          {busy ? t('bk.processing') : t('acct.cancelGo')}
        </button>
        <button type="button" className="link" disabled={busy} onClick={onClose}>
          {t('acct.keepIt')}
        </button>
      </div>
    </div>
  );
}

/** Move one's own booking once: same table, length and party, another time. */
function MoveOwn({
  booking,
  busy,
  setBusy,
  onClose,
  onDone,
}: {
  booking: Booking;
  busy: boolean;
  setBusy: (b: boolean) => void;
  onClose: () => void;
  onDone: (key: string, vars?: Record<string, string>) => void;
}) {
  const { t, money } = useI18n();
  const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
  const [date, setDate] = useState(booking.date >= today ? booking.date : today);
  const [starts, setStarts] = useState<string[] | null>(null);
  const [startsFailed, setStartsFailed] = useState(false);
  const [startsTry, setStartsTry] = useState(0);
  const [slot, setSlot] = useState('');
  const [price, setPrice] = useState<{ priceCents: number; payCents: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The starts the server will accept: free on this booking's own table and part.
  useEffect(() => {
    let active = true;
    setStarts(null);
    setStartsFailed(false);
    setSlot('');
    setPrice(null);
    setError(null);
    if (!date) return;
    api
      .get<{ starts: string[] }>(`/bookings/mine/${booking.id}/move-options?date=${date}`)
      .then((r) => active && setStarts(r.starts))
      .catch((e) => {
        if (!active) return;
        setStartsFailed(true);
        if (e instanceof ApiError && e.status === 409) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [date, booking.id, startsTry]);

  // What the new time costs extra, asked of the server (it decides).
  useEffect(() => {
    let active = true;
    setPrice(null);
    setError(null);
    if (!slot) return;
    api
      .post<{ priceCents: number; payCents: number }>(`/bookings/mine/${booking.id}/move-preview`, {
        date,
        timeSlot: slot,
      })
      .then((p) => active && setPrice(p))
      .catch((e) => active && setError(e instanceof Error ? e.message : t('wb.failed')));
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slot, date, booking.id]);

  async function go() {
    if (!price) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ moved?: true; redirectUrl?: string }>(`/bookings/mine/${booking.id}/move`, {
        date,
        timeSlot: slot,
        expectedPayCents: price.payCents,
      });
      if (r.redirectUrl) {
        // Stays busy: the browser is leaving for the payment page.
        window.location.assign(r.redirectUrl);
        return;
      }
      onDone('acct.move.paid');
    } catch (e) {
      setError(e instanceof Error ? e.message : t('wb.failed'));
      setBusy(false);
    }
  }

  const placeholder = !date
    ? t('acct.movePickDate')
    : starts === null
      ? startsFailed
        ? '—'
        : t('loading')
      : starts.length === 0
        ? t('acct.moveNone')
        : '—';

  return (
    <div className="own-panel">
      <p className="muted">{t('acct.moveRule')}</p>
      <div className="row">
        <label className="field inline">
          {t('wb.date')}
          <input type="date" min={today} value={date} disabled={busy} onChange={(e) => setDate(e.target.value)} />
        </label>
        <label className="field inline">
          {t('wb.startTime')}
          <select
            value={slot}
            disabled={busy || !starts || starts.length === 0}
            onChange={(e) => setSlot(e.target.value)}
          >
            <option value="">{placeholder}</option>
            {(starts ?? []).map((s) => (
              <option key={s} value={s}>
                {Number(s.slice(0, 2)) < 14 ? `${s} (${t('wb.afterMidnight')})` : s}
              </option>
            ))}
          </select>
        </label>
      </div>
      {startsFailed && !error && (
        <p className="alert error" role="alert">
          {t('wb.loadFailed')}{' '}
          <button type="button" className="link" onClick={() => setStartsTry((n) => n + 1)}>
            {t('wb.retry')}
          </button>
        </p>
      )}
      {price && (
        <p>{price.payCents > 0 ? t('acct.movePay', { amount: money(price.payCents) }) : t('acct.moveFree')}</p>
      )}
      {error && (
        <p className="alert error" role="alert">
          {error}
        </p>
      )}
      <div className="host-actions">
        <button type="button" className="primary" disabled={busy || !slot || !price} onClick={go}>
          {busy
            ? t('bk.processing')
            : price && price.payCents > 0
              ? t('acct.movePayGo', { amount: money(price.payCents) })
              : t('acct.moveGo')}
        </button>
        <button type="button" className="link" disabled={busy} onClick={onClose}>
          {t('acct.keepIt')}
        </button>
      </div>
    </div>
  );
}

function GameHistory() {
  const { t } = useI18n();
  const [history, setHistory] = useState<HistoryEntry[] | null>(null);
  const [games, setGames] = useState<Game[]>([]);
  const [gameId, setGameId] = useState<number | ''>('');
  const [playedDate, setPlayedDate] = useState(new Date().toISOString().slice(0, 10));
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function load() {
    api
      .get<{ history: HistoryEntry[] }>('/history')
      .then((r) => setHistory(r.history))
      .catch(() => setHistory([]));
  }

  useEffect(() => {
    load();
    api.get<{ games: Game[] }>('/games').then((r) => setGames(r.games)).catch(() => {});
  }, []);

  async function add(e: FormEvent) {
    e.preventDefault();
    if (gameId === '') return;
    setBusy(true);
    setNote(null);
    try {
      const r = await api.post<{ alreadyLogged: boolean }>('/history', {
        gameId,
        playedDate,
      });
      if (r.alreadyLogged) setNote(t('gh.already'));
      setGameId('');
      load();
    } catch (err) {
      setNote(err instanceof Error ? err.message : 'Failed.');
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: number) {
    await api.del(`/history/${id}`).catch(() => {});
    load();
  }

  return (
    <section className="section">
      <div className="section-head">
        <h2 className="sec-primary">{t('gh.title')}</h2>
        <div className="rule" />
      </div>
      <p className="muted">{t('gh.sub')}</p>

      <form className="summary manual-form" onSubmit={add}>
        <div className="row">
          <label className="field inline">
            {t('gh.pick')}
            <select
              value={gameId}
              onChange={(e) => setGameId(e.target.value === '' ? '' : Number(e.target.value))}
            >
              <option value="">—</option>
              {games.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.title}
                </option>
              ))}
            </select>
          </label>
          <label className="field inline">
            {t('gh.date')}
            <input
              type="date"
              max={new Date().toISOString().slice(0, 10)}
              value={playedDate}
              onChange={(e) => setPlayedDate(e.target.value)}
            />
          </label>
          <button className="primary" disabled={busy || gameId === ''}>
            {t('gh.save')}
          </button>
        </div>
        {note && <p className="muted">{note}</p>}
      </form>

      {history === null ? (
        <p>{t('loading')}</p>
      ) : history.length === 0 ? (
        <p className="muted">{t('gh.empty')}</p>
      ) : (
        <div className="feature-grid">
          {history.map((h) => (
            <div className="feature-card" key={h.id}>
              <span className="pill">{h.category}</span>
              <h3>{h.title}</h3>
              <p className="muted">{h.played_date}</p>
              <button className="link" onClick={() => remove(h.id)}>
                {t('gh.remove')}
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** The QR pass for one of the customer's own bookings, opened on demand so a
 *  long history is not a wall of codes. Shown only while it would scan. */
function BookingPass({ booking }: { booking: Booking }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const yesterday = new Date(Date.now() + 3 * 3600_000 - 864e5).toISOString().slice(0, 10);
  if (!booking.checkinToken || booking.date < yesterday) return null;
  if (!['pending', 'arrived'].includes(booking.status)) return null;
  return (
    <div className="booking-pass">
      <button type="button" className="link" onClick={() => setOpen((o) => !o)}>
        {open ? t('qr.hide') : t('qr.show')}
      </button>
      {open && (
        <QrPass
          token={booking.checkinToken}
          lines={[`${booking.tableLabel} · ${booking.date}`, `${booking.timeSlot} · ${booking.partySize}`]}
        />
      )}
    </div>
  );
}

interface SeatPass {
  kind: 'event' | 'wanted';
  title: string;
  date: string;
  timeSlot: string | null;
  people: number;
  token: string;
  checkedIn: boolean;
}

/** Event and Wanted Board seats still to come, so a pass can always be found
 *  again after leaving the page that first showed it. */
function SeatPasses() {
  const { t } = useI18n();
  const [passes, setPasses] = useState<SeatPass[]>([]);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    api
      .get<{ passes: SeatPass[] }>('/checkin/mine')
      .then((r) => setPasses(r.passes))
      .catch(() => setPasses([]));
  }, []);

  if (passes.length === 0) return null;
  return (
    <section className="section">
      <h2>{t('qr.seatPasses')}</h2>
      <div className="feature-grid">
        {passes.map((p) => (
          <div className="feature-card" key={p.token}>
            <span className="tag">{t(`ci.kind.${p.kind}`)}</span>
            <h3>{p.title}</h3>
            <p className="muted">
              {p.date}
              {p.timeSlot ? ` · ${p.timeSlot}` : ''} · {t('bk.people', { n: p.people })}
            </p>
            {p.checkedIn ? (
              <p className="muted">{t('ci.already')}</p>
            ) : (
              <div className="booking-pass">
                <button
                  type="button"
                  className="link"
                  onClick={() => setOpen(open === p.token ? null : p.token)}
                >
                  {open === p.token ? t('qr.hide') : t('qr.show')}
                </button>
                {open === p.token && (
                  <QrPass token={p.token} lines={[p.title, `${p.date} ${p.timeSlot ?? ''}`.trim()]} />
                )}
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
