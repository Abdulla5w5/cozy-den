import { FormEvent, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { useI18n } from '../i18n';

interface Preview {
  guestName: string;
  paidCents: number;
  counterCents: number;
  rule: 'full' | 'half' | 'none';
  suggestedCents: number;
}

/** "3.50", "3.500", "٣٫٥" as 1/100 KD; null if it is not an amount. */
function parseAmount(typed: string): number | null {
  const value = typed
    .trim()
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٫٬,]/g, '.');
  if (!/^\d+(\.\d{1,2}0?)?$/.test(value)) return null;
  return Math.round(parseFloat(value) * 100);
}

/**
 * Cancelling a table booking: the table frees at once, and what goes back to the
 * customer is worked out by the café's Terms and can be changed (for a host fee,
 * say). Nothing is sent from the site: the amount joins the refunds to make.
 */
export function CancelBookingDialog({
  bookingId,
  table,
  date,
  time,
  onClose,
  onDone,
}: {
  bookingId: number;
  table: string;
  date: string;
  time: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t, money } = useI18n();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLFormElement>(null);
  const edited = useRef(false);
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    let active = true;
    api
      .get<Preview>(`/staff/bookings/${bookingId}/cancel-preview`)
      .then((p) => {
        if (!active) return;
        setPreview(p);
        if (!edited.current) setAmount((p.suggestedCents / 100).toFixed(2));
      })
      .catch((e) => active && setError(e instanceof Error ? e.message : tRef.current('staff.wbActionFailed')));
    return () => {
      active = false;
    };
  }, [bookingId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
      // Keep Tab inside the dialog.
      if (e.key === 'Tab' && dialogRef.current) {
        const items = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>('input, button, [tabindex="0"]'),
        ).filter((el) => !(el as HTMLInputElement).disabled);
        if (items.length === 0) {
          e.preventDefault();
          return;
        }
        const first = items[0];
        const last = items[items.length - 1];
        const at = document.activeElement;
        if (!dialogRef.current.contains(at)) {
          e.preventDefault();
          first.focus();
        } else if (e.shiftKey && at === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && at === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  // Focus moves in, the page behind stays still, and focus goes back on close.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialogRef.current?.querySelector<HTMLElement>('h3')?.focus();
    return () => {
      document.body.style.overflow = overflow;
      before?.focus?.();
    };
  }, []);

  // Once the amount field shows up, start typing there.
  const hasAmount = !!preview && preview.paidCents > 0;
  useEffect(() => {
    if (hasAmount) dialogRef.current?.querySelector<HTMLInputElement>('input')?.focus();
  }, [hasAmount]);

  const cents = parseAmount(amount);
  const tooMuch = !!preview && cents !== null && cents > preview.paidCents;

  async function go(e: FormEvent) {
    e.preventDefault();
    if (!preview || cents === null || tooMuch) return;
    setBusy(true);
    setError(null);
    try {
      await api.post(`/staff/bookings/${bookingId}/cancel`, { refundCents: cents });
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('staff.wbActionFailed'));
      setBusy(false);
    }
  }

  return (
    <div className="cancel-backdrop" role="presentation" onClick={() => !busy && onClose()}>
      <form
        className="cancel-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cancel-dialog-title"
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        onSubmit={go}
      >
        <h3 id="cancel-dialog-title" tabIndex={-1}>
          {t('staff.cancelTitle')}
          {preview ? <>: <bdi>{preview.guestName}</bdi></> : null}
        </h3>
        <p className="muted">
          {table} · {date} <bdi dir="ltr">{time}</bdi>
        </p>
        {!preview && !error && <p>{t('loading')}</p>}
        {preview && (
          <>
            <p>{t('staff.cancelFrees')}</p>
            {preview.paidCents > 0 ? (
              <>
                <p>
                  {t('staff.cancelPaid', { amount: money(preview.paidCents) })}{' '}
                  <strong>{t(`staff.cancelRule.${preview.rule}`)}</strong>
                </p>
                <label className="field">
                  {t('staff.cancelRefund')}
                  <input
                    inputMode="decimal"
                    value={amount}
                    onChange={(e) => {
                      edited.current = true;
                      setAmount(e.target.value);
                    }}
                    dir="ltr"
                    aria-invalid={cents === null || tooMuch}
                  />
                </label>
                {cents === null && amount !== '' && (
                  <p className="wb-error" role="alert">
                    {t('staff.cancelBadAmount')}
                  </p>
                )}
                {tooMuch && (
                  <p className="wb-error" role="alert">
                    {t('staff.cancelTooMuch', { amount: money(preview.paidCents) })}
                  </p>
                )}
                <p className="muted">{t('staff.cancelHelp')}</p>
              </>
            ) : (
              <p className="muted">{t('staff.cancelNothingPaid')}</p>
            )}
            {preview.counterCents > 0 && (
              <p className="wb-error">{t('staff.cancelCounter', { amount: money(preview.counterCents) })}</p>
            )}
          </>
        )}
        {error && (
          <p className="wb-error" role="alert">
            {error}
          </p>
        )}
        <div className="host-actions">
          <button className="primary" disabled={busy || !preview || cents === null || tooMuch}>
            {busy ? t('staff.wbWorking') : t('staff.cancelGo')}
          </button>
          <button type="button" className="link" disabled={busy} onClick={onClose}>
            {t('staff.wbBack')}
          </button>
        </div>
      </form>
    </div>
  );
}
