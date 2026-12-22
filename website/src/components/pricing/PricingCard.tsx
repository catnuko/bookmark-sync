'use client';

import { useState } from 'react';
import { useLocale } from '@/i18n/LocaleProvider';
import { account, startCheckout, openPortal, hasActiveSubscription } from '@/lib/account.js';
import { useAccount } from '@/lib/useAccount';
import AccountDialog from '@/components/layout/AccountDialog';
import LocalizedLink from '@/components/layout/LocalizedLink';
import styles from './PricingCard.module.css';

export type PlanKey = 'free' | 'plus' | 'pro';

export default function PricingCard({
  plan,
  highlighted = false,
}: {
  plan: PlanKey;
  highlighted?: boolean;
}) {
  const { t, tm } = useLocale();
  useAccount();

  // 动态取该档位的特性列表，全部渲染（不再截断）
  const raw = tm(`pricing.plans.${plan}.features`);
  const features: string[] = Array.isArray(raw) ? (raw as string[]) : [];

  const [busy, setBusy] = useState(false);
  const [showLogin, setShowLogin] = useState(false);
  const [error, setError] = useState('');

  const isPaid = plan !== 'free';
  const isCurrentPlan = hasActiveSubscription() && account.subscription?.plan === plan;
  const statusUnknown = !!account.user && !!account.error;
  // 手工开通（微信转账等无 Creem 订阅行）或终身档（lifetime）：禁用重复购买并显示「当前已开通」
  const isManualIncluded =
    !isCurrentPlan &&
    !!account.user &&
    !statusUnknown &&
    (account.plan === 'lifetime' ||
      account.plan === plan ||
      (plan === 'plus' && account.plan === 'pro' && !hasActiveSubscription()));

  async function onPaidCta() {
    if (busy || statusUnknown || isManualIncluded) return;
    setError('');
    if (!account.user) {
      setShowLogin(true);
      return;
    }
    if (isCurrentPlan) {
      setBusy(true);
      try {
        const url = await openPortal();
        window.open(url, '_blank', 'noopener');
      } catch (e) {
        setError((e as Error)?.message || t('account.portalFailed'));
      } finally {
        setBusy(false);
      }
      return;
    }
    setBusy(true);
    try {
      const url = await startCheckout(plan);
      window.open(url, '_blank', 'noopener');
    } catch (e) {
      setError((e as Error)?.message || t('account.checkoutFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`${styles.planCard} ${highlighted ? styles.planHighlight : ''}`}>
      {highlighted ? <div className={styles.planBadge}>{t('pricing.popular')}</div> : null}

      <div className={styles.planHead}>
        <h3 className={styles.planName}>{t(`pricing.plans.${plan}.name`)}</h3>
        <p className={styles.planDesc}>{t(`pricing.plans.${plan}.desc`)}</p>
      </div>

      <div className={styles.planPriceRow}>
        <span className={styles.planPrice}>{t(`pricing.plans.${plan}.price`)}</span>
        <span className={styles.planUnit}>{t(`pricing.plans.${plan}.unit`)}</span>
      </div>

      {/* 免费档：引导装扩展；付费档：登录后直接在官网订阅 / 管理订阅 */}
      {!isPaid ? (
        <LocalizedLink to="/download" className={`btn ${styles.planCta} btn-outline`}>
          {t(`pricing.plans.${plan}.cta`)}
        </LocalizedLink>
      ) : (
        <>
          <button
            className={`btn ${styles.planCta} ${highlighted ? 'btn-primary' : 'btn-outline'}`}
            disabled={busy || statusUnknown || isManualIncluded}
            onClick={onPaidCta}
          >
            {busy
              ? t('account.processing')
              : statusUnknown
                ? t('account.statusUnknownShort')
                : isCurrentPlan
                  ? t('account.manageSub')
                  : isManualIncluded
                    ? t('account.currentPlanActive')
                    : t(`pricing.plans.${plan}.cta`)}
          </button>
          {statusUnknown ? (
            <p className={styles.planCtaError}>{t('account.statusFailed')}</p>
          ) : null}
          {isCurrentPlan && account.subscription?.current_period_end ? (
            <p className={styles.planSubStatus}>
              {t('account.renewsOn', {
                date: new Date(account.subscription.current_period_end).toLocaleDateString(),
              })}
            </p>
          ) : null}
          {error ? <p className={styles.planCtaError}>{error}</p> : null}
        </>
      )}

      {showLogin ? <AccountDialog onClose={() => setShowLogin(false)} /> : null}

      <ul className={styles.planFeatures}>
        {features.map((feature, i) => (
          <li key={i} className={styles.planFeature}>
            <svg className={styles.check} width="16" height="16" viewBox="0 0 24 24" fill="none">
              <path
                d="M5 13l4 4L19 7"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span>{feature}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
