import { useEffect } from 'react';
import { useI18n } from '../i18n';
import { TermsBody, termsTitle } from '../pages/TermsPage';

/** The terms over the booking form: read, then close or agree. */
export function TermsDialog({
  onClose,
  onAgree,
}: {
  onClose: () => void;
  onAgree: () => void;
}) {
  const { t, lang } = useI18n();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    // The page behind stays put while the terms scroll.
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
    };
  }, [onClose]);
  return (
    <div className="terms-backdrop" onClick={onClose}>
      <div
        className="terms-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="terms-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="terms-dialog-head">
          <h2 id="terms-dialog-title">{termsTitle(lang)}</h2>
          <button type="button" className="terms-dialog-x" onClick={onClose} aria-label={t('bk.termsClose')}>
            ✕
          </button>
        </div>
        <div className="terms-dialog-body">
          <TermsBody />
        </div>
        <div className="terms-dialog-actions">
          <button type="button" onClick={onClose}>
            {t('bk.termsClose')}
          </button>
          <button type="button" className="primary" onClick={onAgree} autoFocus>
            {t('bk.termsAgree')}
          </button>
        </div>
      </div>
    </div>
  );
}
