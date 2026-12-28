/**
 * TraderRank Server Canonical Currency Flow Utility
 * Strictly enforces:
 * - XMTrading / Japan servers -> JPY (¥)
 * - XMGlobal / XM -> USD ($)
 */

export type SupportedCurrency = 'JPY' | 'USD' | 'EUR' | 'GBP';

const CENT_CURRENCY_CODES = new Set([
  'USC',
  'USDC',
  'USX',
  'USCENTS',
  'CENT',
  'CENTS',
  'EUC',
  'EURC',
  'EURCENTS',
  'GBC',
  'GBPC',
  'GBPCENTS',
]);

/**
 * Detects whether a broker account uses a Cent-denominated currency (100 units = 1 base unit).
 * Uses MetaApi's explicit currency code (USC, USDC, EURC, GBPC, etc.) and/or
 * accountCurrencyExchangeRate === 0.01 (MetaApi's exact USD conversion rate for USC accounts).
 */
export const isCentCurrency = (
  currency?: string | null,
  accountCurrencyExchangeRate?: number | null
): boolean => {
  const c = (currency || '').trim().toUpperCase();
  if (CENT_CURRENCY_CODES.has(c)) return true;
  if (
    typeof accountCurrencyExchangeRate === 'number' &&
    Number.isFinite(accountCurrencyExchangeRate) &&
    Math.abs(accountCurrencyExchangeRate - 0.01) < 1e-6 &&
    c !== 'JPY'
  ) {
    return true;
  }
  return false;
};

/**
 * Normalizes a Cent currency code to its base fiat currency (USC -> USD, EURC -> EUR, GBPC -> GBP).
 */
export const normalizeCentBaseCurrency = (currency?: string | null): string => {
  const c = (currency || '').trim().toUpperCase();
  if (c === 'EUC' || c === 'EURC' || c === 'EURCENTS') return 'EUR';
  if (c === 'GBC' || c === 'GBPC' || c === 'GBPCENTS') return 'GBP';
  if (CENT_CURRENCY_CODES.has(c)) return 'USD';
  return c || 'USD';
};

export const resolveBrokerCurrency = (
  broker?: string | null,
  serverName?: string | null,
  explicitCurrency?: string | null
): string => {
  const b = (broker || '').toUpperCase();
  const s = (serverName || '').toUpperCase();
  const c = (explicitCurrency || '').trim().toUpperCase();

  // 1. Explicit real currency from broker / MetaApi always takes priority
  if (CENT_CURRENCY_CODES.has(c)) {
    return normalizeCentBaseCurrency(c);
  }
  if (c === 'JPY' || c === '¥') {
    return 'JPY';
  }
  if (c === 'USD' || c === 'EUR' || c === 'GBP') {
    return c;
  }

  // 2. Fallback to broker/server convention when explicit currency is unavailable
  if (
    b === 'XMTRADING' ||
    s.includes('XMTRADING') ||
    s.includes('JAPAN') ||
    s.includes('JPY')
  ) {
    return 'JPY';
  }

  if (b === 'XM' || b.includes('XMGLOBAL') || s.includes('XMGLOBAL')) {
    return 'USD';
  }

  return 'USD';
};

export const resolveCurrency = (
  currency?: string | null,
  fallback: SupportedCurrency = 'USD'
): string => {
  if (!currency || typeof currency !== 'string') return fallback;
  const clean = currency.trim().toUpperCase();
  if (clean === 'JPY' || clean === 'USD' || clean === 'EUR' || clean === 'GBP') {
    return clean;
  }
  return clean || fallback;
};

export const isJpyCurrency = (currency?: string | null): boolean => {
  if (!currency) return false;
  const clean = currency.trim().toUpperCase();
  return clean === 'JPY' || clean === '¥';
};

export const getCurrencySymbol = (currency?: string | null): string => {
  const code = (currency || '').trim().toUpperCase();
  switch (code) {
    case 'JPY':
      return '¥';
    case 'EUR':
      return '€';
    case 'GBP':
      return '£';
    case 'USD':
    default:
      return code === 'JPY' ? '¥' : '$';
  }
};
