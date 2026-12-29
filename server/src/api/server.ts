/**
 * TraderRank API Gateway & WebSocket Server
 * Compliant with PRD v1 and Infrastructure Design §2, §3.1, §3.5.
 */

import express, { Request, Response } from 'express';
import cors from 'cors';
import { WebSocketServer, WebSocket } from 'ws';
import http from 'http';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import { AccountConnectorService } from '../connector/accountConnector.js';
import { LeaderboardService } from '../services/leaderboardService.js';
import { SecretsVault } from '../vault/secretsVault.js';
import { LiveMarketFeedService } from '../market/liveMarketFeed.js';
import { MetaApiClient } from '../workers/metaApiClient.js';
import { ExnessApiClient } from '../workers/exnessApiClient.js';
import { Broker, AccountCredentials, GatewayCredentials, CanonicalTrade, EventBusEnvelope } from '../../../shared/src/types.js';
import { RedisStreamsBus } from '../eventbus/redisStreamsBus.js';

import { BrokerDirectory } from '../connector/brokerDirectory.js';
import { ZeroWriteGuard, IllegalWriteOperationError } from '../connector/zeroWriteGuard.js';
import { r2Storage } from '../services/r2StorageService.js';
import { AiChartAnalyzer } from '../market/aiChartAnalyzer.js';
import { ForexFactoryService } from '../market/forexFactoryService.js';
import { DailyIntelService } from '../market/dailyIntelService.js';
import { TournamentService } from '../services/tournamentService.js';
import { authService, SessionPayload } from '../services/authService.js';
import { onboardingService } from '../services/onboardingService.js';
import { ensureLegacyIdentityMigration, LEGACY_IDENTITIES } from '../services/legacyIdentityMigration.js';
import { accountHealthService } from '../services/accountHealthService.js';
import { metaApiPayPerUseService } from '../services/metaApiPayPerUseService.js';
import { startServiceHealthMonitor, getServiceStatus } from '../services/serviceHealthMonitor.js';
import { getMetricsSnapshot, instrumentedFetch } from '../utils/externalCall.js';
import { marketDataSource } from '../market/marketDataSource.js';
import { isSimulatedDataAllowed } from '../core/dataPolicy.js';
import { getCachedCanonicalStats, getBulletinFeed, invalidateCanonicalStatsCache } from '../services/canonicalStatsService.js';
import { getStreakStatus, getEffectiveClaimedDays, isStreakBroken, XP_RULES, calculateTraderGamification } from '../../../shared/src/gamification.js';

export function createServer() {
  const app = express();
  app.set('trust proxy', 1);
  const server = http.createServer(app);

  // Allowed origin patterns for CORS and WebSocket handshake
  const ALLOWED_ORIGIN_PATTERNS = [
    /^https:\/\/(www\.)?traderank\.live$/,
    /^https:\/\/(www\.)?traderrank\.live$/,
    /^https:\/\/traderrank.*\.onrender\.com$/,
    /^http:\/\/localhost(:\d+)?$/,
    /^http:\/\/127\.0\.0\.1(:\d+)?$/,
  ];

  const isOriginAllowed = (origin: string | undefined): boolean => {
    if (!origin) return true; // allow same-origin, curl, server-to-server, unit tests
    return ALLOWED_ORIGIN_PATTERNS.some(pat => pat.test(origin));
  };

  const wss = new WebSocketServer({
    server,
    path: '/ws',
    verifyClient: (info, callback) => {
      const origin = info.origin;
      if (!isOriginAllowed(origin)) {
        console.warn(`[SECURITY] Blocked cross-site WebSocket handshake attempt from origin: ${origin}`);
        return callback(false, 403, 'Forbidden origin');
      }
      callback(true);
    },
  });

  // 1. Server Hardening: Disable Express fingerprinting
  app.disable('x-powered-by');

  // 2. Defensive HTTP Security Headers (OWASP & Cloudflare Security Standards)
  app.use((_req: Request, res: Response, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-XSS-Protection', '0');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    if (process.env.NODE_ENV === 'production') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // 3. Strict CORS origin filter
  app.use(cors({
    origin: (origin, callback) => {
      if (isOriginAllowed(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`CORS blocked: Origin ${origin} is not permitted`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'x-admin-key'],
  }));

  app.use(express.json({ limit: '100kb' }));

  // 4. In-Memory Request Rate Limiter (Resource Exhaustion Defense)
  const rateLimitStore = new Map<string, { count: number; resetAt: number }>();
  const createRateLimiter = (windowMs: number, maxRequests: number, label: string) => {
    return (req: Request, res: Response, next: () => void) => {
      if (process.env.NODE_ENV === 'test') return next();
      const cfIp = req.headers['cf-connecting-ip'];
      const clientIp = typeof cfIp === 'string' && cfIp.trim() ? cfIp.trim() : (req.ip || req.socket.remoteAddress || 'unknown');
      const key = `${label}:${clientIp}`;
      const now = Date.now();
      const entry = rateLimitStore.get(key);

      if (!entry || entry.resetAt <= now) {
        if (rateLimitStore.size > 1000) {
          for (const [k, v] of rateLimitStore.entries()) {
            if (v.resetAt <= now) rateLimitStore.delete(k);
          }
        }
        rateLimitStore.set(key, { count: 1, resetAt: now + windowMs });
        return next();
      }

      if (entry.count >= maxRequests) {
        const retryAfterSec = Math.ceil((entry.resetAt - now) / 1000);
        res.setHeader('Retry-After', String(retryAfterSec));
        return res.status(429).json({
          success: false,
          error: `Rate limit exceeded for ${label}. Please retry after ${retryAfterSec}s.`,
          code: 'RATE_LIMIT_EXCEEDED',
        });
      }

      entry.count++;
      next();
    };
  };

  const connectorRateLimit = createRateLimiter(60000, 60, 'connector');
  const aiRateLimit = createRateLimiter(60000, 30, 'ai_analysis');
  const authRateLimit = createRateLimiter(60000, 30, 'auth');

  // 5. Admin Authorization Guard
  const requireAdminAuth = (req: Request, res: Response, next: () => void) => {
    const adminKey = process.env.ADMIN_API_KEY;
    if (!adminKey && process.env.NODE_ENV !== 'production') {
      return next();
    }
    const headerKey = req.headers['x-admin-key'] as string | undefined;
    const authHeader = req.headers.authorization;
    const bearerKey = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    const provided = headerKey || bearerKey;

    if (!adminKey || provided !== adminKey) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Valid x-admin-key or Bearer token required for administrative operations',
        code: 'ADMIN_AUTH_REQUIRED',
      });
    }
    next();
  };

  // Strict Zero-Write Security Interceptor: rejects any order execution or trade write attempts
  app.use((req: Request, res: Response, next) => {
    const path = req.path.toLowerCase();
    const method = req.method.toUpperCase();

    if (
      (method !== 'GET' && (path.includes('order') || path.includes('trade') || path.includes('close') || path.includes('withdraw'))) ||
      path.includes('/orders') ||
      path.includes('/positions/close')
    ) {
      // Allow legitimate connector and market refresh endpoints
      if (!path.includes('/api/connector/connect') && !path.includes('/api/connector/validate') && !path.includes('/api/market/refresh')) {
        return res.status(403).json({
          success: false,
          error: `SECURITY ENFORCEMENT: Write operation '${method} ${req.path}' is blocked. TraderRank runs in immutable view-only mode.`,
          code: 'WRITE_OPERATION_FORBIDDEN',
        });
      }
    }
    next();
  });

  const connector = AccountConnectorService.getInstance();
  const leaderboard = LeaderboardService.getInstance();
  const vault = SecretsVault.getInstance();
  const marketFeed = LiveMarketFeedService.getInstance();
  const metaApiClient = new MetaApiClient();
  const exnessApiClient = new ExnessApiClient();
  const brokerDir = BrokerDirectory.getInstance();
  const aiAnalyzer = new AiChartAnalyzer(marketFeed);
  const forexFactory = ForexFactoryService.getInstance();
  const dailyIntel = DailyIntelService.getInstance();
  const tournamentService = TournamentService.getInstance();
  const eventBus = RedisStreamsBus.getInstance();

  // Background broker onboarding loop (live mode)
  if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
    onboardingService.start();
    accountHealthService.start();
    metaApiPayPerUseService.start();
    startServiceHealthMonitor();
    // Background cloud sync (default 10 min to conserve MetaApi CPU credits; configurable via env)
    const cloudSyncIntervalMs = Math.max(
      60_000,
      Number(process.env.METAAPI_CLOUD_SYNC_INTERVAL_MS) || 10 * 60 * 1000
    );
    const cloudSyncTimer = setInterval(() => {
      connector.syncCloudProvisionedAccounts().catch(err => console.warn('[CloudSync] periodic sync warning:', err));
    }, cloudSyncIntervalMs);
    cloudSyncTimer.unref?.();
  }

  // Automatically sync provisioned cloud broker accounts on startup
  if (process.env.NODE_ENV !== 'test') {
    connector.syncCloudProvisionedAccounts().catch(err => {
      console.warn('[Startup] Cloud provisioned accounts sync warning:', err);
    });
  }

  // Connected WebSocket clients
  const clients = new Set<WebSocket>();

  wss.on('connection', ws => {
    clients.add(ws);

    // Push initial leaderboard on connect
    ws.send(JSON.stringify({
      type: 'LEADERBOARD_UPDATE',
      data: leaderboard.getLeaderboard(),
    }));

    // Push initial daily leaderboard on connect
    ws.send(JSON.stringify({
      type: 'DAILY_LEADERBOARD_UPDATE',
      data: leaderboard.getDailyLeaderboard(),
    }));

    // Push live market quotes on connect
    ws.send(JSON.stringify({
      type: 'MARKET_QUOTES',
      data: marketFeed.getStatus(),
    }));

    ws.on('close', () => {
      clients.delete(ws);
    });
  });

  // Broadcast live updates to all connected clients
  leaderboard.onLeaderboardChange(entries => {
    const payload = JSON.stringify({
      type: 'LEADERBOARD_UPDATE',
      data: entries,
    });
    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
    if (clients.size > 0) {
      getCachedCanonicalStats(connector, leaderboard, marketFeed, getRegisteredAtMap(), getStreakXpMap(), getProfileAvatarMap())
        .then(canonical => {
          const canonicalPayload = JSON.stringify({
            type: 'CANONICAL_STATS_UPDATE',
            data: canonical,
          });
          for (const client of clients) {
            if (client.readyState === WebSocket.OPEN) {
              client.send(canonicalPayload);
            }
          }
        })
        .catch(() => {});
    }
  });

  // Broadcast daily leaderboard updates to all connected clients
  leaderboard.onDailyLeaderboardChange(dailyData => {
    const payload = JSON.stringify({
      type: 'DAILY_LEADERBOARD_UPDATE',
      data: dailyData,
    });
    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  });

  // Broadcast real-time Candlestick updates from AllTick WebSocket ticks
  marketFeed.onCandleUpdate((symbol, timeframe, bar) => {
    const payload = JSON.stringify({
      type: 'CANDLESTICK_UPDATE',
      data: {
        symbol,
        timeframe,
        bar,
      },
    });
    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  });

  // Broadcast closed trade wins as COMMUNITY_EVENT
  eventBus.subscribe<CanonicalTrade>(
    'stream:trade.closed.normalized',
    'community_feed_group',
    'c_feed_worker',
    async (envelope: EventBusEnvelope<CanonicalTrade>) => {
      const trade = envelope.payload;
      if (trade && trade.pnlCurrency > 0) {
        const feedPayload = JSON.stringify({
          type: 'COMMUNITY_EVENT',
          data: {
            id: `feed_trade_${trade.ticket || Date.now()}`,
            type: 'TRADE_WIN',
            userId: envelope.accountId || 'u_trader',
            username: `Trader_${String(trade.ticket || '88').slice(-4)}`,
            broker: 'XM',
            avatarSymbol: trade.symbol.slice(0, 3),
            timestamp: 'Just now',
            details: {
              symbol: trade.symbol,
              pips: trade.pnlPips || Math.round(trade.pnlCurrency * 10),
              profit: trade.pnlCurrency,
            },
            cheersCount: Math.floor(Math.random() * 5) + 1,
            hasCheered: false,
          },
        });
        for (const client of clients) {
          if (client.readyState === WebSocket.OPEN) {
            client.send(feedPayload);
          }
        }
      }
    }
  );

  // Periodically stream live position updates to WS clients
  let isStreamingPositions = false;
  const streamInterval = setInterval(async () => {
    if (isStreamingPositions || clients.size === 0) return;
    let hasOpenClient = false;
    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) {
        hasOpenClient = true;
        break;
      }
    }
    if (!hasOpenClient) return;

    isStreamingPositions = true;
    try {
      const accounts = connector.getAccounts();
      for (const acc of accounts) {
        if (acc.connectionStatus === 'CONNECTED' && !acc.hibernated) {
          const positions = await connector.getActivePositions(acc.id);
          const payload = JSON.stringify({
            type: 'POSITIONS_UPDATE',
            accountId: acc.id,
            positions,
          });
          for (const client of clients) {
            if (client.readyState === WebSocket.OPEN) {
              client.send(payload);
            }
          }
        }
      }
    } catch (err) {
      console.warn('[WS] Position stream tick error:', err instanceof Error ? err.message : String(err));
    } finally {
      isStreamingPositions = false;
    }
  }, 10_000); // 10s broadcast interval (with 15s MetaApi positions cache) to conserve MetaApi CPU credits
  if (streamInterval && typeof streamInterval.unref === 'function') {
    streamInterval.unref();
  }

  // REST Endpoints
  // 0. Root API Gateway Manifest
  app.get('/api', (_req: Request, res: Response) => {
    res.json({
      name: 'TraderRank API Gateway',
      version: '1.0.0',
      status: 'OPERATIONAL',
      endpoints: [
        '/api/health',
        '/api/leaderboard',
        '/api/leaderboard/daily',
        '/api/leaderboard/daily/champions',
        '/api/connector/validate',
        '/api/connector/connect',
        '/api/accounts',
        '/api/market/quotes',
        '/api/market/refresh',
        '/api/vault/audit',
        '/api/brokers/metaapi/health',
        '/api/brokers/exness/health',
      ],
    });
  });

  // Helper: Mask vault secret references (vault_sec_*, ref_meta_*, ref_restored_*) in DTOs
  const maskAccountSecrets = <T extends { vaultSecretRef?: string }>(account: T): T => {
    if (!account) return account;
    const rawRef = account.vaultSecretRef || '';
    const maskedRef = rawRef.startsWith('vault_sec_')
      ? `vault_sec_***${rawRef.slice(-4)}`
      : rawRef.startsWith('ref_meta_')
      ? `ref_meta_***${rawRef.slice(-4)}`
      : rawRef.startsWith('ref_')
      ? `ref_***${rawRef.slice(-4)}`
      : rawRef;
    return {
      ...account,
      vaultSecretRef: maskedRef,
    };
  };

  // User Profiles Persistent Store (Backed by Cloudflare R2 and in-memory cache)
  const USER_PROFILES_R2_KEY = 'profiles/user_profiles.json';

  const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
  const userProfiles = new Map<string, any>(
    isTestEnv
      ? [
          [
            'u_alex_vanguard',
            {
              id: 'u_alex_vanguard',
              username: 'Alex_Vanguard',
              email: 'alex.vanguard@traderank.live',
              avatarSymbol: 'zap',
              traderTitle: 'Institutional Gold & FX Scalper',
              bio: 'Disciplined price-action scalper specializing in London/NY overlaps. Zero-write verified execution across XM and Exness.',
              tradingStyle: 'SCALPER',
              primaryBroker: 'Exness',
              country: 'United States',
              joinedAt: 'October 2026',
              level: 5,
              xp: 3420,
              rank: 12,
              telegramHandle: '@alex_trades',
              discordHandle: 'vanguard_fx#1284',
              twitterHandle: '@vanguard_fx',
            },
          ],
        ]
      : []
  );

  let profilesLoadedSuccessfully = false;
  let userProfilesPersistQueue: Promise<void> = Promise.resolve();
  const persistUserProfilesToR2 = async () => {
    const run = userProfilesPersistQueue.then(async () => {
      const records: Record<string, any> = {};
      for (const [k, v] of userProfiles.entries()) {
        records[k] = v;
      }
      await r2Storage.uploadJson(USER_PROFILES_R2_KEY, records, { 'x-traderrank-type': 'user_profiles' });
    });
    userProfilesPersistQueue = run.catch(() => {});
    return run;
  };

  function extractAuthUser(req: Request): SessionPayload | null {
    const authHeader = req.headers.authorization;
    if (!authHeader) return null;
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) return null;
    return authService.verifySessionToken(match[1]);
  }

  function getRegisteredAtMap(): Map<string, string> {
    const map = new Map<string, string>();
    for (const [uid, prof] of userProfiles.entries()) {
      const reg = prof?.registeredAt || authService.getCredential(uid)?.createdAt;
      if (reg) map.set(uid, reg);
    }
    return map;
  }

  function getStreakXpMap(): Map<string, number> {
    const map = new Map<string, number>();
    const todayStr = new Date().toISOString().slice(0, 10);
    for (const [uid, st] of userStreaks.entries()) {
      if (isStreakBroken(st.lastClaimDate, todayStr)) continue;
      const streakXp = st.claimedDays.reduce((sum, day) => {
        const item = XP_RULES.STREAK_SCHEDULE.find(s => s.dayNum === day);
        return sum + (item ? item.xp : 0);
      }, 0);
      if (streakXp > 0) map.set(uid, streakXp);
    }
    return map;
  }

  function getProfileAvatarMap(): Map<string, { avatarUrl?: string; avatarSymbol?: string }> {
    const map = new Map<string, { avatarUrl?: string; avatarSymbol?: string }>();
    for (const [uid, prof] of userProfiles.entries()) {
      if (prof?.avatarUrl || prof?.avatarSymbol) {
        map.set(uid, { avatarUrl: prof.avatarUrl, avatarSymbol: prof.avatarSymbol });
      }
    }
    return map;
  }

  const isProtectedBenchmarkUser = (userId?: string | null): boolean => {
    const cleanNoU = String(userId || '').trim().toLowerCase().replace(/^u_/, '');
    if (!cleanNoU) return false;
    return LEGACY_IDENTITIES.some(id => id.userId.toLowerCase().replace(/^u_/, '') === cleanNoU);
  };

  const loadUserProfilesFromR2 = async () => {
    try {
      await ensureLegacyIdentityMigration();
      // Wait for auth credentials before any orphan checks to prevent race-condition data wipes
      await authService.ensureLoaded();
      const saved = await r2Storage.getJsonStrict<Record<string, any>>(USER_PROFILES_R2_KEY);
      if (saved && typeof saved === 'object') {
        for (const [k, v] of Object.entries(saved)) {
          if (v && v.id) {
            userProfiles.set(k, v);
            if (v.avatarUrl || v.avatarSymbol) {
              connector.updateUserAccountsName(v.id, v.username || 'Trader', v.primaryBroker, undefined, v.avatarUrl);
              leaderboard.updateTraderProfile(v.id, {
                username: v.username,
                avatarUrl: v.avatarUrl,
                avatarSymbol: v.avatarSymbol,
              });
            }
          }
        }
        invalidateCanonicalStatsCache();
      }
      profilesLoadedSuccessfully = true;

      // Fail-closed: only scrub orphans when credentials were verified loaded from storage
      if (!authService.isLoadedSuccessfully()) {
        console.warn('[BOOT] Skipping orphan scrub because auth credentials did not load cleanly.');
        return;
      }

      // Auto-scrub orphaned accounts whose owner profile or credentials don't exist
      for (const acc of connector.getAllAccountRecords()) {
        if (acc.userId && !AccountConnectorService.isSyntheticOwnerId(acc.userId)) {
          if (isProtectedBenchmarkUser(acc.userId)) continue;
          const cleanNoU = acc.userId.toLowerCase().replace(/^u_/, '');
          const ownerExists =
            userProfiles.has(acc.userId) ||
            Boolean(authService.getCredential(acc.userId) || authService.getCredential(cleanNoU) || authService.getCredential(`u_${cleanNoU}`));
          if (!ownerExists) {
            console.log(`[BOOT] Purging orphaned account ${acc.id} (${acc.accountNumber}) with deleted owner ${acc.userId}`);
            await connector.purgeAccountByLogin(acc.accountNumber);
          }
        }
      }

      // Auto-scrub orphaned profiles whose credentials don't exist
      let dirtyProfiles = false;
      for (const [uid, prof] of Array.from(userProfiles.entries())) {
        const cleanNoU = uid.toLowerCase().replace(/^u_/, '');
        if (isProtectedBenchmarkUser(uid) || prof?.isProtected) continue; // preserve benchmark competitor
        const cred = authService.getCredential(uid) || authService.getCredential(cleanNoU) || authService.getCredential(`u_${cleanNoU}`);
        if (!cred) {
          console.log(`[BOOT] Purging orphaned profile ${uid} (@${prof?.username}) without valid credentials`);
          userProfiles.delete(uid);
          dirtyProfiles = true;
        }
      }
      if (dirtyProfiles) {
        await persistUserProfilesToR2();
      }

      // Auto-scrub orphaned tournament standings for deleted users
      await tournamentService.ensureLoaded();
      const prunedTourney = tournamentService.pruneOrphanedParticipants(uid => {
        const cleanNoU = String(uid || '').trim().toLowerCase().replace(/^u_/, '');
        if (isProtectedBenchmarkUser(uid)) return true;
        return Boolean(
          userProfiles.has(uid) ||
          authService.getCredential(uid) ||
          authService.getCredential(cleanNoU) ||
          authService.getCredential(`u_${cleanNoU}`)
        );
      });
      if (prunedTourney > 0) {
        console.log(`[BOOT] Pruned ${prunedTourney} orphaned tournament participant(s) without valid user records`);
      }
    } catch (err) {
      profilesLoadedSuccessfully = false;
      console.warn('[server] Warning: Could not load user profiles from R2:', err);
    }
  };

  const profilesReadyPromise = loadUserProfilesFromR2().catch(() => {});

  // Auth: Register (Secure Password Hashing via Scrypt)
  app.post('/api/auth/register', authRateLimit, async (req: Request, res: Response) => {
    await Promise.all([profilesReadyPromise, authService.ensureLoaded()]);
    if (!profilesLoadedSuccessfully || !authService.isLoadedSuccessfully()) {
      return res.status(503).json({
        success: false,
        error: 'User storage is temporarily unavailable. Please try again shortly.',
      });
    }
    const { username, email, password, primaryBroker, tradingStyle, avatarUrl } = req.body || {};
    if (!username || !email) {
      return res.status(400).json({ success: false, error: 'Username and email are required' });
    }
    if (!password || String(password).length < 6) {
      return res.status(400).json({ success: false, error: 'Password must be at least 6 characters' });
    }

    const cleanUsername = String(username).trim();
    if (!/^[a-zA-Z0-9_.-]{3,40}$/.test(cleanUsername) || !/[a-zA-Z0-9]/.test(cleanUsername)) {
      return res.status(400).json({
        success: false,
        error: 'Username must be 3-40 characters using letters, numbers, underscores, dots, or hyphens',
      });
    }
    const cleanEmail = String(email).trim().toLowerCase();
    const cleanId = `u_${cleanUsername.toLowerCase().replace(/[^a-z0-9]/g, '_')}`;

    if (userProfiles.has(cleanId) && authService.getCredential(cleanId)) {
      return res.status(400).json({ success: false, error: 'Username is already taken' });
    }

    const regResult = await authService.register(cleanId, cleanUsername, cleanEmail, String(password));
    if (!regResult.success) {
      return res.status(400).json({ success: false, error: regResult.error || 'Registration failed' });
    }

    // Clean registration: purge any stale accounts/owners from previous registrations under this id
    await connector.purgeUser(cleanId);

    const newUser = {
      id: cleanId,
      username: cleanUsername,
      email: cleanEmail,
      avatarSymbol: 'zap',
      avatarUrl: avatarUrl || undefined,
      traderTitle: 'Verified Market Trader',
      bio: '',
      tradingStyle: tradingStyle || 'SCALPER',
      primaryBroker: primaryBroker || 'Exness',
      country: 'Global',
      joinedAt: 'Today',
      registeredAt: new Date().toISOString(),
      level: 1,
      xp: 0,
      rank: 99,
    };
    userProfiles.set(cleanId, newUser);
    try {
      await persistUserProfilesToR2();
    } catch (err) {
      userProfiles.delete(cleanId);
      // Roll back the just-created credential record so no partial user is left behind (TR-03)
      await authService.deleteUser(cleanId).catch(rollbackErr => {
        console.error('[server] Failed to roll back credentials after profile persist failure:', rollbackErr);
      });
      console.error('[server] Registration profile persistence failed:', err);
      return res.status(500).json({ success: false, error: 'Registration failed due to durable storage failure. Please try again.' });
    }

    const token = authService.createSessionToken(cleanId, cleanUsername);
    return res.status(201).json({ success: true, token, user: newUser });
  });

  // Auth: Login (Password Verified with HMAC-SHA256 Session Token)
  app.post('/api/auth/login', authRateLimit, async (req: Request, res: Response) => {
    await Promise.all([profilesReadyPromise, authService.ensureLoaded()]);
    const { emailOrUser, password } = req.body || {};
    if (!emailOrUser) {
      return res.status(400).json({ success: false, error: 'Username or email required' });
    }
    if (!password || typeof password !== 'string') {
      return res.status(400).json({ success: false, error: 'Password is required' });
    }

    const needle = String(emailOrUser).trim().toLowerCase();
    let cred = authService.getCredential(needle);
    if (!cred) {
      await authService.ensureLoaded(true);
      cred = authService.getCredential(needle);
    }

    if (!cred) {
      console.warn(`[AUTH_LOGIN_FAIL] No credentials found for needle: "${needle}"`);
      return res.status(401).json({ success: false, error: 'Invalid username/email or password' });
    }
    const isValid = authService.verifyPassword(String(password), cred.salt, cred.hash);
    if (!isValid) {
      console.warn(`[AUTH_LOGIN_FAIL] Password mismatch for user: "${cred.username}" (${cred.userId})`);
      return res.status(401).json({ success: false, error: 'Invalid username/email or password' });
    }
    console.log(`[AUTH_LOGIN_SUCCESS] User logged in: "${cred.username}" (${cred.userId})`);

    const targetUserId = cred.userId;
    let user = userProfiles.get(targetUserId);

    if (!user) {
      // Self-heal profile if credentials exist and password verified cleanly
      user = {
        id: targetUserId,
        username: cred.username,
        email: cred.email,
        avatarSymbol: 'zap',
        traderTitle: 'Verified Market Trader',
        bio: '',
        tradingStyle: 'DAY_TRADER',
        primaryBroker: 'XM',
        country: 'Global',
        joinedAt: 'Member',
        registeredAt: cred.createdAt || new Date().toISOString(),
        level: 1,
        xp: 0,
        rank: 99,
        currencyPreference: 'AUTO',
        methodology: { technical: 40, fundamental: 35, intuition: 25 },
      };
      userProfiles.set(targetUserId, user);
      await persistUserProfilesToR2().catch(() => {});
    }

    if (!user.registeredAt) {
      user.registeredAt = cred?.createdAt || new Date().toISOString();
    }

    const token = authService.createSessionToken(user.id, user.username);
    // Strict Pay-Per-Use: only wake sleeping accounts on login if METAAPI_WAKE_ON_LOGIN=true (default: false -> wake only on Connect or manual Sync)
    if (metaApiPayPerUseService.isWakeOnLoginEnabled()) {
      metaApiPayPerUseService.wakeAccountsForUser(user.id).catch(() => {});
    }
    return res.json({
      success: true,
      token,
      user: isProtectedBenchmarkUser(user.id) ? { ...user, isProtected: true } : user,
    });
  });

  // Auth: Forgot Password — sends a 6-digit recovery code via Resend without enumerating accounts
  app.post('/api/auth/forgot-password', authRateLimit, async (req: Request, res: Response) => {
    await authService.ensureLoaded();
    const { emailOrUser } = req.body || {};
    if (!emailOrUser || typeof emailOrUser !== 'string' || !emailOrUser.trim()) {
      return res.status(400).json({ success: false, error: 'Please enter your username or email address.' });
    }

    const genericSuccess = {
      success: true,
      message: 'If an account matches that email or username, a 6-digit recovery code has been sent.',
    };

    try {
      const issued = await authService.createPasswordResetCode(emailOrUser.trim());
      if (!issued.found || !issued.email || !issued.code) {
        return res.json(genericSuccess);
      }

      const apiKey = process.env.RESEND_API_KEY || '';
      const from = process.env.ALERT_EMAIL_FROM || 'TradeRank <onboarding@resend.dev>';
      if (apiKey) {
        const emailRes = await instrumentedFetch('resend', 'https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from,
            to: [issued.email],
            subject: 'TradeRank.live — Your Password Reset Code',
            text: `Hello ${issued.username || 'Trader'},\n\nYour TradeRank password reset code is: ${issued.code}\n\nThis code expires in 15 minutes. If you did not request a password reset, you can safely ignore this email.\n\n— TradeRank Security`,
            html: `<div style="font-family:Inter,Arial,sans-serif;background:#080b11;color:#f8fafc;padding:28px;border-radius:12px;max-width:480px;margin:0 auto;border:1px solid #0abab544;"><h2 style="margin:0 0 8px;color:#00F0FF;">TradeRank.live</h2><p style="color:#cbd5e1;font-size:14px;">Hello <strong>${issued.username || 'Trader'}</strong>,</p><p style="color:#cbd5e1;font-size:14px;">Use this 6-digit code to reset your password (expires in 15 minutes):</p><div style="font-size:30px;font-weight:900;letter-spacing:8px;color:#00F0FF;background:#0f172a;padding:16px;border-radius:10px;text-align:center;margin:18px 0;border:1px solid #00F0FF44;">${issued.code}</div><p style="color:#64748b;font-size:12px;">If you did not request this, you can safely ignore this email.</p></div>`,
          }),
          signal: AbortSignal.timeout(8000),
        });
        if (!emailRes.ok) {
          console.warn(`[AUTH_RESET] Resend returned HTTP ${emailRes.status} for user ${issued.userId}`);
        } else {
          console.log(`[AUTH_RESET] Password reset email dispatched for user ${issued.userId}`);
        }
      } else {
        console.warn(`[AUTH_RESET] RESEND_API_KEY not configured; reset code generated for ${issued.userId} but email not sent.`);
      }

      return res.json(genericSuccess);
    } catch (err) {
      console.error('[AUTH_RESET_ERROR]', err);
      return res.status(500).json({ success: false, error: 'Could not process reset request. Please try again.' });
    }
  });

  // Auth: Reset Password — verifies 6-digit code and updates scrypt credentials in R2
  app.post('/api/auth/reset-password', authRateLimit, async (req: Request, res: Response) => {
    await authService.ensureLoaded();
    const { emailOrUser, code, newPassword } = req.body || {};
    if (!emailOrUser || !code || !newPassword) {
      return res.status(400).json({ success: false, error: 'Email/username, 6-digit code, and new password are required.' });
    }

    const result = await authService.verifyAndResetPassword(String(emailOrUser), String(code), String(newPassword));
    if (!result.success) {
      return res.status(400).json({ success: false, error: result.error || 'Password reset failed' });
    }

    console.log(`[AUTH_RESET_SUCCESS] Password updated for lookup: "${String(emailOrUser).trim().toLowerCase()}"`);
    return res.json({ success: true, message: 'Password updated successfully. You can now sign in with your new password.' });
  });

  // Auth: Update Profile (Strict Authorization Guard)
  app.put('/api/auth/profile', async (req: Request, res: Response) => {
    await Promise.all([profilesReadyPromise, authService.ensureLoaded()]);
    const profile = req.body || {};
    if (!profile.id) {
      return res.status(400).json({ success: false, error: 'Profile ID required' });
    }

    const authSession = extractAuthUser(req);
    if (!authSession) {
      return res.status(401).json({ success: false, error: 'Authentication required to update profile' });
    }
    // Enforce authorization: strictly allow users to edit only their own profile
    if (authSession.userId !== profile.id) {
      return res.status(403).json({ success: false, error: 'Unauthorized: You can only update your own profile' });
    }
    // Prevent deleted users with stale JWTs from resurrecting purged profiles
    if (authService.isLoadedSuccessfully() && !authService.getCredential(authSession.userId) && !userProfiles.has(authSession.userId)) {
      return res.status(401).json({ success: false, error: 'Account no longer exists' });
    }

    const existing = userProfiles.get(profile.id) || {};
    const safeUpdates: Record<string, any> = {};
    if (typeof profile.username === 'string' && profile.username.trim()) safeUpdates.username = profile.username.trim();
    if (safeUpdates.username && safeUpdates.username !== existing.username) {
      const renameRes = await authService.updateUsername(profile.id, safeUpdates.username);
      if (!renameRes.success) {
        return res.status(renameRes.conflict ? 409 : 400).json({
          success: false,
          error: renameRes.error || 'Could not update username',
        });
      }
    }
    if (typeof profile.primaryBroker === 'string') safeUpdates.primaryBroker = profile.primaryBroker;
    if (typeof profile.tradingStyle === 'string') safeUpdates.tradingStyle = profile.tradingStyle;
    if (typeof profile.avatarSymbol === 'string') safeUpdates.avatarSymbol = profile.avatarSymbol;
    if (typeof profile.avatarUrl === 'string') safeUpdates.avatarUrl = profile.avatarUrl;
    if (typeof profile.bio === 'string') safeUpdates.bio = profile.bio;
    if (profile.currencyPreference === 'AUTO' || profile.currencyPreference === 'USD' || profile.currencyPreference === 'JPY') {
      safeUpdates.currencyPreference = profile.currencyPreference;
    }
    if (typeof profile.traderTitle === 'string') safeUpdates.traderTitle = profile.traderTitle;
    if (typeof profile.country === 'string') safeUpdates.country = profile.country;
    if (typeof profile.telegramHandle === 'string') safeUpdates.telegramHandle = profile.telegramHandle;
    if (typeof profile.discordHandle === 'string') safeUpdates.discordHandle = profile.discordHandle;
    if (typeof profile.twitterHandle === 'string') safeUpdates.twitterHandle = profile.twitterHandle;
    if (typeof profile.instagramHandle === 'string') safeUpdates.instagramHandle = profile.instagramHandle;
    if (profile.methodology && typeof profile.methodology === 'object') safeUpdates.methodology = profile.methodology;

    const previousProfile = existing ? { ...existing } : undefined;
    const updated = { ...existing, ...safeUpdates, id: profile.id };
    userProfiles.set(profile.id, updated);
    try {
      await persistUserProfilesToR2();
    } catch (err) {
      if (previousProfile) userProfiles.set(profile.id, previousProfile);
      else userProfiles.delete(profile.id);
      return res.status(500).json({ success: false, error: 'Could not persist profile changes to storage. Please try again.' });
    }

    if (safeUpdates.username || safeUpdates.avatarUrl || safeUpdates.avatarSymbol || safeUpdates.primaryBroker) {
      connector.updateUserAccountsName(
        profile.id,
        safeUpdates.username || existing.username || 'Trader',
        safeUpdates.primaryBroker,
        undefined,
        safeUpdates.avatarUrl
      );
      leaderboard.updateTraderProfile(profile.id, {
        username: safeUpdates.username,
        avatarUrl: safeUpdates.avatarUrl,
        avatarSymbol: safeUpdates.avatarSymbol,
      });
      invalidateCanonicalStatsCache();
    }
    return res.json({ success: true, user: updated });
  });

  // Auth: Get Profile (Sanitized for non-owners; full PII only for authenticated owner)
  app.get('/api/auth/profile', async (req: Request, res: Response) => {
    await profilesReadyPromise;
    const userId = req.query.userId as string | undefined;
    const username = req.query.username as string | undefined;
    const authSession = extractAuthUser(req);

    const sanitizeProfile = (u: any) => {
      if (authSession && authSession.userId === u.id) {
        return u;
      }
      const { email: _email, accountNumber: _accountNumber, ...publicProfile } = u;
      return publicProfile;
    };

    if (userId) {
      const cleanId = String(userId).trim().toLowerCase();
      const direct = userProfiles.get(userId) || userProfiles.get(cleanId) || userProfiles.get(`u_${cleanId.replace(/^u_/, '')}`);
      if (direct) return res.json({ success: true, user: sanitizeProfile(direct) });
    }

    if (username) {
      const needle = String(username).trim().toLowerCase();
      const found = Array.from(userProfiles.values()).find(
        (u: any) => u.username.toLowerCase() === needle || u.id === `u_${needle}`
      );
      if (found) return res.json({ success: true, user: sanitizeProfile(found) });
    }

    return res.status(404).json({ success: false, error: 'User profile not found' });
  });

  // Auth: Delete Account (Permanently Purges User, Profiles, Credentials and Broker Accounts)
  app.delete('/api/auth/account', async (req: Request, res: Response) => {
    await Promise.all([profilesReadyPromise, authService.ensureLoaded()]);
    const authSession = extractAuthUser(req);
    if (!authSession) {
      return res.status(401).json({ success: false, error: 'Authentication required to delete account' });
    }

    const targetUserId = authSession.userId;
    if (isProtectedBenchmarkUser(targetUserId)) {
      console.warn(`[AUTH_DELETE_ACCOUNT] Blocked attempt to delete protected benchmark user: "${authSession.username}" (${targetUserId})`);
      return res.status(403).json({ success: false, error: 'Benchmark and system showcase accounts cannot be deleted.' });
    }
    console.log(`[AUTH_DELETE_ACCOUNT] Request to purge user: "${authSession.username}" (${targetUserId})`);

    try {
      // 1. Purge all linked broker accounts and secrets
      await connector.purgeUser(targetUserId);

      // 2. Dismiss and cancel any active onboarding jobs
      const userJobs = onboardingService.listJobsForUser(targetUserId);
      for (const job of userJobs) {
        await onboardingService.dismissJob(job.id, targetUserId).catch(() => {});
      }

      // 3. Delete user credentials first so stale tokens cannot resurrect the profile while purging
      const existingCred = authService.getCredential(targetUserId);
      const targetEmail = existingCred?.email?.toLowerCase();
      await authService.deleteUser(targetUserId);

      // 4. Delete user profile (all key variants) and await R2 persistence
      const cleanNoU = targetUserId.toLowerCase().replace(/^u_/, '');
      userProfiles.delete(targetUserId);
      userProfiles.delete(targetUserId.toLowerCase());
      userProfiles.delete(cleanNoU);
      userProfiles.delete(`u_${cleanNoU}`);
      for (const [k, p] of Array.from(userProfiles.entries())) {
        const kNorm = k.toLowerCase().replace(/^u_/, '');
        if (
          kNorm === cleanNoU ||
          p?.id?.toLowerCase().replace(/^u_/, '') === cleanNoU ||
          p?.username?.toLowerCase() === cleanNoU ||
          (authSession.username && p?.username?.toLowerCase() === authSession.username.toLowerCase()) ||
          (targetEmail && p?.email?.toLowerCase() === targetEmail)
        ) {
          userProfiles.delete(k);
        }
      }
      await persistUserProfilesToR2();

      // 5. Invalidate leaderboards, tournaments and caches
      leaderboard.removeTrader(targetUserId);
      tournamentService.removeUser(targetUserId);
      invalidateCanonicalStatsCache();

      console.log(`[AUTH_DELETE_ACCOUNT_SUCCESS] User purged: ${targetUserId}`);
      return res.json({ success: true, message: 'Account and associated data have been permanently deleted.' });
    } catch (err) {
      console.error('[AUTH_DELETE_ACCOUNT_ERROR]', err);
      return res.status(500).json({ success: false, error: 'Failed to delete account. Please try again.' });
    }
  });

  // Admin: Delete Single User by userId, username, or email (Protected by x-admin-key / Bearer ADMIN_API_KEY)
  app.delete('/api/admin/users/:identifier', requireAdminAuth, async (req: Request, res: Response) => {
    await Promise.all([profilesReadyPromise, authService.ensureLoaded()]);
    const rawIdentifier = decodeURIComponent(String(req.params.identifier || '')).trim();
    if (!rawIdentifier) {
      return res.status(400).json({ success: false, error: 'User identifier (userId, username, or email) is required' });
    }

    const needle = rawIdentifier.toLowerCase();
    const needleNoU = needle.replace(/^u_/, '');

    // Locate credential and/or profile match
    const cred = authService.getCredential(needle) || authService.getCredential(`u_${needleNoU}`);
    let matchedProfileKey: string | null = null;
    let matchedProfile: any = null;
    for (const [k, p] of userProfiles.entries()) {
      const kNorm = k.toLowerCase().replace(/^u_/, '');
      if (
        k.toLowerCase() === needle ||
        kNorm === needleNoU ||
        p?.id?.toLowerCase() === needle ||
        p?.id?.toLowerCase().replace(/^u_/, '') === needleNoU ||
        p?.username?.toLowerCase() === needle ||
        p?.email?.toLowerCase() === needle
      ) {
        matchedProfileKey = k;
        matchedProfile = p;
        break;
      }
    }

    if (!cred && !matchedProfile) {
      return res.status(404).json({ success: false, error: `User "${rawIdentifier}" not found` });
    }

    const targetUserId = cred?.userId || matchedProfile?.id || matchedProfileKey || rawIdentifier;
    const targetUsername = cred?.username || matchedProfile?.username || '';
    const targetEmail = (cred?.email || matchedProfile?.email || '').toLowerCase();

    if (isProtectedBenchmarkUser(targetUserId)) {
      return res.status(403).json({ success: false, error: 'Benchmark and system showcase accounts cannot be deleted.' });
    }

    console.log(`[ADMIN_DELETE_USER] Purging user "${targetUsername || targetUserId}" (${targetUserId})`);
    try {
      await connector.purgeUser(targetUserId);
      const userJobs = onboardingService.listJobsForUser(targetUserId);
      for (const job of userJobs) {
        await onboardingService.dismissJob(job.id, targetUserId).catch(() => {});
      }

      await authService.deleteUser(targetUserId);
      if (targetEmail) await authService.deleteUser(targetEmail).catch(() => false);
      if (targetUsername) await authService.deleteUser(targetUsername).catch(() => false);

      const cleanNoU = targetUserId.toLowerCase().replace(/^u_/, '');
      userProfiles.delete(targetUserId);
      userProfiles.delete(targetUserId.toLowerCase());
      userProfiles.delete(cleanNoU);
      userProfiles.delete(`u_${cleanNoU}`);
      for (const [k, p] of Array.from(userProfiles.entries())) {
        const kNorm = k.toLowerCase().replace(/^u_/, '');
        if (
          kNorm === cleanNoU ||
          p?.id?.toLowerCase().replace(/^u_/, '') === cleanNoU ||
          p?.username?.toLowerCase() === cleanNoU ||
          (targetUsername && p?.username?.toLowerCase() === targetUsername.toLowerCase()) ||
          (targetEmail && p?.email?.toLowerCase() === targetEmail)
        ) {
          userProfiles.delete(k);
        }
      }
      await persistUserProfilesToR2();

      leaderboard.removeTrader(targetUserId);
      tournamentService.removeUser(targetUserId);
      invalidateCanonicalStatsCache();

      console.log(`[ADMIN_DELETE_USER_SUCCESS] User purged: ${targetUserId}`);
      return res.json({
        success: true,
        deletedUserId: targetUserId,
        deletedUsername: targetUsername || undefined,
        message: 'User account and associated data have been permanently deleted.',
      });
    } catch (err) {
      console.error('[ADMIN_DELETE_USER_ERROR]', err);
      return res.status(500).json({ success: false, error: 'Failed to delete user account.' });
    }
  });

  // Public Community Contenders List (Sanitized: email and account number stripped)
  app.get('/api/users', async (_req: Request, res: Response) => {
    await profilesReadyPromise;
    const list = Array.from(userProfiles.values()).map(u => ({
      id: u.id,
      username: u.username,
      primaryBroker: u.primaryBroker,
      tradingStyle: u.tradingStyle,
      avatarSymbol: u.avatarSymbol,
      level: u.level,
      xp: u.xp,
      rank: u.rank,
    }));
    return res.json({ success: true, total: list.length, users: list });
  });

  // Database / Storage Health Status (Admin-only to prevent internal path/bucket disclosure)
  app.get('/api/database/status', requireAdminAuth, async (_req: Request, res: Response) => {
    const r2Status = await r2Storage.testConnection();
    return res.json({
      status: 'OPERATIONAL',
      timestamp: new Date().toISOString(),
      userCount: userProfiles.size,
      localDatabasePath: r2Storage.getLocalDatabasePath(),
      storageType: r2Status.storage,
      r2Cloud: {
        configured: r2Storage.isConfigured(),
        bucket: r2Storage.getBucketName(),
        reachable: r2Status.ok,
        message: r2Status.message,
        latencyMs: r2Status.latencyMs,
      },
    });
  });

  // 1. Health & Telemetry (Liveness — always HTTP 200 for Render health check; degradation reported in body)
  app.get('/api/health', (_req: Request, res: Response) => {
    const metaApi = getServiceStatus('metaapi');
    const diskWritable = r2Storage.isLocalDiskWritable();
    const authStoreLoaded = authService.isLoadedSuccessfully();
    const pendingReconciliationKeys = r2Storage.getPendingReconciliationCount();
    const ready = diskWritable && authStoreLoaded && profilesLoadedSuccessfully;
    const isDegraded = metaApi.status === 'degraded' || !ready;
    res.json({
      status: isDegraded ? 'DEGRADED' : 'HEALTHY',
      ready,
      metaApi,
      diskWritable,
      authStoreLoaded,
      profilesStoreLoaded: profilesLoadedSuccessfully,
      pendingReconciliationKeys,
      storageMode: r2Storage.isConfigured() ? 'R2_CLOUD' : 'LOCAL_DISK',
      timestamp: new Date().toISOString(),
      activeWsClients: clients.size,
      services: {
        secretsVault: 'OPERATIONAL',
        eventBus: 'OPERATIONAL',
        normalization: 'OPERATIONAL',
        leaderboard: 'OPERATIONAL',
        storage: diskWritable ? 'OPERATIONAL' : 'DEGRADED',
        authStore: authStoreLoaded ? 'OPERATIONAL' : 'DEGRADED',
        profilesStore: profilesLoadedSuccessfully ? 'OPERATIONAL' : 'DEGRADED',
      },
    });
  });

  // 1b. Readiness Probe (HTTP 200 when core stores are loaded & disk is writable; HTTP 503 otherwise.
  // Transient MetaApi provider degradation does NOT mark the process unready.)
  app.get('/api/ready', async (_req: Request, res: Response) => {
    await Promise.all([profilesReadyPromise, authService.ensureLoaded()]);
    const diskWritable = r2Storage.isLocalDiskWritable();
    const authStoreLoaded = authService.isLoadedSuccessfully();
    const ready = diskWritable && authStoreLoaded && profilesLoadedSuccessfully;
    const metaApi = getServiceStatus('metaapi');
    return res.status(ready ? 200 : 503).json({
      ready,
      diskWritable,
      authStoreLoaded,
      profilesStoreLoaded: profilesLoadedSuccessfully,
      pendingReconciliationKeys: r2Storage.getPendingReconciliationCount(),
      providerDegraded: metaApi.status === 'degraded',
      timestamp: new Date().toISOString(),
    });
  });

  // 2. Pre-flight Validate Credentials (PRD §6 step 4 - Session & Ownership Protected)
  app.post('/api/connector/validate', connectorRateLimit, async (req: Request, res: Response) => {
    try {
      const authSession = extractAuthUser(req);
      const { broker, credentials } = req.body as { broker: Broker; credentials: AccountCredentials };
      const targetLogin = String((credentials as any)?.login || (credentials as any)?.accountId || '').trim();
      console.log(`[CONNECTOR] Incoming validate request for broker: ${broker}, server: ${(credentials as any)?.serverName || 'N/A'}, login: ${targetLogin || 'N/A'}`);
      if (!broker || !credentials) {
        return res.status(400).json({ success: false, error: 'Missing broker or credentials payload' });
      }

      // Prevent cross-user credential overwrite / DoS on already-bound broker accounts
      if (authSession && targetLogin) {
        const existingOwnerId = connector.findOwnerUserIdByLogin(targetLogin);
        if (existingOwnerId && !AccountConnectorService.isSameOwner(existingOwnerId, authSession.userId)) {
          const existingUser = await authService.findUserById(existingOwnerId);
          const profileExists = userProfiles.has(existingOwnerId);
          const hasActiveAccounts = connector.getAccounts(existingOwnerId).length > 0;
          if (existingUser || profileExists || hasActiveAccounts) {
            return res.status(409).json({
              success: false,
              error: `Trading account ${targetLogin} is already bound to another TradeRank player.`,
              errorCode: 'ACCOUNT_OWNED_BY_OTHER',
            });
          } else {
            // Former owner was deleted/purged from the platform; release orphaned binding
            console.log(`[CONNECTOR] Releasing orphaned account ${targetLogin} previously held by deleted user ${existingOwnerId}`);
            await connector.purgeAccountByLogin(targetLogin);
          }
        }
        // Per-user trading account limit guard (Strict Pay-Per-Use default: 1 trading account per user)
        const limitCheck = connector.checkUserAccountLimit(authSession.userId, targetLogin);
        if (!limitCheck.allowed) {
          return res.status(409).json({
            success: false,
            error: `Each user can connect up to ${limitCheck.maxPerUser} trading account${limitCheck.maxPerUser === 1 ? '' : 's'}. Please disconnect your existing account first to connect a different one.`,
            errorCode: 'ACCOUNT_LIMIT_REACHED',
          });
        }
      }

      // Live mode: quick input check only. Broker verification happens in the background
      // onboarding job (MetaApi deploy/connect can take minutes — never block this request).
      if (!isSimulatedDataAllowed()) {
        if (credentials.type !== 'mt_gateway') {
          return res.json({
            success: false,
            error: 'Direct Exness API sync is not available yet. Please connect your Exness account with the MT4/MT5 investor password option.',
            errorCode: 'UNKNOWN',
          });
        }
        const c = credentials as GatewayCredentials;
        if (!String(c.serverName || '').trim() || !String(c.login || '').trim() || !c.investorPassword) {
          return res.json({
            success: false,
            error: 'Server name, account login, and investor password are required.',
            errorCode: 'INVALID_CREDENTIALS',
          });
        }
        if (!/^\d{4,12}$/.test(String(c.login).trim())) {
          return res.json({
            success: false,
            error: 'The account login should be the numeric MT4/MT5 account number.',
            errorCode: 'INVALID_CREDENTIALS',
          });
        }
        return res.json({
          success: true,
          pendingBrokerVerification: true,
          accountDetails: {
            accountNumber: String(c.login).trim(),
            server: String(c.serverName || '').trim(),
            platform: c.platform || 'MT5',
          },
        });
      }

      const result = await connector.validateCredentials(broker, credentials);
      console.log(`[CONNECTOR] Validation result:`, result.success ? 'PASSED' : `FAILED (${result.error})`);
      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[CONNECTOR] Validation error:`, msg);
      return res.status(400).json({ success: false, error: msg });
    }
  });

  // 3. Connect Account (PRD §6 - Session & Identity Protected)
  app.post('/api/connector/connect', connectorRateLimit, async (req: Request, res: Response) => {
    try {
      const authSession = extractAuthUser(req);
      const { broker, credentials } = req.body as {
        broker: Broker;
        credentials: AccountCredentials;
      };

      const effectiveUserId = authSession?.userId || (req.body.userId && req.body.userId !== 'none' && req.body.userId !== 'u_current_user' ? req.body.userId : null);
      if (!effectiveUserId) {
        return res.status(401).json({ success: false, error: 'Authentication required to connect a trading account' });
      }
      if (!authSession && Boolean(authService.getCredential(effectiveUserId))) {
        return res.status(401).json({ success: false, error: 'Authentication token required to bind accounts to this user' });
      }

      const effectiveUsername = authSession?.username || req.body.username || 'MasterTrader';
      console.log(`[CONNECTOR] Incoming connect request for user: ${effectiveUserId}, username: ${effectiveUsername}, broker: ${broker}`);

      if (!broker || !credentials) {
        return res.status(400).json({ success: false, error: 'Broker and credentials are required' });
      }

      const sessionToken = authSession ? undefined : authService.createSessionToken(effectiveUserId, effectiveUsername);

      if (!isSimulatedDataAllowed()) {
        if (credentials.type !== 'mt_gateway') {
          return res.status(400).json({
            success: false,
            error: 'Direct Exness API sync is not available yet. Please connect your Exness account with the MT4/MT5 investor password option.',
          });
        }
        const job = await onboardingService.startJob(effectiveUserId, effectiveUsername, broker, credentials as GatewayCredentials);
        return res.status(202).json({
          success: true,
          onboardingId: job.id,
          onboarding: onboardingService.toView(job),
          token: sessionToken,
        });
      }

      const result = await connector.connectAccount(effectiveUserId, effectiveUsername, broker, credentials);
      return res.status(201).json({
        ...result,
        account: maskAccountSecrets(result.account),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = err instanceof Error ? (err as Error & { code?: string }).code : undefined;
      const status = code === 'ACCOUNT_OWNED_BY_OTHER' || code === 'ACCOUNT_LIMIT_REACHED' ? 409 : 400;
      return res.status(status).json({ success: false, error: msg, ...(code ? { code } : {}) });
    }
  });

  // 3b. Background onboarding status (owner only)
  app.get('/api/connector/onboarding', (req: Request, res: Response) => {
    const authSession = extractAuthUser(req);
    if (!authSession) return res.status(401).json({ success: false, error: 'Authentication required' });
    const jobs = onboardingService.listJobsForUser(authSession.userId).map(j => onboardingService.toView(j));
    return res.json({ success: true, jobs });
  });

  app.get('/api/connector/onboarding/:id', (req: Request, res: Response) => {
    const authSession = extractAuthUser(req);
    const userId = authSession?.userId || (req.query.userId as string | undefined);
    if (!userId) return res.status(401).json({ success: false, error: 'Authentication required' });
    const job = onboardingService.getJob(req.params.id, userId);
    if (!job) return res.status(404).json({ success: false, error: 'Onboarding job not found' });
    return res.json({ success: true, onboarding: onboardingService.toView(job) });
  });

  app.delete('/api/connector/onboarding/:id', async (req: Request, res: Response) => {
    const authSession = extractAuthUser(req);
    if (!authSession) return res.status(401).json({ success: false, error: 'Authentication required' });
    const ok = await onboardingService.dismissJob(req.params.id, authSession.userId);
    return res.status(ok ? 200 : 404).json({ success: ok });
  });

  // 4. List Accounts (Multi-Tenant Isolated)
  app.get('/api/accounts', async (req: Request, res: Response) => {
    const userId = req.query.userId as string | undefined;
    const scope = req.query.scope as string | undefined;

    // 1. Authenticated user isolation: strictly return accounts belonging to this user
    if (userId && userId !== 'none') {
      const authSession = extractAuthUser(req);
      if (!authSession || !AccountConnectorService.isSameOwner(authSession.userId, userId)) {
        return res.status(403).json({ success: false, error: 'Unauthorized: Valid session token required to access user accounts' });
      }

      // Owner's private view: includes the broker legal name (accountHolderName).
      const accounts = connector.getAccounts(authSession.userId);
      return res.json(accounts.map(acc => maskAccountSecrets(acc)));
    }

    // 2. Public / unscoped: never expose the broker legal name or balances; only the
    //    public profile username, account number and currency.
    const allAccounts = connector.getAccounts();
    return res.json(
      allAccounts.map(acc => ({
        id: acc.id,
        userId: acc.userId,
        accountNumber: acc.accountNumber,
        profileUsername: acc.profileUsername,
        currency: acc.currency || 'USD',
        isCentAccount: acc.isCentAccount ? true : undefined,
        vaultSecretRef: maskAccountSecrets(acc).vaultSecretRef,
        broker: acc.broker,
        platform: acc.platform,
        connectionStatus: acc.connectionStatus,
      }))
    );
  });

  // 4a. Disconnect / Remove Account
  app.delete('/api/accounts/:id', async (req: Request, res: Response) => {
    try {
      const accountId = req.params.id;
      const userId = req.query.userId as string | undefined;
      const account = connector.getAccount(accountId);
      if (!account) {
        return res.status(404).json({ success: false, error: 'Account not found' });
      }
      const authSession = extractAuthUser(req);
      const effectiveUserId = authSession?.userId || userId;
      // Accounts owned by a registered user always need that owner's session.
      const isProtectedAccount =
        process.env.NODE_ENV === 'production' ||
        Boolean(account.userId && authService.getCredential(account.userId));

      if (isProtectedAccount && (!authSession || !AccountConnectorService.isSameOwner(account.userId, authSession.userId))) {
        return res.status(403).json({ success: false, error: 'Forbidden: Valid owner session required to disconnect this account' });
      }
      if (effectiveUserId && account.userId && !AccountConnectorService.isSameOwner(account.userId, effectiveUserId)) {
        return res.status(403).json({ success: false, error: 'Forbidden: You do not have permission to disconnect this account' });
      }
      const purge = req.query.purge !== 'false';
      const success = await connector.disconnectAccount(accountId, purge);
      if (!success) {
        return res.status(404).json({ success: false, error: 'Account not found' });
      }
      return res.json({
        success: true,
        message: `Account ${accountId} disconnected and deprovisioned successfully`,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return res.status(500).json({ success: false, error: msg });
    }
  });

  // 4c. Trigger live cloud accounts sync (Protected by Admin Auth)
  app.post('/api/accounts/sync-cloud', requireAdminAuth, async (_req: Request, res: Response) => {
    const accounts = await connector.syncCloudProvisionedAccounts(true);
    res.json({
      success: true,
      count: accounts.length,
      accounts: accounts.map(maskAccountSecrets),
    });
  });

  // 4b. Account Summary (View-Only Metrics: balance, equity, margin, freeMargin, marginLevel)
  app.get('/api/accounts/:id/summary', async (req: Request, res: Response) => {
    const authSession = extractAuthUser(req);
    if (process.env.NODE_ENV === 'production' && !authSession) {
      return res.status(401).json({ success: false, error: 'Authentication required to view account summary' });
    }
    const account = connector.getAccount(req.params.id);
    if (!account) {
      return res.status(404).json({ success: false, error: 'Account not found' });
    }
    if (authSession && account.userId && !AccountConnectorService.isSameOwner(account.userId, authSession.userId)) {
      return res.status(403).json({ success: false, error: 'Forbidden: You can only view your own account summary' });
    }
    const positions = await connector.getActivePositions(req.params.id);
    const floatingProfit = positions.reduce((sum, p) => sum + (p.profitCurrency || 0), 0);
    const equity = account.balance + floatingProfit;
    const margin = account.margin || 120;
    const freeMargin = equity - margin;
    const marginLevel = margin > 0 ? (equity / margin) * 100 : null;

    res.json({
      accountId: account.id,
      broker: account.broker,
      platform: account.platform,
      serverName: account.serverName,
      currency: account.currency,
      balance: account.balance,
      equity: Number(equity.toFixed(2)),
      margin,
      freeMargin: Number(freeMargin.toFixed(2)),
      marginLevel: marginLevel ? Number(marginLevel.toFixed(2)) : null,
      floatingProfit: Number(floatingProfit.toFixed(2)),
      openPositionsCount: positions.length,
      isReadOnly: true,
      lastSyncedAt: account.lastSyncedAt,
    });
  });

  // 4b-2. Supported Brokers Directory
  app.get('/api/brokers', (_req: Request, res: Response) => {
    res.json({
      supportedBrokers: ['IC_MARKETS', 'EXNESS', 'XM', 'AXIORY', 'VANTAGE'],
      brokers: [
        {
          id: 'IC_MARKETS',
          name: 'IC Markets Global',
          website: 'https://www.ic.com/en/?camp=57406',
          supportedPlatforms: ['MT4', 'MT5', 'cTrader'],
          connectionMethod: 'MetaApi Cloud Bridge / Read-Only Investor',
          region: 'Australia, Seychelles, Bahamas',
          minLeverage: '1:500',
          executionType: 'Raw Spread / ECN',
        },
        {
          id: 'Exness',
          name: 'Exness',
          website: 'https://www.exness.com',
          supportedPlatforms: ['MT4', 'MT5', 'Exness Native API'],
          connectionMethod: 'OpenAPI REST + Read-Only Investor',
          region: 'Cyprus, Seychelles, UK, South Africa',
          minLeverage: '1:2000 / Unlimited',
          executionType: 'Instant / Market',
        },
        {
          id: 'XM',
          name: 'XM Global',
          website: 'https://www.xm.com',
          supportedPlatforms: ['MT4', 'MT5'],
          connectionMethod: 'MetaApi Cloud Bridge / Read-Only Investor',
          region: 'Cyprus, Belize, Australia, UAE',
          minLeverage: '1:1000',
          executionType: 'Ultra Low Standard / Micro',
        },
        {
          id: 'Axiory',
          name: 'Axiory',
          website: 'https://www.axiory.com',
          supportedPlatforms: ['MT4', 'MT5', 'cTrader'],
          connectionMethod: 'MetaApi Cloud Bridge / Read-Only Investor',
          region: 'Belize, UAE',
          minLeverage: '1:777',
          executionType: 'Nano / Standard / Max',
        },
        {
          id: 'Vantage',
          name: 'Vantage Markets',
          website: 'https://www.vantagemarkets.com',
          supportedPlatforms: ['MT4', 'MT5'],
          connectionMethod: 'MetaApi Cloud Bridge / Read-Only Investor',
          region: 'Australia, Cayman Islands, Vanuatu',
          minLeverage: '1:500',
          executionType: 'Raw ECN / Standard STP',
        },
        {
          id: 'Lirunex',
          name: 'Lirunex',
          website: 'https://client.lirunex.online/auth/login?lang=en-us',
          supportedPlatforms: ['MT4', 'MT5'],
          connectionMethod: 'MetaApi Cloud Bridge / Read-Only Investor',
          region: 'Cyprus, Maldives, Marshall Islands',
          minLeverage: '1:500',
          executionType: 'Standard / Prime / Pro',
        },
      ],
    });
  });

  // 4c. Supported MT4/MT5 Broker Servers Directory
  app.get('/api/brokers/servers', (req: Request, res: Response) => {
    const broker = req.query.broker as Broker | undefined;
    const servers = brokerDir.getSupportedServers(
      typeof broker === 'string' && broker.toUpperCase() === 'LIRUNEX' ? 'Lirunex' : broker
    );
    res.json({
      supportedBrokers: ['IC_MARKETS', 'EXNESS', 'XM', 'AXIORY', 'VANTAGE', 'LIRUNEX'],
      totalServers: servers.length,
      officialLinks: {
        IC_MARKETS: 'https://www.ic.com/en/?camp=57406',
        EXNESS: 'https://www.exness.com',
        XM: 'https://www.xm.com',
        AXIORY: 'https://www.axiory.com',
        VANTAGE: 'https://www.vantagemarkets.com',
        LIRUNEX: 'https://client.lirunex.online/auth/login?lang=en-us',
      },
      servers,
    });
  });

  // 5. Active Positions (Live Open Orders) for Account or User
  app.get('/api/accounts/:id/positions', async (req: Request, res: Response) => {
    try {
      const paramId = req.params.id;
      let allAccounts = connector.getAccounts();
      if (allAccounts.length === 0 && metaApiClient.hasToken()) {
        allAccounts = await connector.syncCloudProvisionedAccounts();
      }

      const lbAccountIds = new Set(leaderboard.getAccountIdsForTrader(paramId));

      const matchedAccounts = allAccounts.filter(
        a =>
          a.id === paramId ||
          a.userId === paramId ||
          a.accountNumber === paramId ||
          (a.accountNumber && paramId.includes(a.accountNumber)) ||
          lbAccountIds.has(a.id)
      );

      if (matchedAccounts.length > 0) {
        const positionArrays = await Promise.all(
          matchedAccounts.map(acc => connector.getActivePositions(acc.id))
        );
        res.json(positionArrays.flat());
        return;
      }

      const positions = await connector.getActivePositions(paramId);
      res.json(positions || []);
    } catch (err) {
      console.warn('[Positions API] Error fetching positions for account:', req.params.id, err);
      res.json([]);
    }
  });

  // 6. Historical Trades for Account (Live MetaApi Ledger Sync)
  app.get('/api/accounts/:id/trades', async (req: Request, res: Response) => {
    try {
      const paramId = req.params.id;
      let allAccounts = connector.getAccounts();
      if (allAccounts.length === 0 && metaApiClient.hasToken()) {
        allAccounts = await connector.syncCloudProvisionedAccounts();
      }

      const lbAccountIds = new Set(leaderboard.getAccountIdsForTrader(paramId));
      const cleanParam = paramId.replace(/^(u_|usr_meta_|acc_meta_|TraderRank-)/i, '').trim();

      const matched = allAccounts.find(
        a =>
          a.id === paramId ||
          a.userId === paramId ||
          a.accountNumber === paramId ||
          a.accountNumber === cleanParam ||
          (a.accountNumber && paramId.includes(a.accountNumber)) ||
          (a.profileUsername && a.profileUsername.toLowerCase() === paramId.toLowerCase()) ||
          (a.profileUsername && a.profileUsername.toLowerCase() === cleanParam.toLowerCase()) ||
          lbAccountIds.has(a.id)
      );

      if (!matched) {
        const directTrades = await connector.syncAndGetAccountTrades(paramId);
        res.json(directTrades || []);
        return;
      }

      const trades = await connector.syncAndGetAccountTrades(matched.id);
      res.json(trades || []);
    } catch (err) {
      console.warn('[Trades API] Error fetching trades for account:', req.params.id, err);
      const fallbackTrades = connector.getAccountTrades(req.params.id);
      res.json(fallbackTrades || []);
    }
  });

  // 6b. Monthly Balance & Cashflows Ledger (Live MetaApi DEAL_TYPE_BALANCE + Swap + Profit)
  app.get('/api/accounts/:id/cashflows', async (req: Request, res: Response) => {
    try {
      const paramId = req.params.id;
      let allAccounts = connector.getAccounts();
      if (allAccounts.length === 0 && metaApiClient.hasToken()) {
        allAccounts = await connector.syncCloudProvisionedAccounts();
      }
      const lbAccountIds = new Set(leaderboard.getAccountIdsForTrader(paramId));
      const cleanParam = paramId.replace(/^(u_|usr_meta_|acc_meta_|TraderRank-)/i, '').trim();

      const matched =
        allAccounts.find(
          a =>
            a.id === paramId ||
            a.userId === paramId ||
            a.accountNumber === paramId ||
            a.accountNumber === cleanParam ||
            (a.accountNumber && paramId.includes(a.accountNumber)) ||
            (a.profileUsername && a.profileUsername.toLowerCase() === paramId.toLowerCase()) ||
            (a.profileUsername && a.profileUsername.toLowerCase() === cleanParam.toLowerCase()) ||
            lbAccountIds.has(a.id)
        );

      const targetId = matched ? matched.id : paramId;
      await connector.syncAndGetAccountTrades(targetId);
      const cashflows = connector.getAccountMonthlyCashflows(targetId);
      res.json(cashflows || {});
    } catch (err) {
      console.warn('[Cashflows API] Error fetching monthly cashflows:', req.params.id, err);
      res.json({});
    }
  });

  // 8. Live Leaderboard
  app.get('/api/leaderboard', (_req: Request, res: Response) => {
    const entries = leaderboard.getLeaderboard();
    const avatarMap = getProfileAvatarMap();
    entries.forEach(entry => {
      const prof = avatarMap.get(entry.userId);
      if (prof?.avatarUrl) entry.avatarUrl = prof.avatarUrl;
      if (prof?.avatarSymbol) entry.avatarSymbol = prof.avatarSymbol;
    });
    res.json(entries);
  });

  // 8a. Unified Canonical Trader Stats (Single Source of Truth)
  app.get('/api/traders/canonical', async (_req: Request, res: Response) => {
    try {
      const canonical = await getCachedCanonicalStats(connector, leaderboard, marketFeed, getRegisteredAtMap(), getStreakXpMap(), getProfileAvatarMap());
      res.json(canonical);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to compute canonical stats' });
    }
  });

  // 8a-2. Live Trade Bulletin Feed (Single Fast Request: Latest Open + Closed + Top Wins)
  app.get('/api/bulletin', async (_req: Request, res: Response) => {
    try {
      const feed = await getBulletinFeed(connector, leaderboard, marketFeed, getProfileAvatarMap());
      res.json(feed);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to build bulletin feed' });
    }
  });

  // 8b. Daily Winning Pips & Daily Best Trader
  app.get('/api/leaderboard/daily', (_req: Request, res: Response) => {
    const daily = leaderboard.getDailyLeaderboard();
    const avatarMap = getProfileAvatarMap();
    if (daily.dailyBestTrader) {
      const prof = avatarMap.get(daily.dailyBestTrader.userId);
      if (prof?.avatarUrl) daily.dailyBestTrader.avatarUrl = prof.avatarUrl;
      if (prof?.avatarSymbol) daily.dailyBestTrader.avatarSymbol = prof.avatarSymbol;
    }
    daily.standings.forEach(s => {
      const prof = avatarMap.get(s.userId);
      if (prof?.avatarUrl) s.avatarUrl = prof.avatarUrl;
      if (prof?.avatarSymbol) s.avatarSymbol = prof.avatarSymbol;
    });
    res.json(daily);
  });

  // 8c. Daily Champions Archive
  app.get('/api/leaderboard/daily/champions', (_req: Request, res: Response) => {
    const champions = leaderboard.getDailyChampionsHistory();
    res.json(champions);
  });

  // 8d. Tournaments & Challenges
  const applyProfileAvatarsToTournament = (tourney: any) => {
    if (!tourney || !Array.isArray(tourney.standings)) return tourney;
    const avatarMap = getProfileAvatarMap();
    return {
      ...tourney,
      standings: tourney.standings.map((s: any) => {
        const prof = avatarMap.get(s.userId);
        return prof
          ? {
              ...s,
              avatarUrl: prof.avatarUrl || s.avatarUrl,
              avatarSymbol: prof.avatarSymbol || s.avatarSymbol,
            }
          : s;
      }),
    };
  };

  app.get('/api/tournaments', (_req: Request, res: Response) => {
    res.json(tournamentService.getTournaments().map(applyProfileAvatarsToTournament));
  });

  app.get('/api/tournaments/:id', (req: Request, res: Response) => {
    const tourney = tournamentService.getTournamentById(req.params.id);
    if (!tourney) return res.status(404).json({ success: false, error: 'Tournament not found' });
    res.json(applyProfileAvatarsToTournament(tourney));
  });

  // 8e. One-Click Tournament Entry (PRD v2 §2 Pillar 2)
  app.post('/api/tournaments/:id/join', (req: Request, res: Response) => {
    const authSession = extractAuthUser(req);
    if (process.env.NODE_ENV === 'production' && !authSession) {
      return res.status(401).json({ success: false, error: 'Authentication required to join tournament' });
    }

    const tournamentId = req.params.id;
    const { userId, username, avatarSymbol, broker } = req.body || {};
    const effectiveUserId = authSession?.userId || userId;
    const effectiveUsername = authSession?.username || username;

    if (!effectiveUserId || !effectiveUsername) {
      return res.status(400).json({ success: false, error: 'userId and username are required to join tournament' });
    }

    const userAccounts = connector.getAccounts(effectiveUserId);
    // Registered TradeRank accounts can enter the tournament arena first and connect their
    // read-only MT4/MT5 trading account afterward to begin tracking live pips.

    const ALLOWED_BROKERS = new Set<string>(['XM', 'XMTrading', 'Exness', 'Axiory', 'Vantage', 'IC_MARKETS', 'Vanguard', 'Lirunex', 'OTHER']);
    const requestedBroker = typeof broker === 'string' ? broker.trim() : '';
    let safeBroker: Broker = 'XM';
    if (userAccounts.length > 0) {
      const matchedAcc = userAccounts.find(a => a.broker === requestedBroker);
      safeBroker = (matchedAcc ? matchedAcc.broker : userAccounts[0].broker) as Broker;
    } else if (ALLOWED_BROKERS.has(requestedBroker)) {
      safeBroker = requestedBroker as Broker;
    }

    const rawAvatarSymbol = typeof avatarSymbol === 'string' ? avatarSymbol.trim() : '';
    const fallbackSymbol = effectiveUsername.replace(/[^a-zA-Z0-9]/g, '').slice(0, 2).toUpperCase() || 'TR';
    const safeAvatarSymbol = /^[a-zA-Z0-9_-]{1,24}$/.test(rawAvatarSymbol) ? rawAvatarSymbol : fallbackSymbol;

    const result = tournamentService.joinTournament({
      tournamentId,
      userId: effectiveUserId,
      username: effectiveUsername,
      avatarSymbol: safeAvatarSymbol,
      broker: safeBroker,
    });

    if (!result.success) {
      return res.status(400).json(result);
    }

    // Broadcast community milestone to all connected WS clients
    const broadcastMsg = JSON.stringify({
      type: 'COMMUNITY_EVENT',
      data: {
        id: `feed_${Date.now()}`,
        type: 'TOURNAMENT_JOIN',
        userId: effectiveUserId,
        username: effectiveUsername,
        broker: safeBroker,
        avatarSymbol: safeAvatarSymbol,
        timestamp: 'Just now',
        details: {
          tournamentName: tournamentService.getTournamentById(tournamentId)?.title || 'Tournament',
        },
        cheersCount: 0,
      },
    });

    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(broadcastMsg);
      }
    }

    return res.json(result);
  });

  // 9. Secrets Vault Audit Logs (Infrastructure Design §6)
  app.get('/api/admin/metrics', requireAdminAuth, (_req: Request, res: Response) => {
    res.json({ success: true, metrics: getMetricsSnapshot() });
  });

  app.get('/api/admin/broker-health', requireAdminAuth, (_req: Request, res: Response) => {
    res.json({ success: true, health: accountHealthService.getSummary() });
  });

  app.get('/api/admin/cost-status', requireAdminAuth, (_req: Request, res: Response) => {
    res.json({ success: true, cost: metaApiPayPerUseService.getCostSummary() });
  });

  app.post('/api/admin/cost-optimize', requireAdminAuth, async (_req: Request, res: Response) => {
    const result = await metaApiPayPerUseService.evaluateAll();
    res.json({
      success: true,
      ...result,
      cost: metaApiPayPerUseService.getCostSummary(),
    });
  });

  app.get('/api/vault/audit', requireAdminAuth, (_req: Request, res: Response) => {
    const rawLogs = vault.getAuditLogs();
    const sanitizedLogs = rawLogs.map(log => ({
      ...log,
      secretRef: log.secretRef.startsWith('vault_sec_')
        ? `vault_sec_***${log.secretRef.slice(-4)}`
        : log.secretRef,
    }));
    res.json(sanitizedLogs);
  });

  // 10. Live Market Quotes from Real APIs
  app.get('/api/market/quotes', (_req: Request, res: Response) => {
    res.json(marketFeed.getStatus());
  });

  // 11. Force Refresh Real Market Rates
  app.post('/api/market/refresh', connectorRateLimit, async (_req: Request, res: Response) => {
    const success = await marketFeed.fetchRealRates();
    const status = marketFeed.getStatus();
    // Broadcast refreshed quotes to all WS clients
    const payload = JSON.stringify({ type: 'MARKET_QUOTES', data: status });
    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
    res.json({ success, status });
  });

  // 12. MetaApi Cloud Gateway Health & Latency
  app.get('/api/brokers/metaapi/health', async (_req: Request, res: Response) => {
    const health = await metaApiClient.ping();
    res.json({
      broker: 'MetaApi.cloud',
      targetBrokers: ['XM', 'Axiory', 'Vantage', 'IC Markets', 'Generic MT4/MT5'],
      hasTokenConfigured: metaApiClient.hasToken(),
      ...health,
    });
  });

  // 12b. MetaApi Cloud Provisioned Accounts (Protected by Admin Auth)
  app.get('/api/brokers/metaapi/accounts', requireAdminAuth, async (_req: Request, res: Response) => {
    try {
      const accounts = await metaApiClient.listProvisionedAccounts();
      res.json({ success: true, count: accounts.length, accounts });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ success: false, error: msg });
    }
  });

  // 12c. MetaApi Cloud Account Deploy (Protected by Admin Auth)
  app.post('/api/brokers/metaapi/accounts/:id/deploy', requireAdminAuth, async (req: Request, res: Response) => {
    try {
      const deployed = await metaApiClient.deployAccount(req.params.id);
      res.json({ success: deployed, accountId: req.params.id });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ success: false, error: msg });
    }
  });

  // 12d. MetaApi Cloud Account Sync
  app.post('/api/brokers/metaapi/sync/:id', connectorRateLimit, async (req: Request, res: Response) => {
    try {
      const authSession = extractAuthUser(req);
      if (process.env.NODE_ENV === 'production' && !authSession) {
        return res.status(401).json({ success: false, error: 'Authentication required to sync broker account' });
      }
      const accountId = req.params.id;
      const account = connector.getAccount(accountId);
      if (!account) {
        return res.status(404).json({ success: false, error: 'Account not found' });
      }
      if (authSession && account.userId && !AccountConnectorService.isSameOwner(account.userId, authSession.userId)) {
        return res.status(403).json({ success: false, error: 'Forbidden: You can only sync your own broker account' });
      }

      if (account.metaApiAccountId) {
        // If account is in Eco-Sleep, wake it on demand and return waking status cleanly
        if (account.hibernated || metaApiPayPerUseService.isHibernated(accountId, account.metaApiAccountId)) {
          const wakeRes = await metaApiPayPerUseService.wakeAccount(accountId);
          return res.json({
            success: true,
            waking: wakeRes.woken,
            message: 'Waking cloud terminal from Eco-Sleep — fresh trades will sync automatically in ~30 seconds.',
            account: maskAccountSecrets(account),
          });
        }
        metaApiPayPerUseService.touchAccountActivity(account);
        const [info, positions, trades] = await Promise.all([
          metaApiClient.getAccountInformation(account.metaApiAccountId),
          connector.getActivePositions(accountId),
          connector.syncAndGetAccountTrades(accountId, true),
        ]);

        if (info) {
          account.balance = info.balance;
          account.equity = info.equity;
          account.margin = info.margin;
          account.freeMargin = info.freeMargin;
          account.leverage = info.leverage;
          account.lastSyncedAt = new Date().toISOString();
        }

        return res.json({
          success: true,
          accountId,
          metaApiAccountId: account.metaApiAccountId,
          liveInfo: info,
          positionsCount: positions.length,
          dealsCount: trades.length,
        });
      }

      return res.json({
        success: true,
        accountId,
        message: 'Account is operating on Simulated Market feed (no MetaApi ID linked).',
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ success: false, error: msg });
    }
  });

  // 13. Exness OpenAPI Gateway Health & Latency
  app.get('/api/brokers/exness/health', async (_req: Request, res: Response) => {
    const health = await exnessApiClient.ping();
    res.json({
      broker: 'Exness OpenAPI',
      ...health,
    });
  });

  // 14. Candlestick (K-Line) API (AllTick REST & In-Memory Live Feed)
  app.get('/api/market/candlesticks', async (req: Request, res: Response) => {
    const rawSymbol = ((req.query.symbol as string) || 'USDJPY').toUpperCase();
    const symbol = /^[A-Z0-9_!.-]{1,16}$/.test(rawSymbol) ? rawSymbol : 'USDJPY';
    const timeframe = ((req.query.timeframe as string) || '1m') as any;
    const count = req.query.count ? Math.min(100, Math.max(1, parseInt(req.query.count as string, 10) || 50)) : 50;

    const data = await marketFeed.fetchCandlesticks(symbol, timeframe, count);
    res.json(data);
  });

  // 15. Real-Time Market Feed Status & MetaApi Gateway Telemetry
  app.get('/api/market/source', (_req: Request, res: Response) => {
    res.json({ success: true, ...marketDataSource.getStatus() });
  });

  app.get('/api/market/alltick/status', (_req: Request, res: Response) => {
    const adapter = marketFeed.getAllTickAdapter();
    res.json({
      provider: 'MetaApi Live Broker Cloud Feed',
      source: 'Direct Broker Gateway',
      status: 'OPERATIONAL',
      websocketConnected: adapter.getIsConnected(),
      supportedEndpoints: {
        websocketQuoteStream: 'MetaApi Real-Time Quote Stream',
        candlestickApi: 'MetaApi Historical Bar Feed',
        realtimeTickApi: 'MetaApi Broker Tick Stream',
      },
      activeSymbols: ['USDJPY', 'EURUSD', 'GBPUSD', 'AUDUSD', 'USDCAD', 'XAUUSD', 'MCL1!', 'BTCUSD'],
    });
  });

  // 16. AI Multi-Timeframe Chart Analysis (15m, 4h, 1D, 1W)
  app.get('/api/market/ai-analysis', aiRateLimit, async (req: Request, res: Response) => {
    try {
      const rawSymbol = ((req.query.symbol as string) || 'USDJPY').toUpperCase();
      const symbol = /^[A-Z0-9_!.-]{1,16}$/.test(rawSymbol) ? rawSymbol : 'USDJPY';
      const forceRefresh = req.query.refresh === 'true';
      const report = await aiAnalyzer.analyzeSymbol(symbol, forceRefresh);
      res.json(report);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ success: false, error: msg });
    }
  });

  // 17. ForexFactory Economic Calendar & Macro Releases (High / Med / Low)
  app.get('/api/market/economic-calendar', async (req: Request, res: Response) => {
    try {
      const country = (req.query.country as string) || (req.query.currency as string) || 'ALL';
      const impact = req.query.impact as any;
      const forceRefresh = req.query.refresh === 'true';

      const data = await forexFactory.getCalendar({
        country,
        impact,
        forceRefresh,
      });
      res.json(data);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ success: false, error: msg });
    }
  });

  // 18. Daily Trading Intelligence & Highlights Summary (Technical + Fundamental + News)
  const handleDailyIntel = async (req: Request, res: Response) => {
    try {
      const date = req.query.date as string | undefined;
      const isSubscriber = req.query.isSubscriber !== 'false';
      const report = await dailyIntel.getDailyReport(date, isSubscriber);
      res.json(report);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ success: false, error: msg });
    }
  };
  app.get('/api/market/daily-intel', aiRateLimit, handleDailyIntel);
  app.get('/api/market/intel', aiRateLimit, handleDailyIntel);

  // 19. Custom Trading Strategic Timeframe & Analysis Generator
  app.post('/api/market/custom-daily-analysis', aiRateLimit, (req: Request, res: Response) => {
    try {
      const input = req.body && typeof req.body === 'object' ? req.body : {};
      const result = dailyIntel.generateCustomStrategy(input);
      res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(400).json({ success: false, error: msg });
    }
  });

  const STREAKS_R2_KEY = 'gamification/streaks.json';
  const userStreaks = new Map<string, { claimedDays: number[]; lastClaimDate: string | null }>();

  const loadStreaksFromR2 = async () => {
    try {
      const saved = await r2Storage.getJson<Record<string, { claimedDays: number[]; lastClaimDate: string | null }>>(STREAKS_R2_KEY);
      if (saved && typeof saved === 'object') {
        for (const [k, v] of Object.entries(saved)) {
          if (v && Array.isArray(v.claimedDays)) {
            userStreaks.set(k, { claimedDays: v.claimedDays, lastClaimDate: v.lastClaimDate || null });
          }
        }
      }
    } catch (err) {
      console.warn('[server] Warning: Could not load streaks from R2:', err);
    }
  };
  const streaksReadyPromise = loadStreaksFromR2().catch(() => {});

  const persistStreaksToR2 = async () => {
    try {
      const obj: Record<string, { claimedDays: number[]; lastClaimDate: string | null }> = {};
      for (const [k, v] of userStreaks.entries()) obj[k] = v;
      await r2Storage.uploadJson(STREAKS_R2_KEY, obj, { 'x-traderrank-type': 'gamification_streaks' });
    } catch (err) {
      console.warn('[server] Warning: Could not persist streaks to R2:', err);
    }
  };

  app.get('/api/gamification/streak', async (req: Request, res: Response) => {
    await streaksReadyPromise;
    const authSession = extractAuthUser(req);
    if (!authSession) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const todayStr = new Date().toISOString().slice(0, 10);
    const current = userStreaks.get(authSession.userId) || { claimedDays: [], lastClaimDate: null };
    const effectiveClaimed = getEffectiveClaimedDays(current.claimedDays, current.lastClaimDate, todayStr);
    if (effectiveClaimed.length !== current.claimedDays.length) {
      userStreaks.set(authSession.userId, { claimedDays: [], lastClaimDate: null });
      await persistStreaksToR2();
    }
    const streakDays = getStreakStatus(effectiveClaimed, current.lastClaimDate, todayStr);
    const streakXp = effectiveClaimed.reduce((sum, day) => {
      const item = XP_RULES.STREAK_SCHEDULE.find(s => s.dayNum === day);
      return sum + (item ? item.xp : 0);
    }, 0);
    return res.json({
      success: true,
      claimedDays: effectiveClaimed,
      lastClaimDate: current.lastClaimDate,
      streakDays,
      streakXp,
    });
  });

  app.post('/api/gamification/streak/claim', async (req: Request, res: Response) => {
    await Promise.all([streaksReadyPromise, profilesReadyPromise]);
    const authSession = extractAuthUser(req);
    if (!authSession) {
      return res.status(401).json({ success: false, error: 'Authentication required to claim streak' });
    }
    const todayStr = new Date().toISOString().slice(0, 10);
    const prev = userStreaks.get(authSession.userId) || { claimedDays: [], lastClaimDate: null };
    const baseClaimed = getEffectiveClaimedDays(prev.claimedDays, prev.lastClaimDate, todayStr);

    if (prev.lastClaimDate === todayStr) {
      return res.status(400).json({ success: false, error: 'Daily streak already claimed today' });
    }

    const status = getStreakStatus(baseClaimed, prev.lastClaimDate, todayStr);
    const activeDay = status.find(s => s.current);
    if (!activeDay) {
      return res.status(400).json({ success: false, error: 'No streak day available to claim today' });
    }

    const nextClaimed = [...baseClaimed, activeDay.dayNum];
    userStreaks.set(authSession.userId, { claimedDays: nextClaimed, lastClaimDate: todayStr });
    await persistStreaksToR2();
    invalidateCanonicalStatsCache();

    const profile = userProfiles.get(authSession.userId);
    if (profile) {
      const nextXp = Number(profile.xp || 0) + activeDay.xpAmount;
      profile.xp = nextXp;
      profile.level = calculateTraderGamification(nextXp).level;
      userProfiles.set(authSession.userId, profile);
      await persistUserProfilesToR2();
    }

    return res.json({
      success: true,
      dayNum: activeDay.dayNum,
      xpEarned: activeDay.xpAmount,
      claimedDays: nextClaimed,
      lastClaimDate: todayStr,
      streakDays: getStreakStatus(nextClaimed, todayStr, todayStr),
    });
  });

  app.post('/api/admin/reset-all', requireAdminAuth, async (_req: Request, res: Response) => {
    try {
      userProfiles.clear();
      await persistUserProfilesToR2();
      userStreaks.clear();
      await persistStreaksToR2();
      await authService.resetAll();
      await connector.resetAll();
      leaderboard.resetAll();
      tournamentService.resetAll();
      await r2Storage.uploadJson('leaderboards/daily_champions.json', [], { 'x-traderrank-type': 'daily_champions' });
      invalidateCanonicalStatsCache();
      return res.json({
        success: true,
        message: 'All users, credentials, accounts, streaks, and tournaments reset to 0',
        userCount: userProfiles.size,
        accountCount: connector.getAccounts().length,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return res.status(500).json({ success: false, error: msg });
    }
  });

  // 17. Cloudflare R2 Cloud Storage Endpoints (Public sanitized status, cached 30s)
  let cachedR2PublicStatus: { data: { configured: boolean; ok: boolean; storage: string; latencyMs: number }; expiresAt: number } | null = null;
  app.get('/api/storage/r2/status', async (_req: Request, res: Response) => {
    const now = Date.now();
    if (cachedR2PublicStatus && cachedR2PublicStatus.expiresAt > now) {
      return res.json(cachedR2PublicStatus.data);
    }
    const status = await r2Storage.testConnection();
    const sanitized = {
      configured: r2Storage.isConfigured(),
      ok: status.ok,
      storage: status.storage,
      latencyMs: status.latencyMs,
    };
    cachedR2PublicStatus = { data: sanitized, expiresAt: now + 30_000 };
    res.json(sanitized);
  });

  app.post('/api/storage/r2/snapshot/leaderboard/:tournamentId', requireAdminAuth, async (req: Request, res: Response) => {
    try {
      const { tournamentId } = req.params;
      const tournament = tournamentService.getTournamentById(tournamentId);
      if (!tournament) {
        return res.status(404).json({ success: false, error: 'Tournament not found' });
      }
      const result = await r2Storage.saveLeaderboardSnapshot(tournamentId, tournament.standings);
      res.json({ success: true, snapshot: result });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ success: false, error: msg });
    }
  });

  app.post('/api/storage/r2/archive/trades/:accountId', requireAdminAuth, async (req: Request, res: Response) => {
    try {
      const { accountId } = req.params;
      const trades = connector.getAccountTrades(accountId);
      const result = await r2Storage.saveTradeArchive(accountId, trades);
      res.json({ success: true, archive: result });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ success: false, error: msg });
    }
  });

  // 18. Production Static Asset Serving & SPA Fallback
  const candidatePaths = [
    path.resolve(process.cwd(), 'client/dist'),
    path.resolve(__dirname, '../../../../client/dist'),
    path.resolve(__dirname, '../../../client/dist'),
  ];
  const clientDistPath = candidatePaths.find(p => fs.existsSync(p));
  if (clientDistPath) {
    app.use(
      express.static(clientDistPath, {
        setHeaders: (res, filePath) => {
          if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else if (filePath.endsWith('index.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      })
    );
    app.get('*', (req: Request, res: Response, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
        return next();
      }
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(clientDistPath, 'index.html'));
    });
  }

  const shutdown = async (timeoutMs = 4500): Promise<void> => {
    for (const ws of Array.from(clients)) {
      try {
        ws.close(1001, 'Server shutting down');
      } catch {
        // ignore
      }
    }
    clients.clear();
    try {
      accountHealthService.stop();
    } catch {
      // ignore
    }
    try {
      onboardingService.stop();
    } catch {
      // ignore
    }
    await Promise.race([
      Promise.allSettled([
        userProfilesPersistQueue,
        authService.waitForPendingWrites(),
        onboardingService.flushPersist(),
        r2Storage.flushPendingUploads(Math.max(500, timeoutMs - 500)),
      ]),
      new Promise<void>(resolve => setTimeout(resolve, timeoutMs)),
    ]);
  };

  return { app, server, shutdown };
}
