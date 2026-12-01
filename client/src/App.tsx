import React, { useState, useEffect, useMemo, useRef, lazy, Suspense } from 'react';
import {
  TradingAccount,
  CanonicalPosition,
  LeaderboardEntry,
  DailyLeaderboardResult,
  Broker,
  SubscriptionStatus,
} from '../../shared/src/types.ts';
import { calculateTraderGamification } from '../../shared/src/gamification.ts';
import type { TraderProfileData } from './components/TraderProfileModal.tsx';
import { LandingPage } from './components/LandingPage.tsx';
import { BrandLogo, BrandMark } from './components/BrandLogo.tsx';
import { LiveTradeBulletin } from './components/LiveTradeBulletin.tsx';
import { LanguageSelector } from './components/LanguageSelector.tsx';
import { useTranslation } from './context/LanguageContext.tsx';
import { useAuth } from './context/AuthContext.tsx';
import { publishCanonicalStatsSnapshot } from './hooks/useTraderStats.ts';
import { UserNavMenu } from './components/UserNavMenu.tsx';
import { FeatureSymbol, FeatureSymbolType } from './components/FeatureSymbol.tsx';

// Code-split heavy Arena views and modals for faster initial landing paint
const ConnectionWizard = lazy(() => import('./components/ConnectionWizard.tsx').then(m => ({ default: m.ConnectionWizard })));
const AccountsList = lazy(() => import('./components/AccountsList.tsx').then(m => ({ default: m.AccountsList })));
const LivePositionsTicker = lazy(() => import('./components/LivePositionsTicker.tsx').then(m => ({ default: m.LivePositionsTicker })));
const LiveLeaderboard = lazy(() => import('./components/LiveLeaderboard.tsx').then(m => ({ default: m.LiveLeaderboard })));
const SecurityVaultDrawer = lazy(() => import('./components/SecurityVaultDrawer.tsx').then(m => ({ default: m.SecurityVaultDrawer })));
const DailyBestTraderCard = lazy(() => import('./components/DailyBestTraderCard.tsx').then(m => ({ default: m.DailyBestTraderCard })));
const TournamentArena = lazy(() => import('./components/TournamentArena.tsx').then(m => ({ default: m.TournamentArena })));
const RewardsBadges = lazy(() => import('./components/RewardsBadges.tsx').then(m => ({ default: m.RewardsBadges })));
const CommunityFeed = lazy(() => import('./components/CommunityFeed.tsx').then(m => ({ default: m.CommunityFeed })));
const TraderProfileModal = lazy(() => import('./components/TraderProfileModal.tsx').then(m => ({ default: m.TraderProfileModal })));
const LiveCandleChart = lazy(() => import('./components/LiveCandleChart.tsx').then(m => ({ default: m.LiveCandleChart })));
const DailyAnalysisHub = lazy(() => import('./components/DailyAnalysisHub.tsx').then(m => ({ default: m.DailyAnalysisHub })));
const AffiliateModal = lazy(() => import('./components/AffiliateModal.tsx').then(m => ({ default: m.AffiliateModal })));
const AuthModal = lazy(() => import('./components/AuthModal.tsx').then(m => ({ default: m.AuthModal })));
const ProfileEditModal = lazy(() => import('./components/ProfileEditModal.tsx').then(m => ({ default: m.ProfileEditModal })));
import {
  Plus,
  RefreshCw,
  Globe2,
  Zap,
  Cloud,
} from 'lucide-react';

interface MarketQuote {
  symbol: string;
  bid: number;
  ask: number;
  spread: number;
  source: 'LIVE_API' | 'SYNTHETIC';
  timestamp: string;
}

interface MarketStatus {
  feedStatus: 'LIVE_NETWORK' | 'FALLBACK_SYNTHETIC';
  lastSyncAt: string | null;
  successfulSyncCount: number;
  quotes: Record<string, MarketQuote>;
}

export const App: React.FC = () => {
  const { t } = useTranslation();
  const { user, isAuthenticated, openAuthModal, logout } = useAuth();
  const [currentView, setCurrentView] = useState<'landing' | 'app'>('landing');
  const [activeTab, setActiveTab] = useState<
    'overview' | 'daily-analysis' | 'charts' | 'ranking' | 'tournaments' | 'rewards' | 'community' | 'positions' | 'security'
  >('overview');
  const [isWizardOpen, setIsWizardOpen] = useState(false);
  const [isAffiliateModalOpen, setIsAffiliateModalOpen] = useState(false);
  const [pendingEnterTab, setPendingEnterTab] = useState<string | null>(null);
  const [pendingOpenWizard, setPendingOpenWizard] = useState(false);
  const prevAuthRef = useRef(isAuthenticated);

  // Auto-direct to arena page when authenticated from landing (and open Connect Wizard if requested)
  useEffect(() => {
    if (!prevAuthRef.current && isAuthenticated) {
      if (pendingEnterTab) {
        setActiveTab(pendingEnterTab as any);
        setPendingEnterTab(null);
      }
      setCurrentView('app');
      if (pendingOpenWizard) {
        setIsWizardOpen(true);
        setPendingOpenWizard(false);
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
    prevAuthRef.current = isAuthenticated;
  }, [isAuthenticated, pendingEnterTab, pendingOpenWizard]);

  // Detect referral invite code from URL (?ref=...)
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const refCode = params.get('ref');
      if (refCode) {
        localStorage.setItem('traderrank_referrer', refCode.trim());
      }
    } catch {
      // ignore
    }
  }, []);

  // Pro Subscription State (All-Access enabled; ignore any stale inactive localStorage snapshot)
  const [subscription] = useState<SubscriptionStatus>(() => ({
    isActive: true,
    tier: 'PRO_ANNUAL',
    planName: 'Pro All-Access',
    priceMonthly: 0,
    startedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 365 * 86400000).toISOString(),
    features: ['Full Leaderboard Access', 'Daily Intelligence', 'SMC Analysis', 'Tournament Eligibility'],
  }));

  const [accounts, setAccounts] = useState<TradingAccount[]>([]);
  const [positions, setPositions] = useState<CanonicalPosition[]>([]);
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [dailyResult, setDailyResult] = useState<DailyLeaderboardResult | null>(null);
  const [marketStatus, setMarketStatus] = useState<MarketStatus | null>(null);
  const [isRefreshingMarket, setIsRefreshingMarket] = useState(false);
  const [metaApiHealth, setMetaApiHealth] = useState<{ ok: boolean; latencyMs: number; hasTokenConfigured?: boolean } | null>(null);
  const [r2Status, setR2Status] = useState<{ configured: boolean; ok: boolean; storage: string } | null>(null);

  // Active modal trader profile
  const [selectedTrader, setSelectedTrader] = useState<TraderProfileData | null>(null);

  // Isolated account fetch (Privacy & Security: only load current user's accounts)
  const fetchAccounts = async (targetUser?: typeof user | null) => {
    try {
      const activeUser = targetUser !== undefined ? targetUser : user;
      if (!activeUser || !activeUser.id) {
        setAccounts([]);
        return;
      }
      const token = localStorage.getItem('traderank_auth_token_v1');
      const res = await fetch(`/api/accounts?userId=${encodeURIComponent(activeUser.id)}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (res.ok) {
        const data = await res.json();
        setAccounts(Array.isArray(data) ? data : []);
      } else if (res.status === 401 || res.status === 403) {
        // Session token expired or invalid — clear stale session & prompt sign-in instead of silently showing 0 accounts
        setAccounts([]);
        if (token) {
          logout();
          openAuthModal('signin');
        }
      } else {
        setAccounts([]);
      }
    } catch (err) {
      console.error('Failed to fetch accounts', err);
      setAccounts([]);
    }
  };

  const fetchMetaApiHealth = async () => {
    try {
      const res = await fetch('/api/brokers/metaapi/health');
      if (res.ok) {
        const data = await res.json();
        setMetaApiHealth(data);
      }
    } catch (err) {
      console.error('Failed to fetch MetaApi health', err);
    }
  };

  const fetchR2Status = async () => {
    try {
      const res = await fetch('/api/storage/r2/status');
      if (res.ok) {
        const data = await res.json();
        setR2Status(data);
      }
    } catch {
      // Ignore
    }
  };

  const fetchLeaderboard = async () => {
    try {
      const [resAll, resDaily] = await Promise.all([
        fetch('/api/leaderboard'),
        fetch('/api/leaderboard/daily'),
      ]);
      if (resAll.ok) {
        const data = await resAll.json();
        setLeaderboard(data);
      }
      if (resDaily.ok) {
        const daily = await resDaily.json();
        setDailyResult(daily);
      }
    } catch (err) {
      console.error('Failed to fetch leaderboard', err);
    }
  };

  const fetchMarketQuotes = async () => {
    try {
      const res = await fetch('/api/market/quotes');
      if (res.ok) {
        const data = await res.json();
        setMarketStatus(data);
      }
    } catch (err) {
      console.error('Failed to fetch market quotes', err);
    }
  };

  const handleRefreshMarketRates = async () => {
    setIsRefreshingMarket(true);
    try {
      const res = await fetch('/api/market/refresh', { method: 'POST' });
      if (res.ok) {
        const data = await res.json();
        setMarketStatus(data.status);
      }
    } catch (err) {
      console.error('Failed to refresh market rates', err);
    } finally {
      setIsRefreshingMarket(false);
    }
  };

  useEffect(() => {
    fetchAccounts();
    fetchLeaderboard();
    fetchMarketQuotes();
    fetchMetaApiHealth();
    fetchR2Status();

    // Setup live WebSocket stream
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsHost =
      window.location.host.includes('localhost') || window.location.host.includes('127.0.0.1')
        ? window.location.host
        : 'traderrank.onrender.com';
    const wsUrl = `${protocol}//${wsHost}/ws`;
    const socket = new WebSocket(wsUrl);

    // 1-minute (60s) reload cadence for competitive leaderboard & Top 3 rankings
    const LEADERBOARD_INTERVAL_MS = 60000;
    let lastLbUpdateTime = 0;
    let pendingLeaderboard: any = null;
    let lbThrottleTimer: any = null;

    const applyThrottledLeaderboard = (data: any) => {
      const now = Date.now();
      if (lastLbUpdateTime === 0 || now - lastLbUpdateTime >= LEADERBOARD_INTERVAL_MS) {
        lastLbUpdateTime = now;
        setLeaderboard(data);
      } else {
        pendingLeaderboard = data;
        if (!lbThrottleTimer) {
          lbThrottleTimer = setTimeout(() => {
            if (pendingLeaderboard) {
              setLeaderboard(pendingLeaderboard);
              pendingLeaderboard = null;
            }
            lastLbUpdateTime = Date.now();
            lbThrottleTimer = null;
          }, LEADERBOARD_INTERVAL_MS - (now - lastLbUpdateTime));
        }
      }
    };

    let lastDailyUpdateTime = 0;
    let pendingDaily: any = null;
    let dailyThrottleTimer: any = null;

    const applyThrottledDaily = (data: any) => {
      const now = Date.now();
      if (lastDailyUpdateTime === 0 || now - lastDailyUpdateTime >= LEADERBOARD_INTERVAL_MS) {
        lastDailyUpdateTime = now;
        setDailyResult(data);
      } else {
        pendingDaily = data;
        if (!dailyThrottleTimer) {
          dailyThrottleTimer = setTimeout(() => {
            if (pendingDaily) {
              setDailyResult(pendingDaily);
              pendingDaily = null;
            }
            lastDailyUpdateTime = Date.now();
            dailyThrottleTimer = null;
          }, LEADERBOARD_INTERVAL_MS - (now - lastDailyUpdateTime));
        }
      }
    };

    socket.onmessage = event => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'LEADERBOARD_UPDATE') {
          applyThrottledLeaderboard(msg.data);
        } else if (msg.type === 'CANONICAL_STATS_UPDATE' && msg.data) {
          publishCanonicalStatsSnapshot(msg.data);
        } else if (msg.type === 'DAILY_LEADERBOARD_UPDATE') {
          applyThrottledDaily(msg.data);
        } else if (msg.type === 'MARKET_QUOTES') {
          setMarketStatus(msg.data);
        } else if (msg.type === 'POSITIONS_UPDATE') {
          setPositions(prev => {
            const others = prev.filter(p => p.accountId !== msg.accountId);
            return [...others, ...msg.positions];
          });
        }
      } catch (e) {
        console.error('Error parsing WS message', e);
      }
    };

    const leaderboardTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      fetchLeaderboard();
    }, LEADERBOARD_INTERVAL_MS);

    const marketTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      fetchMarketQuotes();
    }, 10000);

    return () => {
      socket.close();
      clearInterval(leaderboardTimer);
      clearInterval(marketTimer);
      if (lbThrottleTimer) clearTimeout(lbThrottleTimer);
      if (dailyThrottleTimer) clearTimeout(dailyThrottleTimer);
    };
  }, []);

  // Multi-tenant isolated accounts sync on user profile change
  useEffect(() => {
    fetchAccounts(user);
  }, [user?.id]);

  // User isolated live open positions: strictly isolated to the authenticated user's own connected accounts
  const userPositions = useMemo(() => {
    if (!user) return [];
    const uid = (user.id || '').toLowerCase();
    const uName = (user.username || '').toLowerCase();
    const uAcc = String(user.accountNumber || '').trim();
    const userAccIds = new Set(
      accounts
        .filter(acc => {
          const accUid = (acc.userId || '').toLowerCase();
          const accProfile = (acc.profileUsername || '').toLowerCase();
          const aAcc = String(acc.accountNumber || '').trim();
          return (
            accUid === uid ||
            accUid === `u_${uid.replace(/^u_/, '')}` ||
            (uAcc && aAcc && uAcc === aAcc) ||
            (accProfile && uName && accProfile === uName)
          );
        })
        .map(a => a.id)
    );
    return positions.filter(p => userAccIds.has(p.accountId));
  }, [accounts, positions, user]);

  const handleDisconnect = async (accountId: string) => {
    const acc = accounts.find(a => a.id === accountId);
    const targetLabel = acc ? `${acc.broker} (${acc.accountNumber})` : 'this account';
    if (!window.confirm(`Are you sure you want to disconnect ${targetLabel} from TraderRank?`)) {
      return;
    }
    try {
      const token = localStorage.getItem('traderank_auth_token_v1');
      const uidQuery = user?.id ? `?userId=${encodeURIComponent(user.id)}` : '';
      const res = await fetch(`/api/accounts/${accountId}${uidQuery}`, {
        method: 'DELETE',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (res.ok) {
        setAccounts(prev => prev.filter(a => a.id !== accountId));
        setPositions(prev => prev.filter(p => p.accountId !== accountId));
      }
    } catch (err) {
      console.error('Failed to disconnect account', err);
    }
  };

  const handleAccountConnected = (newAcc: TradingAccount) => {
    setAccounts(prev => [newAcc, ...prev.filter(a => a.id !== newAcc.id)]);
    fetchAccounts();
    fetchLeaderboard();
    fetchMetaApiHealth();
  };

  const handleSyncAccount = async (accountId: string) => {
    try {
      const token = localStorage.getItem('traderank_auth_token_v1');
      const res = await fetch(`/api/brokers/metaapi/sync/${accountId}`, {
        method: 'POST',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (res.ok) {
        await fetchAccounts();
        await fetchLeaderboard();
      }
    } catch (err) {
      console.error('Failed to sync account with MetaApi', err);
    }
  };

  const handleSelectTrader = (t: { userId?: string; username: string; broker?: Broker; rank?: number; score?: number; winRate?: number; tradesCount?: number; avatarUrl?: string }) => {
    const cleanUsername = user && user.username.toLowerCase() === t.username.toLowerCase()
      ? user.username
      : t.username;
    const safeBroker: Broker = t.broker || 'Exness';

    const matchedLb = leaderboard.find(
      e => (t.userId && e.userId === t.userId) || e.username.toLowerCase() === cleanUsername.toLowerCase()
    );
    const matchedAcc = accounts.find(
      a =>
        (t.userId && (a.id === t.userId || a.userId === t.userId)) ||
        (a.accountNumber && cleanUsername.includes(a.accountNumber))
    );
    const resolvedId = t.userId || matchedAcc?.id || matchedLb?.userId || `u_${cleanUsername.toLowerCase()}`;

    const avatarUrl = t.avatarUrl || matchedLb?.avatarUrl;
    const avatarSymbol = matchedLb?.avatarSymbol || 'zap';

    const tradesCount = t.tradesCount ?? matchedLb?.tradesCount ?? 0;
    const netPips = t.score ?? matchedLb?.totalPips ?? 0;
    const winRate = t.winRate ?? matchedLb?.winRate ?? 0;
    const xp = matchedLb?.xp ?? 0;
    const gamif = calculateTraderGamification(xp);

    setSelectedTrader({
      userId: resolvedId,
      username: cleanUsername,
      broker: safeBroker,
      avatarSymbol,
      avatarUrl,
      tier: gamif.tierName,
      level: gamif.level,
      xp: gamif.currentXp,
      rank: t.rank || matchedLb?.rank || 1,
      netPips,
      winRate,
      // Neutral until real trades load: TraderProfileModal computes these from broker trades.
      // Never show invented figures (see CLAUDE.md data integrity).
      profitFactor: 0,
      maxDrawdown: 0,
      totalTrades: tradesCount,
      bestTradePips: 0,
      avgHoldingTime: 'N/A',
      verifiedSince: matchedAcc?.createdAt
        ? new Date(matchedAcc.createdAt).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
        : 'N/A',
      isFollowing: false,
      currency: matchedLb?.currency || matchedAcc?.currency || (safeBroker === 'XMTrading' ? 'JPY' : 'USD'),
      accountNumber: matchedLb?.accountNumber || matchedAcc?.accountNumber,
    } as any);
  };

  const handleOpenMyDashboard = () => {
    if (user) {
      const primaryAcc =
        accounts.find(a => user.accountNumber && a.accountNumber === user.accountNumber) ||
        accounts.find(a => a.userId === user.id);

      if (primaryAcc) {
        handleSelectTrader({
          userId: primaryAcc.userId || primaryAcc.id,
          username: user.username,
          broker: primaryAcc.broker || user.primaryBroker || 'XM',
          rank: user.rank || 1,
        });
      } else {
        // User has no connected broker accounts yet — open their own profile without leaking foreign accounts
        setSelectedTrader({
          userId: user.id,
          username: user.username,
          broker: user.primaryBroker || 'XM',
          avatarSymbol: user.avatarSymbol || 'zap',
          avatarUrl: user.avatarUrl,
          tier: 'Novice Trader',
          level: user.level || 1,
          xp: user.xp || 0,
          rank: user.rank || 99,
          netPips: 0,
          winRate: 0,
          profitFactor: 0,
          maxDrawdown: 0,
          totalTrades: 0,
          bestTradePips: 0,
          avgHoldingTime: 'N/A',
          verifiedSince: user.joinedAt || 'Today',
          isFollowing: false,
        });
      }
    } else {
      openAuthModal('signin');
    }
  };

  // URL Deep-Linking: Synchronize ?trader= parameter with selected trader modal
  useEffect(() => {
    if (selectedTrader) {
      const targetQuery = `?trader=${encodeURIComponent(selectedTrader.username)}`;
      if (window.location.search !== targetQuery) {
        window.history.replaceState({}, '', `${window.location.pathname}${targetQuery}`);
      }
    } else {
      const urlParams = new URLSearchParams(window.location.search);
      if (urlParams.has('trader')) {
        urlParams.delete('trader');
        const remaining = urlParams.toString();
        window.history.replaceState({}, '', remaining ? `${window.location.pathname}?${remaining}` : window.location.pathname);
      }
    }
  }, [selectedTrader]);

  // URL Deep-Linking: Check on mount and when leaderboard changes
  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    const traderQuery = urlParams.get('trader');
    if (traderQuery && !selectedTrader && leaderboard.length > 0) {
      const match = leaderboard.find(
        entry =>
          entry.username.toLowerCase() === traderQuery.toLowerCase() ||
          entry.userId.toLowerCase() === traderQuery.toLowerCase()
      );
      if (match) {
        handleSelectTrader(match);
      }
    }
  }, [leaderboard]);

  if (currentView === 'landing') {
    return (
      <>
        <LandingPage
          leaderboard={leaderboard}
          onSelectTrader={handleSelectTrader}
          onOpenMyDashboard={handleOpenMyDashboard}
          onEnterApp={(tab?: string) => {
            const targetTab = tab === 'leaderboard' ? 'ranking' : tab;
            if (targetTab) {
              setActiveTab(targetTab as any);
            }
            setCurrentView('app');
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
          onOpenConnectWizard={() => {
            if (!isAuthenticated) {
              setPendingOpenWizard(true);
              openAuthModal('register');
              return;
            }
            setCurrentView('app');
            setIsWizardOpen(true);
          }}
        />
        <Suspense fallback={null}>
          {/* Connection Wizard Modal if triggered from landing page */}
          {isWizardOpen && (
            <ConnectionWizard
              onClose={() => setIsWizardOpen(false)}
              onSuccess={handleAccountConnected}
            />
          )}
          {/* Trader Profile Modal if triggered from landing page */}
          {selectedTrader && (
            <TraderProfileModal
              trader={selectedTrader}
              onClose={() => setSelectedTrader(null)}
            />
          )}
          <AuthModal />
          <ProfileEditModal />
        </Suspense>
      </>
    );
  }

  return (
    <div className="app-container">
      {/* Top Header Banner */}
      <header className="header-banner">
        <div
          className="brand-wrapper"
          onClick={() => {
            setCurrentView('landing');
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
          style={{ cursor: 'pointer' }}
          title="Return to Home"
        >
          <BrandLogo
            size={38}
            showWordmark={false}
            onClick={() => {
              setCurrentView('landing');
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
          />
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <h1 className="brand-wordmark" style={{ fontSize: '20px', cursor: 'pointer', letterSpacing: '-0.3px' }}>
                Trade<span className="brand-wordmark-accent">Rank</span>
                <span className="brand-live-domain">.live</span>
              </h1>
              <span className="brand-badge" style={{ fontSize: '10px', padding: '2px 7px' }}>
                {t.landing.badge}
              </span>
              {metaApiHealth && (
                <span
                  className="status-pill hide-on-mobile"
                  style={{
                    background: metaApiHealth.ok ? 'rgba(10, 186, 181, 0.15)' : 'rgba(246, 70, 93, 0.15)',
                    color: metaApiHealth.ok ? '#0abab5' : 'var(--accent-red)',
                    border: `1px solid ${metaApiHealth.ok ? 'rgba(10, 186, 181, 0.35)' : 'rgba(246, 70, 93, 0.35)'}`,
                    fontSize: '10px',
                    padding: '2px 7px',
                    borderRadius: '6px',
                    cursor: 'default',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    fontWeight: 700,
                  }}
                  title={metaApiHealth.hasTokenConfigured ? 'MetaApi Enterprise Cloud Token Active' : 'MetaApi Sandbox Mode'}
                >
                  <Zap size={11} color="#0abab5" />
                  {metaApiHealth.ok ? `${metaApiHealth.latencyMs}ms` : 'Offline'}
                </span>
              )}
              {r2Status && (
                <span
                  className="status-pill hide-on-tablet"
                  style={{
                    background: 'rgba(244, 129, 32, 0.15)',
                    color: '#f48120',
                    border: '1px solid rgba(244, 129, 32, 0.35)',
                    fontSize: '10px',
                    padding: '2px 7px',
                    borderRadius: '6px',
                    cursor: 'default',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    fontWeight: 700,
                  }}
                  title={`Cloudflare R2 Storage (${r2Status.storage})`}
                >
                  <Cloud size={11} color="#f48120" />
                  R2 Cloud
                </span>
              )}
            </div>
            <p className="hide-on-tablet" style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '2px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '380px' }}>
              {t.app.heroSubheading}
            </p>
          </div>
        </div>

        <div className="header-actions">
          {/* Language Selector Dropdown */}
          <LanguageSelector />

          {/* User Profile & Navigation Menu */}
          <UserNavMenu
            onOpenConnectWizard={() => {
              if (!isAuthenticated) {
                openAuthModal('signin');
                return;
              }
              setIsWizardOpen(true);
            }}
            onOpenAffiliateModal={() => setIsAffiliateModalOpen(true)}
            onOpenMyDashboard={handleOpenMyDashboard}
          />

          {/* Return to Home Landing */}
          <button
            className="btn-secondary"
            onClick={() => {
              setCurrentView('landing');
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
            title="Return to Home Landing"
            style={{
              border: '1px solid rgba(255, 255, 255, 0.15)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
              padding: '6px 10px',
              fontSize: '12px',
              whiteSpace: 'nowrap',
            }}
          >
            <Globe2 size={13} />
            <span>Home</span>
          </button>

          {/* Primary CTA: Connect Broker Account */}
          <button
            className="btn-primary"
            onClick={() => {
              if (!isAuthenticated) {
                setPendingOpenWizard(true);
                openAuthModal('register');
                return;
              }
              setIsWizardOpen(true);
            }}
            title={t.nav.connectAccount}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
              padding: '6px 12px',
              fontSize: '12px',
              fontWeight: 700,
              whiteSpace: 'nowrap',
            }}
          >
            <Plus size={13} />
            <span>{t.nav.connectAccount}</span>
          </button>
        </div>
      </header>

      {/* Live Moving Trade Bulletin (Motion Graphic Spot Ticker) */}
      <LiveTradeBulletin onSelectTrader={handleSelectTrader} />

      {/* Live Market API Ticker Strip (Smooth Slow Leftward Moving Tape) */}
      <div className="market-strip">
        <div className="market-strip-pinned-left">
          <Globe2 size={15} color="var(--accent-cyan)" />
          <span
            className="status-pill"
            style={{
              background: marketStatus?.feedStatus === 'LIVE_NETWORK' ? 'rgba(10, 186, 181, 0.15)' : 'rgba(255, 255, 255, 0.05)',
              color: marketStatus?.feedStatus === 'LIVE_NETWORK' ? 'var(--accent-green)' : 'var(--text-muted)',
              border: `1px solid ${marketStatus?.feedStatus === 'LIVE_NETWORK' ? 'rgba(10, 186, 181, 0.3)' : 'rgba(255, 255, 255, 0.1)'}`,
              fontSize: '11px',
              padding: '3px 8px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
            }}
          >
            <span style={{ width: 6, height: 6, borderRadius: '50%', background: marketStatus?.feedStatus === 'LIVE_NETWORK' ? '#10b981' : '#0abab5', display: 'inline-block' }} />
            {marketStatus?.feedStatus === 'LIVE_NETWORK' ? t.marketTicker.realApiLive : t.marketTicker.liveEngine}
          </span>
        </div>

        <div className="market-strip-track-window">
          <div className="market-strip-marquee">
            {marketStatus?.quotes &&
              [...Object.entries(marketStatus.quotes), ...Object.entries(marketStatus.quotes)].map(([sym, q], idx) => (
                <div key={`${sym}-${idx}`} className="market-pill">
                  <strong>{sym}</strong>
                  <span className="bid-ask tabular">
                    {q.bid.toLocaleString(undefined, { minimumFractionDigits: sym === 'USDJPY' ? 3 : sym === 'BTCUSD' ? 2 : 5 })} / {q.ask.toLocaleString(undefined, { minimumFractionDigits: sym === 'USDJPY' ? 3 : sym === 'BTCUSD' ? 2 : 5 })}
                  </span>
                  <span style={{ fontSize: '10px', color: 'var(--text-faint)', letterSpacing: '0.5px', fontWeight: 700 }}>
                    {q.source === 'LIVE_API' ? 'LIVE' : 'SIM'}
                  </span>
                </div>
              ))}
          </div>
        </div>

        <div className="market-strip-pinned-right">
          <button
            className="market-refresh-btn"
            onClick={handleRefreshMarketRates}
            disabled={isRefreshingMarket}
            title={t.nav.refreshRates}
            style={{ minWidth: '142px', justifyContent: 'center' }}
          >
            <RefreshCw size={13} className={isRefreshingMarket ? 'animate-spin' : ''} style={{ animation: isRefreshingMarket ? 'spin 1s linear infinite' : 'none' }} />
            {isRefreshingMarket ? t.app.syncing : t.nav.refreshRates}
          </button>
        </div>
      </div>

      {/* Streamlined Feature Menu Links with Custom Emblems */}
      <nav
        aria-label="Arena Features Menu"
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))',
          gap: '10px',
          marginBottom: '24px',
        }}
      >
        {(
          [
            {
              id: 'overview',
              symbol: 'overview' as FeatureSymbolType,
              label: t.nav.overview,
              sub: 'Live Hub & Feed',
              accent: '#00F0FF',
              onClick: () => setActiveTab('overview'),
              isActive: activeTab === 'overview',
            },
            {
              id: 'ranking',
              symbol: 'ranking' as FeatureSymbolType,
              label: t.nav.rankings,
              sub: 'Verified Rankings',
              accent: '#F0B90B',
              onClick: () => setActiveTab('ranking'),
              isActive: activeTab === 'ranking',
            },
            {
              id: 'tournaments',
              symbol: 'tournaments' as FeatureSymbolType,
              label: t.nav.tournaments,
              sub: 'Prize Battles',
              accent: '#00DAC6',
              onClick: () => setActiveTab('tournaments'),
              isActive: activeTab === 'tournaments',
            },
            {
              id: 'daily-analysis',
              symbol: 'daily-analysis' as FeatureSymbolType,
              label: t.nav.dailyIntel,
              sub: subscription.isActive ? 'VIP PRO Active' : 'SMC & Signals',
              accent: '#A78BFA',
              onClick: () => setActiveTab('daily-analysis'),
              isActive: activeTab === 'daily-analysis',
            },
            {
              id: 'rewards',
              symbol: 'rewards' as FeatureSymbolType,
              label: t.nav.rewards,
              sub: 'XP & Badges',
              accent: '#F6465D',
              onClick: () => setActiveTab('rewards'),
              isActive: activeTab === 'rewards',
            },
            {
              id: 'dashboard',
              symbol: 'dashboard' as FeatureSymbolType,
              label: t.nav.myDashboard,
              sub: 'My Live Orders',
              accent: '#00F0FF',
              onClick: handleOpenMyDashboard,
              isActive: false,
            },
          ] as const
        ).map(item => (
          <button
            key={item.id}
            onClick={item.onClick}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '12px',
              padding: '12px 14px',
              borderRadius: '14px',
              background: item.isActive
                ? 'linear-gradient(135deg, rgba(0, 240, 255, 0.14) 0%, rgba(14, 20, 31, 0.95) 100%)'
                : 'rgba(14, 20, 31, 0.78)',
              border: item.isActive
                ? `1px solid ${item.accent}`
                : '1px solid rgba(255, 255, 255, 0.08)',
              boxShadow: item.isActive
                ? `0 8px 24px -6px ${item.accent}40`
                : '0 4px 14px rgba(0, 0, 0, 0.2)',
              cursor: 'pointer',
              textAlign: 'left',
              transition: 'all 0.2s ease',
              position: 'relative',
              overflow: 'hidden',
            }}
            onMouseEnter={e => {
              e.currentTarget.style.transform = 'translateY(-2px)';
              if (!item.isActive) {
                e.currentTarget.style.borderColor = 'rgba(0, 240, 255, 0.35)';
              }
            }}
            onMouseLeave={e => {
              e.currentTarget.style.transform = 'translateY(0)';
              if (!item.isActive) {
                e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.08)';
              }
            }}
          >
            <FeatureSymbol type={item.symbol} active={item.isActive} size={38} />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div
                style={{
                  fontSize: '13.5px',
                  fontWeight: 800,
                  color: item.isActive ? '#FFFFFF' : '#F1F5F9',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  lineHeight: 1.2,
                }}
              >
                {item.label}
              </div>
              <div
                style={{
                  fontSize: '10.5px',
                  fontWeight: 600,
                  color: item.isActive ? item.accent : 'var(--text-muted)',
                  marginTop: '3px',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {item.sub}
              </div>
            </div>
            {item.isActive && (
              <div
                style={{
                  position: 'absolute',
                  bottom: 0,
                  left: '14px',
                  right: '14px',
                  height: '2px',
                  borderRadius: '2px',
                  background: item.accent,
                  boxShadow: `0 0 8px ${item.accent}`,
                }}
              />
            )}
          </button>
        ))}
      </nav>

      {/* Public Read-Only Arena Preview Banner for Visitors */}
      {!isAuthenticated && (
        <div
          style={{
            marginBottom: '18px',
            padding: '12px 16px',
            borderRadius: '12px',
            background: 'linear-gradient(90deg, rgba(0, 240, 255, 0.1) 0%, rgba(10, 186, 181, 0.06) 100%)',
            border: '1px solid rgba(0, 240, 255, 0.28)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '12px',
          }}
        >
          <div style={{ fontSize: '13px', color: '#e2e8f0', lineHeight: 1.4 }}>
            <strong style={{ color: '#00F0FF' }}>Public Arena Preview</strong> — Browse live verified rankings, charts, and tournaments freely. Sign in to connect your read-only broker account and compete.
          </div>
          <div style={{ display: 'flex', gap: '8px', flexShrink: 0 }}>
            <button
              type="button"
              onClick={() => openAuthModal('signin')}
              style={{
                padding: '7px 14px',
                borderRadius: '8px',
                background: 'rgba(255, 255, 255, 0.06)',
                border: '1px solid rgba(255, 255, 255, 0.16)',
                color: '#f8fafc',
                fontSize: '12px',
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => openAuthModal('register')}
              style={{
                padding: '7px 14px',
                borderRadius: '8px',
                background: 'linear-gradient(135deg, #00F0FF 0%, #00DAC6 100%)',
                border: 'none',
                color: '#080b11',
                fontSize: '12px',
                fontWeight: 900,
                cursor: 'pointer',
              }}
            >
              Create Account & Compete
            </button>
          </div>
        </div>
      )}

      <main>
      <Suspense
        fallback={
          <div style={{ padding: '48px 0', textAlign: 'center', color: '#94a3b8', fontSize: '13px' }}>
            Loading Arena module...
          </div>
        }
      >
      {/* Tab 1: Overview */}
      {activeTab === 'overview' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          <DailyBestTraderCard
            champion={dailyResult?.dailyBestTrader || null}
            totalDailyPips={dailyResult?.totalDailyPips || 0}
            activeTradersToday={dailyResult?.activeTradersToday || 0}
          />
          <LiveCandleChart initialSymbol="USDJPY" initialTimeframe="1m" height={320} />
          <div className="grid-main">
            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <AccountsList
                accounts={accounts}
                onDisconnect={handleDisconnect}
                onOpenWizard={() => {
                  if (!isAuthenticated) {
                    openAuthModal('signin');
                    return;
                  }
                  setIsWizardOpen(true);
                }}
                onSyncAccount={handleSyncAccount}
                onOpenSecurityVault={() => setActiveTab('security')}
              />
              <LivePositionsTicker positions={userPositions} />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <LiveLeaderboard
                entries={leaderboard}
                dailyResult={dailyResult}
                onSelectTrader={handleSelectTrader}
              />
            </div>
          </div>
        </div>
      )}

      {/* Tab 1a: Dedicated Daily Trading Intelligence & Custom Strategic Hub */}
      {activeTab === 'daily-analysis' && (
        <DailyAnalysisHub
          subscription={subscription}
          onOpenAffiliateModal={() => setIsAffiliateModalOpen(true)}
        />
      )}

      {/* Tab 1b: Live Candlestick Charts & AllTick Market Feed */}
      {activeTab === 'charts' && (
        <div style={{ maxWidth: '1080px', margin: '0 auto', width: '100%', display: 'flex', flexDirection: 'column', gap: '20px' }}>
          <LiveCandleChart initialSymbol="USDJPY" initialTimeframe="1m" height={440} />
          <LivePositionsTicker positions={userPositions} />
        </div>
      )}

      {/* Tab 2: Global Verified Ranking */}
      {activeTab === 'ranking' && (
        <div style={{ maxWidth: '1080px', margin: '0 auto', width: '100%' }}>
          <DailyBestTraderCard
            champion={dailyResult?.dailyBestTrader || null}
            totalDailyPips={dailyResult?.totalDailyPips || 0}
            activeTradersToday={dailyResult?.activeTradersToday || 0}
          />
          <LiveLeaderboard
            entries={leaderboard}
            dailyResult={dailyResult}
            onSelectTrader={handleSelectTrader}
          />
        </div>
      )}

      {/* Tab 3: Tournament Battle Arena */}
      {activeTab === 'tournaments' && (
        <div style={{ maxWidth: '1080px', margin: '0 auto', width: '100%' }}>
          <TournamentArena
            onOpenConnectWizard={() => {
              if (!isAuthenticated) {
                openAuthModal('signin');
                return;
              }
              setIsWizardOpen(true);
            }}
          />
        </div>
      )}

      {/* Tab 4: Rewards & XP Progression */}
      {activeTab === 'rewards' && (
        <div style={{ maxWidth: '980px', margin: '0 auto', width: '100%' }}>
          <RewardsBadges onOpenAffiliateModal={() => setIsAffiliateModalOpen(true)} />
        </div>
      )}

      {/* Tab 5: Community Live Feed & Cheers */}
      {activeTab === 'community' && (
        <div style={{ maxWidth: '980px', margin: '0 auto', width: '100%' }}>
          <CommunityFeed
            onOpenConnectWizard={() => {
              if (!isAuthenticated) {
                openAuthModal('signin');
                return;
              }
              setIsWizardOpen(true);
            }}
            onSelectTrader={handleSelectTrader}
          />
        </div>
      )}

      {/* Tab 6: Streaming Positions */}
      {activeTab === 'positions' && (
        <div>
          <LivePositionsTicker positions={userPositions} />
        </div>
      )}

      {/* Tab 7: Security Vault Audit */}
      {activeTab === 'security' && (
        <div>
          <SecurityVaultDrawer />
        </div>
      )}

      {/* Connection Wizard Modal */}
      {isWizardOpen && (
        <ConnectionWizard
          onClose={() => setIsWizardOpen(false)}
          onSuccess={handleAccountConnected}
        />
      )}

      {/* Trader Profile Modal */}
      {selectedTrader && (
        <TraderProfileModal
          trader={selectedTrader}
          onClose={() => setSelectedTrader(null)}
        />
      )}

      {/* Community Gamification Affiliate Program Modal */}
      <AffiliateModal
        isOpen={isAffiliateModalOpen}
        onClose={() => setIsAffiliateModalOpen(false)}
      />

      {/* User Authentication & Profile Edit Modals */}
      <AuthModal />
      <ProfileEditModal />
      </Suspense>
      </main>

      {/* Global Application Footer */}
      <footer
        style={{
          marginTop: '60px',
          padding: '24px 20px',
          borderTop: '1px solid rgba(0, 240, 255, 0.12)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '16px',
          fontSize: '13px',
          color: 'var(--text-muted)',
        }}
      >
        <div
          style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer' }}
          onClick={() => {
            setCurrentView('landing');
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
          title="Return to Home"
        >
          <BrandMark size={20} variant="glyph" />
          <span>
            <strong style={{ color: '#fff' }}>TradeRank.live</strong> • {t.landing.badge}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span>{t.footer.poweredBy}</span>
            <span
              style={{
                color: 'var(--accent-cyan)',
                fontWeight: 800,
                letterSpacing: '0.3px',
                padding: '4px 12px',
                borderRadius: '6px',
                background: 'rgba(0, 218, 198, 0.12)',
                border: '1px solid rgba(0, 240, 255, 0.25)',
              }}
            >
              {t.footer.companyName}
            </span>
          </div>

          <LanguageSelector />
        </div>

        <div style={{ display: 'flex', gap: '16px', fontSize: '12px' }}>
          <span>© {new Date().getFullYear()} {t.footer.allRightsReserved}</span>
          <span>•</span>
          <span>{t.app.sslVault}</span>
        </div>
      </footer>
    </div>
  );
};

export default App;
