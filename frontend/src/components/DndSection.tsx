import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/client';
import { useI18n } from '../i18n';

/** Home page: the way in to D&D sessions. Hidden while none can be booked. */
export function DndSection() {
  const { t, money } = useI18n();
  const [from, setFrom] = useState<number | null>(null);

  useEffect(() => {
    api
      .getCached<{ dnd?: { fromSeatCents: number } | null }>('/hosts')
      .then((r) => setFrom(r.dnd?.fromSeatCents ?? null))
      .catch(() => setFrom(null));
  }, []);

  if (from === null) return null;
  return (
    <section className="section host-section dnd-section">
      <div className="host-section-copy">
        <span className="section-kicker">{t('dnd.kicker')}</span>
        <h2>{t('dnd.title')}</h2>
        <p className="host-section-sub">{t('dnd.sub')}</p>
        <DndFacts min={3} max={6} from={money(from)} />
        <Link to="/dnd" className="cta button">
          {t('dnd.cta')} <span aria-hidden="true">→</span>
        </Link>
      </div>
      <span className="dnd-die" aria-hidden="true">
        20
      </span>
    </section>
  );
}

/** The session's rules at a glance; shared with the booking page. */
export function DndFacts({ min, max, from }: { min: number; max: number; from: string | null }) {
  const { t } = useI18n();
  return (
    <ul className="host-tokens">
      <li>
        <span aria-hidden="true">🧙</span>
        {t('dnd.players', { min, max })}
      </li>
      <li>
        <span aria-hidden="true">⏳</span>
        {t('dnd.length')}
      </li>
      <li>
        <span aria-hidden="true">📅</span>
        {t('dnd.notice')}
      </li>
      {from && (
        <li className="price">
          <span aria-hidden="true">🪙</span>
          {t('dnd.from', { amount: from })}
        </li>
      )}
    </ul>
  );
}
