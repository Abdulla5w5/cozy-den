import { FormEvent, useEffect, useState } from 'react';
import { api } from '../api/client';
import { formatDay } from '../formatDay';
import { useI18n } from '../i18n';
import { clock12 } from '../clock12';
import { SESSION_LENGTHS, startsFor } from '../sessionTimes';

/** The service night running now in Kuwait (it rolls over at 14:00). */
const tonight = () => new Date(Date.now() + (3 - 14) * 3600_000).toISOString().slice(0, 10);

export interface EditableSession {
  id: number;
  gameTitle: string;
  sessionDate: string | null;
  startTime: string | null;
  durationMin?: number;
  minPlayers: number;
  maxPlayers: number;
  seatsTaken?: number;
}

/** "Sat, 28 Nov 2026 00:30 (after midnight)": the night, as the date field
 *  and the card show it to staff. */
function useWhen() {
  const { t, lang } = useI18n();
  return (night: string | null, start: string | null) =>
    night
      ? `${formatDay(night, lang)}${start ? ` \u2068${clock12(start)}\u2069` : ''}${
          start && Number(start.slice(0, 2)) < 14 ? ` (${t('wb.afterMidnight')})` : ''
        }`
      : t('wb.timeToArrange');
}

/**
 * Staff: move a Wanted Board session, or change its player counts. Moving it
 * tells everyone in it, so that is confirmed first. The server checks it all
 * again, and refuses if someone else changed the session meanwhile.
 */
export function EditSession({
  session,
  busy,
  setBusy,
  onClose,
  onDone,
}: {
  session: EditableSession;
  /** Held by the page, so nothing else can be started meanwhile. */
  busy: boolean;
  setBusy: (b: boolean) => void;
  onClose: () => void;
  /** Saved. The message is for the card. */
  onDone: (message: string) => void;
}) {
  const { t } = useI18n();
  const lengthText = (m: number) => (m === 120 ? t('wb.lengthTwo') : t('wb.length', { n: m / 60 }));
  const when = useWhen();
  // What staff were shown when they opened this, whatever the list does since.
  const [was] = useState({
    sessionDate: session.sessionDate ?? '',
    startTime: session.startTime,
    durationMin: session.durationMin ?? 120,
    minPlayers: session.minPlayers,
    maxPlayers: session.maxPlayers,
  });
  const [date, setDate] = useState(was.sessionDate);
  const [time, setTime] = useState(was.startTime ?? '');
  const [length, setLength] = useState(was.durationMin);
  const [min, setMin] = useState(was.minPlayers);
  const [max, setMax] = useState(was.maxPlayers);
  const [error, setError] = useState<string | null>(null);

  const taken = session.seatsTaken ?? 0;
  const starts = startsFor(date, length, 1);
  const start = starts.includes(time) ? time : '';
  const moved = date !== was.sessionDate || start !== was.startTime || length !== was.durationMin;

  async function save(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!date) return setError(t('wb.dateRequired'));
    if (!start) return setError(t('wb.startRequired'));
    if (max < min) return setError(t('wb.rangeBad'));
    // Only when lowered: a late payment can leave more seats taken than the maximum.
    if (max < taken && max < was.maxPlayers) return setError(t('staff.wbMaxTaken', { n: taken }));
    if (
      moved &&
      !window.confirm(
        t('staff.wbMoveConfirm', {
          game: session.gameTitle,
          from: `${when(was.sessionDate, was.startTime)} (${lengthText(was.durationMin)})`,
          to: `${when(date, start)} (${lengthText(length)})`,
        }),
      )
    ) {
      return;
    }
    setBusy(true);
    try {
      const r = await api.put<{ moved: boolean }>(`/staff/wanted/${session.id}`, {
        sessionDate: date,
        startTime: start,
        durationMin: length,
        minPlayers: min,
        maxPlayers: max,
        expected: was,
      });
      onDone(t(r.moved ? 'staff.wbMoved' : 'staff.wbSaved'));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('staff.wbActionFailed'));
      setBusy(false);
    }
  }

  return (
    <form className="session-editor" onSubmit={save}>
      <label className="field">
        {t('wb.date')}
        <input type="date" min={tonight()} value={date} onChange={(e) => setDate(e.target.value)} />
      </label>
      <label className="field">
        {t('wb.startTime')}
        <select value={start} onChange={(e) => setTime(e.target.value)}>
          <option value="">{t('wb.pickTime')}</option>
          {starts.map((s) => (
            <option key={s} value={s}>
              {Number(s.slice(0, 2)) < 14 ? `${clock12(s)} (${t('wb.afterMidnight')})` : clock12(s)}
            </option>
          ))}
        </select>
      </label>
      {date && starts.length === 0 && <p className="wb-error">{t('staff.wbNoTimes')}</p>}
      <label className="field">
        {t('wb.sessionLength')}
        <select value={length} disabled={taken > 0} onChange={(e) => setLength(Number(e.target.value))}>
          {SESSION_LENGTHS.map((m) => (
            <option key={m} value={m}>
              {lengthText(m)}
            </option>
          ))}
        </select>
      </label>
      <div className="session-editor-pair">
        <label className="field">
          {t('wb.min')}
          <input type="number" min={1} max={50} value={min} onChange={(e) => setMin(Number(e.target.value))} />
        </label>
        <label className="field">
          {t('wb.max')}
          <input
            type="number"
            min={Math.min(Math.max(1, taken), was.maxPlayers)}
            max={50}
            value={max}
            onChange={(e) => setMax(Number(e.target.value))}
          />
        </label>
      </div>
      <p className="muted">{t(taken > 0 ? 'staff.wbEditPaid' : 'staff.wbEditHint')}</p>
      {error && (
        <p className="wb-error" role="alert">
          {error}
        </p>
      )}
      <div className="host-actions">
        <button className="primary" disabled={busy}>
          {busy ? t('staff.wbWorking') : t('staff.changeSave')}
        </button>
        <button type="button" className="link" disabled={busy} onClick={onClose}>
          {t('staff.wbBack')}
        </button>
      </div>
    </form>
  );
}

/** Staff: cancel a session, with an optional message to the players. */
export function CancelSession({
  session,
  owed,
  busy,
  setBusy,
  onClose,
  onDone,
}: {
  session: EditableSession;
  /** "2 payments, KD 14.00" to refund by hand, or null. */
  owed: string | null;
  busy: boolean;
  setBusy: (b: boolean) => void;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const when = useWhen();
  const [note, setNote] = useState('');
  // What staff were shown: a session moved meanwhile is not cancelled unseen.
  const [was] = useState({ sessionDate: session.sessionDate ?? '', startTime: session.startTime });
  const [error, setError] = useState<string | null>(null);

  async function go(e: FormEvent) {
    e.preventDefault();
    const ask = [
      t('staff.wbCancelConfirm', {
        game: session.gameTitle,
        when: when(was.sessionDate, was.startTime),
      }),
      ...(owed ? [t('staff.wbCancelOwed', { owed })] : []),
    ].join('\n\n');
    if (!window.confirm(ask)) return;
    setError(null);
    setBusy(true);
    try {
      await api.post(`/staff/wanted/${session.id}/cancel`, { note: note.trim(), expected: was });
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('staff.wbActionFailed'));
      setBusy(false);
    }
  }

  return (
    <form className="session-editor" onSubmit={go}>
      <label className="field">
        {t('staff.wbCancelNote')}
        <textarea value={note} maxLength={500} rows={3} onChange={(e) => setNote(e.target.value)} />
      </label>
      <p className="muted">{t(owed ? 'staff.wbCancelHint' : 'staff.wbCancelHintFree')}</p>
      {error && (
        <p className="wb-error" role="alert">
          {error}
        </p>
      )}
      <div className="host-actions">
        <button className="primary" disabled={busy}>
          {busy ? t('staff.wbWorking') : t('staff.wbCancelGo')}
        </button>
        <button type="button" className="link" disabled={busy} onClick={onClose}>
          {t('staff.wbBack')}
        </button>
      </div>
    </form>
  );
}

interface PostTable {
  id: number;
  label: string;
  capacity: number;
  fits: boolean;
  free: boolean;
  current: boolean;
}

interface PostHost {
  id: number;
  name: string;
  canHost: boolean;
  free: boolean;
  inWindow: boolean;
  current: boolean;
}

interface PostHosts {
  hosts: PostHost[];
  hostRequired: boolean;
  hostedByPoster: boolean;
}

/**
 * Staff choose the table a Wanted Board session holds: as they approve it, or
 * later (change it, or clear it). Only tables that seat the maximum and are free
 * for the session's whole time can be picked; the server checks it again.
 */
export function ChooseTable({
  postId,
  mode,
  busy,
  setBusy,
  onClose,
  onDone,
}: {
  postId: number;
  mode: 'approve' | 'table';
  busy: boolean;
  setBusy: (b: boolean) => void;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const { t } = useI18n();
  const [tables, setTables] = useState<PostTable[] | null>(null);
  const [choice, setChoice] = useState<string>('');
  const [hosts, setHosts] = useState<PostHosts | null>(null);
  const [hostChoice, setHostChoice] = useState<string>('');
  const [hostsFailed, setHostsFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setFailed(false);
    Promise.allSettled([
      api.get<{ tables: PostTable[] }>(`/staff/wanted/${postId}/tables`),
      api.get<PostHosts>(`/staff/wanted/${postId}/hosts`),
    ])
      .then(([tr, hr]) => {
        if (!active) return;
        if (tr.status === 'rejected') return setFailed(true);
        const r = tr.value;
        setTables(r.tables);
        // The table it holds now, else the smallest free one that fits.
        const cur = r.tables.find((x) => x.current);
        const first = r.tables.find((x) => x.free && x.fits);
        setChoice(String(cur?.id ?? (mode === 'approve' ? first?.id ?? '' : '')));
        // The table can still be chosen if the Game Masters did not load; the
        // host is then left as it is.
        setHostsFailed(hr.status === 'rejected');
        if (hr.status === 'fulfilled') {
          setHosts(hr.value);
          setHostChoice(String(hr.value.hosts.find((x) => x.current)?.id ?? ''));
        } else {
          setHosts(null);
        }
      });
    return () => {
      active = false;
    };
  }, [postId, mode, attempt]);

  async function save(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const tableId = choice === '' ? null : Number(choice);
    // A Game Master who posted it hosts it, and one not loaded is left alone:
    // either way the host is kept as it is.
    const hostId = !hosts || hosts.hostedByPoster ? undefined : hostChoice === '' ? null : Number(hostChoice);
    if (hostId != null && tableId === null) {
      setError(t('staff.wbHostNeedsTable'));
      return;
    }
    const host = hostId === undefined ? {} : { hostId };
    setBusy(true);
    try {
      if (mode === 'approve') {
        await api.post(`/staff/wanted/${postId}/moderate`, { decision: 'approve', tableId, ...host });
        onDone(t('staff.wbApproved'));
      } else {
        await api.put(`/staff/wanted/${postId}/table`, { tableId, ...host });
        onDone(t(tableId === null ? 'staff.wbTableCleared' : 'staff.wbTableSaved'));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('staff.wbActionFailed'));
      setBusy(false);
    }
  }

  return (
    <form className="session-editor" onSubmit={save}>
      {failed ? (
        <p className="wb-error" role="alert">
          {t('wb.loadFailed')}{' '}
          <button type="button" className="link" onClick={() => setAttempt((n) => n + 1)}>
            {t('wb.retry')}
          </button>
        </p>
      ) : tables === null ? (
        <p>{t('loading')}</p>
      ) : (
        <>
          <label className="field">
            {t('staff.wbTable')}
            <select value={choice} onChange={(e) => setChoice(e.target.value)}>
              <option
                value=""
                disabled={!!hosts && (hosts.hostRequired || (hosts.hostedByPoster && hosts.hosts.some((x) => x.current)) || hostChoice !== '')}
              >
                {t(mode === 'approve' ? 'staff.wbTableLater' : 'staff.wbTableNone')}
              </option>
              {tables.map((x) => {
                const ok = x.fits && (x.free || x.current);
                return (
                  <option key={x.id} value={x.id} disabled={!ok}>
                    {x.label} ({x.capacity})
                    {!x.fits ? ` · ${t('staff.wbTableSmall')}` : !x.free ? ` · ${t('staff.wbTableBusy')}` : ''}
                  </option>
                );
              })}
            </select>
          </label>
          <p className="muted">{t('staff.wbTableHint')}</p>
          {hostsFailed && <p className="wb-error">{t('staff.wbHostLoadFailed')}</p>}
          {hosts && hosts.hostedByPoster ? (
            <p>
              {t('staff.wbHost')}:{' '}
              <bdi>{hosts.hosts.find((x) => x.current)?.name ?? '—'}</bdi> ({t('staff.wbHostPoster')})
            </p>
          ) : hosts && (hosts.hosts.length > 0 || hosts.hostRequired) ? (
            <>
              <label className="field">
                {t('staff.wbHost')}
                <select value={hostChoice} onChange={(e) => setHostChoice(e.target.value)}>
                  <option value="">{t(hosts.hostRequired ? 'staff.wbHostPick' : 'staff.wbHostNone')}</option>
                  {hosts.hosts.map((x) => (
                    <option key={x.id} value={x.id} disabled={!x.current && (!x.free || !x.canHost)}>
                      {x.name}
                      {!x.free ? ` · ${t('staff.wbHostBusy')}` : !x.inWindow ? ` · ${t('staff.wbHostNoWindow')}` : ''}
                    </option>
                  ))}
                </select>
              </label>
              <p className="muted">
                {t(
                  hosts.hostRequired && hosts.hosts.length === 0
                    ? 'staff.wbHostNoneSetUp'
                    : hosts.hostRequired
                      ? 'staff.wbHostRequired'
                      : 'staff.wbHostHint',
                )}
              </p>
            </>
          ) : null}
        </>
      )}
      {error && (
        <p className="wb-error" role="alert">
          {error}
        </p>
      )}
      <div className="host-actions">
        <button className="primary" disabled={busy || tables === null}>
          {busy ? t('staff.wbWorking') : t(mode === 'approve' ? 'staff.wbApprove' : 'staff.changeSave')}
        </button>
        <button type="button" className="link" disabled={busy} onClick={onClose}>
          {t('staff.wbBack')}
        </button>
      </div>
    </form>
  );
}
