import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AuthService } from '../src/services/authService.js';
import { MetaApiClient } from '../src/workers/metaApiClient.js';
import { OnboardingService } from '../src/services/onboardingService.js';
import { r2Storage } from '../src/services/r2StorageService.js';
import { createServer } from '../src/api/server.js';
import { instrumentedFetch, resetExternalCallMetrics } from '../src/utils/externalCall.js';
import { useMarketFixtures } from './marketFixtures.js';

function signRawPayload(secret: string, payload: Record<string, unknown>): string {
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(b64).digest('base64url');
  return `${b64}.${sig}`;
}

describe('Backend Repair Loop Regressions (TR-02, TR-03, TR-05, TR-06, TR-08)', () => {
  useMarketFixtures();

  afterEach(() => {
    resetExternalCallMetrics();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe('TR-02: Session signing fail-closed & strict claim validation', () => {
    it('throws fatally in production when no signing secret is configured', () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('SESSION_SECRET', '');
      vi.stubEnv('VAULT_MASTER_KEY', '');
      vi.stubEnv('ADMIN_API_KEY', '');
      vi.stubEnv('R2_SECRET_ACCESS_KEY', '');

      // Construct a fresh instance via prototype access without disturbing singleton
      expect(() => new (AuthService as unknown as new () => AuthService)()).toThrow(
        /Production session secret is unconfigured/i
      );
    });

    it('rejects missing exp, non-numeric exp, expired exp, >60d exp, missing userId, and tampered tokens', () => {
      const secret = 'unit_test_session_secret_32_chars_ok';
      vi.stubEnv('SESSION_SECRET', secret);
      const auth = new (AuthService as unknown as new () => AuthService)();

      const now = Math.floor(Date.now() / 1000);
      expect(auth.verifySessionToken(signRawPayload(secret, { userId: 'u_1', username: 'alice' }))).toBeNull();
      expect(auth.verifySessionToken(signRawPayload(secret, { userId: 'u_1', username: 'alice', exp: 'soon' }))).toBeNull();
      expect(auth.verifySessionToken(signRawPayload(secret, { userId: 'u_1', username: 'alice', exp: now - 1 }))).toBeNull();
      expect(auth.verifySessionToken(signRawPayload(secret, { userId: 'u_1', username: 'alice', exp: now + 90 * 86400 }))).toBeNull();
      expect(auth.verifySessionToken(signRawPayload(secret, { userId: '   ', username: 'alice', exp: now + 3600 }))).toBeNull();
      expect(auth.verifySessionToken(signRawPayload(secret, { userId: 'u_1', username: '', exp: now + 3600 }))).toBeNull();

      const validToken = auth.createSessionToken('u_restart_ok', 'RestartUser');
      expect(auth.verifySessionToken(`${validToken}tamper`)).toBeNull();

      // Restart continuity: a second AuthService instance with the same secret verifies the token
      const restartedAuth = new (AuthService as unknown as new () => AuthService)();
      const verified = restartedAuth.verifySessionToken(validToken);
      expect(verified?.userId).toBe('u_restart_ok');
      expect(verified?.username).toBe('RestartUser');
    });
  });

  describe('TR-03: Fail-closed on corrupt credentials store & registration rollback', () => {
    it('blocks register/setPasswordForUser/updateUsername when credentials store failed to load', async () => {
      vi.spyOn(r2Storage, 'getJsonStrict').mockRejectedValue(new Error('Corrupt JSON in credentials.json'));
      const uploadSpy = vi.spyOn(r2Storage, 'uploadJson');
      const auth = new (AuthService as unknown as new () => AuthService)();

      const reg = await auth.register('u_blocked', 'BlockedUser', 'blocked@example.com', 'Secret123!');
      expect(reg.success).toBe(false);
      expect(reg.error).toMatch(/unavailable/i);
      expect(uploadSpy).not.toHaveBeenCalled();

      const pwOk = await auth.setPasswordForUser('u_blocked', 'NewPass123!');
      expect(pwOk).toBe(false);

      const rename = await auth.updateUsername('u_blocked', 'NewName');
      expect(rename.success).toBe(false);
      expect(uploadSpy).not.toHaveBeenCalled();
    });

    it('rolls back credentials if profile persistence fails during POST /api/auth/register', async () => {
      const { server, shutdown } = createServer();
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;

      // Wait for startup stores to finish loading before injecting profile write failure
      const readyRes = await fetch(`http://127.0.0.1:${port}/api/ready`);
      expect(readyRes.status).toBe(200);

      const origUpload = r2Storage.uploadJson.bind(r2Storage);
      vi.spyOn(r2Storage, 'uploadJson').mockImplementation(async (key, data, meta) => {
        if (key === 'profiles/user_profiles.json') {
          throw new Error('Simulated disk+R2 outage for profiles');
        }
        return origUpload(key, data, meta);
      });

      const uniq = `rollback_${Date.now()}`;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: uniq,
            email: `${uniq}@example.com`,
            password: 'Password123!',
          }),
        });
        expect(res.status).toBe(500);
        // Credential MUST have been rolled back so the user is not stuck as orphaned
        expect(AuthService.getInstance().getCredential(`${uniq}@example.com`)).toBeNull();
        expect(AuthService.getInstance().getCredential(uniq)).toBeNull();
      } finally {
        await shutdown(1000);
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });
  });

  describe('TR-05: Non-destructive MetaApi recovery on 400/401/403/429/500 & concurrent dedupe', () => {
    beforeEach(() => {
      vi.stubEnv('VITEST', '');
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('META_API_TOKEN', 'live_tr05_token_1234567890abcdef');
    });

    for (const status of [400, 401, 403, 429, 500]) {
      it(`preserves existing MetaApi account and NEVER calls DELETE when credential update returns HTTP ${status}`, async () => {
        const methods: Array<{ method: string; url: string }> = [];
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const method = (init?.method || 'GET').toUpperCase();
          methods.push({ method, url });

          if (method === 'GET' && url.includes('/users/current/accounts')) {
            return new Response(JSON.stringify([
              {
                _id: 'acc_existing_1234',
                name: 'TraderRank-50200001',
                login: '50200001',
                server: 'XMGlobal-MT5 10',
                platform: 'mt5',
                state: 'DEPLOYED',
                connectionStatus: 'DISCONNECTED',
              },
            ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          if (method === 'PUT' && url.includes('/users/current/accounts/acc_existing_1234')) {
            return new Response(JSON.stringify({ message: `Simulated HTTP ${status}` }), { status });
          }
          return new Response('{}', { status: 200 });
        }));

        const client = new MetaApiClient('live_tr05_token_1234567890abcdef');
        await expect(
          client.createOrGetAccount('XMGlobal-MT5 10', '50200001', 'badpass', 'MT5')
        ).rejects.toThrow(new RegExp(`\\(${status}\\)`));

        expect(methods.some(m => m.method === 'DELETE')).toBe(false);
        expect(methods.some(m => m.method === 'POST')).toBe(false);
      });
    }

    it('deduplicates concurrent createOrGetAccount requests for the same login+server', async () => {
      let postCount = 0;
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || 'GET').toUpperCase();
        if (method === 'GET' && url.includes('/users/current/accounts')) {
          return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'POST' && url.endsWith('/users/current/accounts')) {
          postCount++;
          await new Promise(resolve => setTimeout(resolve, 30));
          return new Response(JSON.stringify({ id: 'acc_deduped_9999', state: 'DEPLOYED', region: 'london' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('{}', { status: 200 });
      }));

      const client = new MetaApiClient('live_tr05_token_1234567890abcdef');
      const [a, b] = await Promise.all([
        client.createOrGetAccount('LirunexLimited-Live-MT5', '7770001', 'invpass', 'MT5'),
        client.createOrGetAccount('LirunexLimited-Live-MT5', '7770001', 'invpass', 'MT5'),
      ]);
      expect(postCount).toBe(1);
      expect(a.id).toBe('acc_deduped_9999');
      expect(b.id).toBe('acc_deduped_9999');
    });
  });

  describe('TR-06 & TR-08: Pre-existing account preserved on BROKER_UNREACHABLE, public trades/positions, and /api/ready', () => {
    it('does not delete a pre-existing MetaApi account when onboarding fails with BROKER_UNREACHABLE', async () => {
      const onboarding = OnboardingService.getInstance();
      const mockClient = new MetaApiClient();
      const deleteSpy = vi.spyOn(mockClient, 'deleteAccount').mockResolvedValue(true);
      const undeploySpy = vi.spyOn(mockClient, 'undeployAccount').mockResolvedValue(true);
      onboarding.setMetaApiClient(mockClient);

      const job = {
        id: 'onb_test_preserve',
        userId: 'u_preserve',
        username: 'PreserveUser',
        broker: 'XM',
        platform: 'MT5',
        login: '88812345',
        serverName: 'XMGlobal-MT5 10',
        status: 'CONNECTING',
        metaApiAccountId: 'acc_preexisting_555',
        createdMetaApiAccount: false,
        attempts: 1,
        nextCheckAt: Date.now(),
        deadlineAt: Date.now() + 60_000,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      await (onboarding as unknown as { fail: (j: typeof job, r: string, d?: string) => Promise<void> }).fail(
        job,
        'BROKER_UNREACHABLE',
        'Broker maintenance'
      );

      expect(deleteSpy).not.toHaveBeenCalled();
      expect(undeploySpy).not.toHaveBeenCalled();
    });

    it('separates /api/health (liveness 200) from /api/ready (503 on unwritable disk, 200 even if MetaApi is degraded) and keeps trades/positions public', async () => {
      const { server, shutdown } = createServer();
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;

      try {
        // 1. Public trades & positions remain accessible without auth
        const tradesRes = await fetch(`http://127.0.0.1:${port}/api/accounts/u_nonexistent/trades`);
        const posRes = await fetch(`http://127.0.0.1:${port}/api/accounts/u_nonexistent/positions`);
        expect(tradesRes.status).toBe(200);
        expect(posRes.status).toBe(200);

        // 2. Normal readiness returns 200
        const readyOk = await fetch(`http://127.0.0.1:${port}/api/ready`);
        expect(readyOk.status).toBe(200);
        const readyOkBody = await readyOk.json() as { ready: boolean };
        expect(readyOkBody.ready).toBe(true);

        // 3. Even if MetaApi provider is degraded, /api/ready still returns 200 (no restart storm)
        const origFetch = globalThis.fetch;
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          if (String(input).startsWith('https://metaapi.test/')) {
            return new Response('Service Unavailable', { status: 503 });
          }
          return origFetch(input, init);
        }));
        for (let i = 0; i < 10; i++) {
          await instrumentedFetch('metaapi', 'https://metaapi.test/users/current/accounts');
        }
        const readyDuringOutage = await fetch(`http://127.0.0.1:${port}/api/ready`);
        expect(readyDuringOutage.status).toBe(200);
        const outageBody = await readyDuringOutage.json() as { ready: boolean; providerDegraded: boolean };
        expect(outageBody.ready).toBe(true);
        expect(outageBody.providerDegraded).toBe(true);

        // 4. When local disk becomes unwritable, /api/health stays 200 (DEGRADED) while /api/ready returns 503
        vi.spyOn(r2Storage, 'isLocalDiskWritable').mockReturnValue(false);
        const healthDeg = await fetch(`http://127.0.0.1:${port}/api/health`);
        expect(healthDeg.status).toBe(200);
        const healthBody = await healthDeg.json() as { status: string; ready: boolean };
        expect(healthBody.status).toBe('DEGRADED');
        expect(healthBody.ready).toBe(false);

        const readyFail = await fetch(`http://127.0.0.1:${port}/api/ready`);
        expect(readyFail.status).toBe(503);
        const readyFailBody = await readyFail.json() as { ready: boolean; diskWritable: boolean };
        expect(readyFailBody.ready).toBe(false);
        expect(readyFailBody.diskWritable).toBe(false);
      } finally {
        await shutdown(1000);
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });
  });
});
