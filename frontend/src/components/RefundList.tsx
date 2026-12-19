import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import { useI18n } from '../i18n';
import { clock12 } from '../clock12';

interface Refund {
  id: number;
  code: string;
  guestName: string;
  contact: string;
  tableLabel: string;
  date: string;
  timeSlot: string;
  paidCents: number;
  refundDueCents: number;
  keptCents: number;
  refunded: boolean;
}

/**
 * Table bookings staff cancelled that owe the customer money. Nothing is sent
 * from here: staff refund in Tap, then tick the booking off. The owed ones stay
 * on top until every one is ticked, so no refund is forgotten.
 */
export function RefundList({ refreshKey }: { refreshKey: number }) {
  const { t, money } = useI18n();
  const [rows, setRows] = useState<Refund[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<number | null>(null);
  // A tick shown at once, while it saves.
  const [ticking, setTicking] = useState<{ id: number; value: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback((): Promise<boolean> => {
    return api
      .get<{ refunds: Refund[] }>('/staff/refunds')
      .then((r) => {
        setRows(r.refunds);
        setFailed(false);
        return true;
      })
      // The list already on screen stays.
      .catch(() => {
        setFailed(true);
        return false;
      });
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  async function tick(r: Refund, value: boolean) {
    setError(null);
    setBusy(r.id);
    setTicking({ id: r.id, value });
    try {
      await api.put(`/staff/bookings/${r.id}/refunded`, { refunded: value });
    } catch (e) {
      setError(e instanceof Error ? e.message : t('staff.wbActionFailed'));
    }
    await load();
    setTicking(null);
    setBusy(null);
  }

  if (failed && rows === null) {
    return (
      <p className="wb-error" role="alert">
        {t('wb.loadFailed')}{' '}
        <button type="button" className="link" onClick={() => void load()}>
          {t('wb.retry')}
        </button>
      </p>
    );
  }
  if (!rows) return null;
  const staleNote = failed ? (
    <p className="wb-error" role="alert">
      {t('wb.loadFailed')}{' '}
      <button type="button" className="link" onClick={() => void load()}>
        {t('wb.retry')}
      </button>
    </p>
  ) : null;
  const owed = rows.filter((r) => !r.refunded);
  const made = rows.filter((r) => r.refunded);
  if (owed.length === 0 && made.length === 0) return staleNote;
  const total = owed.reduce((s, r) => s + r.refundDueCents, 0);

  const line = (r: Refund) => {
    const value = ticking?.id === r.id ? ticking.value : r.refunded;
    return (
      <li key={r.id} className="refund-row">
        <div>
          <strong>
            <bdi>{r.guestName}</bdi>
          </strong>{' '}
          <span className="muted">
            <bdi dir="ltr">{r.contact}</bdi> · {r.tableLabel} · {r.date} <bdi>{clock12(r.timeSlot)}</bdi>
          </span>
          <br />
          <span className="refund-amount">
            {t('staff.refundDue', { amount: money(r.refundDueCents) })}
          </span>{' '}
          <span className="muted">
            {t('staff.refundOf', { paid: money(r.paidCents) })}
            {r.keptCents > 0 ? ` · ${t('staff.refundKept', { kept: money(r.keptCents) })}` : ''}
          </span>
        </div>
        <label className="terms-check wb-refund">
          <input
            type="checkbox"
            checked={value}
            disabled={busy !== null}
            aria-label={`${t('staff.wbRefunded')}: ${r.guestName}, ${money(r.refundDueCents)}`}
            onChange={(e) => void tick(r, e.target.checked)}
          />
          <span>{t('staff.wbRefunded')}</span>
        </label>
      </li>
    );
  };

  return (
    <section className="refund-panel" aria-label={t('staff.refundsTitle')}>
      <h3>
        {owed.length > 0
          ? t('staff.refundsOwed', { n: owed.length, amount: money(total) })
          : t('staff.refundsNone')}
      </h3>
      {owed.length > 0 && <p className="muted">{t('staff.refundsHelp')}</p>}
      {staleNote}
      {error && (
        <p className="wb-error" role="alert">
          {error}
        </p>
      )}
      {owed.length > 0 && <ul className="refund-list">{owed.map(line)}</ul>}
      {made.length > 0 && (
        <details>
          <summary>{t('staff.refundsMade', { n: made.length })}</summary>
          <ul className="refund-list">{made.map(line)}</ul>
        </details>
      )}
    </section>
  );
}
