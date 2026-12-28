import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { AuthService } from '../src/services/authService.js';
import { useMarketFixtures } from './marketFixtures.js';
import { createServer } from '../src/api/server.js';
import http from 'http';

describe('Real Authentication, Session Tokens & Data Protection', () => {
  const auth = AuthService.getInstance();
  let server: http.Server;
  let port: number;
  let baseUrl: string;

  useMarketFixtures();
  beforeAll(async () => {
    await auth.loadCredentials();
    const appBundle = createServer();
    server = appBundle.server;
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        if (typeof addr === 'object' && addr !== null) {
          port = addr.port;
          baseUrl = `http://127.0.0.1:${port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('should hash passwords using scrypt and verify correctly', () => {
    const password = 'SuperSecretPassword123!';
    const salt = auth.generateSalt();
    const hash = auth.hashPassword(password, salt);

    expect(hash).toBeDefined();
    expect(hash.length).toBe(128); // 64 bytes hex = 128 chars
    expect(auth.verifyPassword(password, salt, hash)).toBe(true);
    expect(auth.verifyPassword('WrongPassword!', salt, hash)).toBe(false);
  });

  it('should issue and verify valid signed HMAC session tokens', () => {
    const token = auth.createSessionToken('u_tester_99', 'Tester99');
    expect(token).toBeDefined();
    expect(token).toContain('.');

    const verified = auth.verifySessionToken(token);
    expect(verified).toBeDefined();
    expect(verified?.userId).toBe('u_tester_99');
    expect(verified?.username).toBe('Tester99');

    // Tampered token must fail
    const tampered = token.slice(0, -4) + 'abcd';
    expect(auth.verifySessionToken(tampered)).toBeNull();
  });

  const uniqueUser = `SecureTrader_${Date.now()}`;
  const uniqueEmail = `${uniqueUser.toLowerCase()}@test.com`;

  it('should register a new user with password hash and return session token', async () => {
    const regPayload = {
      username: uniqueUser,
      email: uniqueEmail,
      password: 'SafePassword123!',
      primaryBroker: 'XMTrading',
      tradingStyle: 'SWING',
    };

    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(regPayload),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.token).toBeDefined();
    expect(body.user.username).toBe(uniqueUser);
    expect(body.user.email).toBe(uniqueEmail);

    // Credential must be stored with salt and hash
    const cred = auth.getCredential(uniqueUser);
    expect(cred).toBeDefined();
    expect(cred?.hash).toBeDefined();
    expect(auth.verifyPassword('SafePassword123!', cred!.salt, cred!.hash)).toBe(true);
  });

  it('should reject login with wrong password and accept login with correct password', async () => {
    const loginUser = 'LoginFixture';
    const registered = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: loginUser, email: 'login-fixture@example.com', password: 'SafePassword123!' }),
    });
    expect(registered.status).toBe(201);

    // 1. Wrong password must fail with 401
    const failRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        emailOrUser: loginUser,
        password: 'IncorrectPassword',
      }),
    });
    expect(failRes.status).toBe(401);
    const failBody = await failRes.json();
    expect(failBody.success).toBe(false);

    // 2. Correct password must succeed and return session token
    const successRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        emailOrUser: loginUser,
        password: 'SafePassword123!',
      }),
    });
    expect(successRes.status).toBe(200);
    const successBody = await successRes.json();
    expect(successBody.success).toBe(true);
    expect(successBody.token).toBeDefined();
    expect(successBody.user.username).toBe(loginUser);
  });

  it('should protect PUT /api/auth/profile from unauthorized modification', async () => {
    // Generate token for User A
    const tokenA = auth.createSessionToken('u_user_a', 'UserA');

    // User A attempts to overwrite User B's profile
    const res = await fetch(`${baseUrl}/api/auth/profile`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({
        id: 'u_user_b',
        username: 'HackedUserB',
      }),
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain('Unauthorized');
  });

  it('should strictly sanitize GET /api/users to hide emails and account numbers', async () => {
    const res = await fetch(`${baseUrl}/api/users`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(Array.isArray(body.users)).toBe(true);

    for (const u of body.users) {
      expect(u.email).toBeUndefined();
      expect(u.accountNumber).toBeUndefined();
      expect(u.username).toBeDefined();
      expect(u.avatarSymbol).toBeDefined();
    }
  });

  it('should permanently delete user account via DELETE /api/auth/account and allow fresh re-registration', async () => {
    const testUsername = `DeleteTest_${Date.now()}`;
    const testEmail = `${testUsername.toLowerCase()}@example.com`;
    const testPassword = 'StrongPassword123!';

    // 1. Register fresh user
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: testUsername,
        email: testEmail,
        password: testPassword,
      }),
    });
    expect(regRes.status).toBe(201);
    const regBody = await regRes.json();
    expect(regBody.success).toBe(true);
    const token = regBody.token;

    // 2. Verify account exists
    const profRes1 = await fetch(`${baseUrl}/api/auth/profile?username=${testUsername}`);
    expect(profRes1.status).toBe(200);

    // 3. Delete account
    const delRes = await fetch(`${baseUrl}/api/auth/account`, {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
    });
    expect(delRes.status).toBe(200);
    const delBody = await delRes.json();
    expect(delBody.success).toBe(true);

    // 4. Verify account profile is gone (404)
    const profRes2 = await fetch(`${baseUrl}/api/auth/profile?username=${testUsername}`);
    expect(profRes2.status).toBe(404);

    // 5. Verify user can immediately register again with the exact same username
    const reRegRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: testUsername,
        email: testEmail,
        password: 'NewPassword456!',
      }),
    });
    expect(reRegRes.status).toBe(201);
    const reRegBody = await reRegRes.json();
    expect(reRegBody.success).toBe(true);
    expect(reRegBody.user.username).toBe(testUsername);
  });

  it('should block deletion of protected benchmark account zzZEMZzz with 403', async () => {
    const zemToken = auth.createSessionToken('u_zzzemzzz', 'zzZEMZzz');
    const res = await fetch(`${baseUrl}/api/auth/account`, {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${zemToken}`,
      },
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain('Benchmark');
  });

  it('should support secure forgot-password / reset-password flow with 6-digit code verification', async () => {
    const resetUsername = `ResetTester_${Date.now()}`;
    const resetEmail = `reset_${Date.now()}@example.com`;
    const oldPassword = 'OldPassword123!';
    const newPassword = 'NewPassword999!';

    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: resetUsername, email: resetEmail, password: oldPassword }),
    });
    expect(regRes.status).toBe(201);

    // Request forgot-password via HTTP (should return generic 200 without leaking existence)
    const forgotRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emailOrUser: resetEmail }),
    });
    expect(forgotRes.status).toBe(200);
    const forgotBody = await forgotRes.json();
    expect(forgotBody.success).toBe(true);

    // Issue deterministic code directly via AuthService for test verification
    const issued = await auth.createPasswordResetCode(resetEmail);
    expect(issued.found).toBe(true);
    expect(issued.code).toMatch(/^\d{6}$/);

    // Wrong code must fail
    const badRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emailOrUser: resetEmail, code: '000000', newPassword }),
    });
    expect(badRes.status).toBe(400);

    // Valid code updates password
    const okRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emailOrUser: resetEmail, code: issued.code, newPassword }),
    });
    expect(okRes.status).toBe(200);

    // Old password must fail login; new password must succeed
    const oldLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emailOrUser: resetEmail, password: oldPassword }),
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emailOrUser: resetEmail, password: newPassword }),
    });
    expect(newLogin.status).toBe(200);
  });

  it('should register 5 users concurrently without losing credentials or profiles', async () => {
    const batch = Date.now();
    const users = Array.from({ length: 5 }, (_, i) => ({
      username: `BatchTrader_${batch}_${i}`,
      email: `batch_${batch}_${i}@example.com`,
      password: `Pass${i}_Secure!`,
    }));

    const regResponses = await Promise.all(
      users.map(u =>
        fetch(`${baseUrl}/api/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(u),
        })
      )
    );
    for (const r of regResponses) {
      expect(r.status).toBe(201);
    }

    // Every concurrently registered user must immediately be able to log in
    const loginResponses = await Promise.all(
      users.map(u =>
        fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ emailOrUser: u.email, password: u.password }),
        })
      )
    );
    for (const r of loginResponses) {
      expect(r.status).toBe(200);
    }
  });

  it('should sync username renames from PUT /api/auth/profile into AuthService and reject duplicate renames with 409', async () => {
    const suffix = Date.now();
    const u1 = { username: `RenameMe_${suffix}`, email: `rename1_${suffix}@example.com`, password: 'Password123!' };
    const u2 = { username: `TakenName_${suffix}`, email: `rename2_${suffix}@example.com`, password: 'Password123!' };

    const reg1 = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(u1),
    });
    expect(reg1.status).toBe(201);
    const body1 = await reg1.json();

    const reg2 = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(u2),
    });
    expect(reg2.status).toBe(201);

    // Duplicate rename must return 409 Conflict
    const conflictRes = await fetch(`${baseUrl}/api/auth/profile`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${body1.token}`,
      },
      body: JSON.stringify({ id: body1.user.id, username: u2.username }),
    });
    expect(conflictRes.status).toBe(409);

    // Valid rename updates credentials so login works with new username and rejects old username
    const newUsername = `RenamedOk_${suffix}`;
    const okRes = await fetch(`${baseUrl}/api/auth/profile`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${body1.token}`,
      },
      body: JSON.stringify({ id: body1.user.id, username: newUsername }),
    });
    expect(okRes.status).toBe(200);

    const oldLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emailOrUser: u1.username, password: u1.password }),
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emailOrUser: newUsername, password: u1.password }),
    });
    expect(newLogin.status).toBe(200);
  });

  it('should permanently purge profile on DELETE /api/auth/account and reject stale-token profile resurrection', async () => {
    const suffix = Date.now();
    const u = { username: `PurgeMe_${suffix}`, email: `purge_${suffix}@example.com`, password: 'Password123!' };

    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(u),
    });
    expect(reg.status).toBe(201);
    const body = await reg.json();

    const del = await fetch(`${baseUrl}/api/auth/account`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${body.token}` },
    });
    expect(del.status).toBe(200);

    // Stale JWT must not resurrect the deleted profile
    const stalePut = await fetch(`${baseUrl}/api/auth/profile`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${body.token}`,
      },
      body: JSON.stringify({ id: body.user.id, bio: 'trying to resurrect' }),
    });
    expect(stalePut.status).toBe(401);

    // Profile lookup must return 404
    const getProf = await fetch(`${baseUrl}/api/auth/profile?userId=${encodeURIComponent(body.user.id)}`);
    expect(getProf.status).toBe(404);
  });

  it('should allow admin to purge a single user via DELETE /api/admin/users/:identifier so the email can re-register', async () => {
    const suffix = Date.now();
    const u = { username: `AdminDel_${suffix}`, email: `admindel_${suffix}@example.com`, password: 'Password123!' };

    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(u),
    });
    expect(reg.status).toBe(201);

    const prevKey = process.env.ADMIN_API_KEY;
    process.env.ADMIN_API_KEY = 'test-admin-secret-key';
    try {
      // Unauthenticated admin delete must fail with 401
      const unauth = await fetch(`${baseUrl}/api/admin/users/${encodeURIComponent(u.email)}`, {
        method: 'DELETE',
      });
      expect(unauth.status).toBe(401);

      // Authenticated admin delete succeeds
      const ok = await fetch(`${baseUrl}/api/admin/users/${encodeURIComponent(u.email)}`, {
        method: 'DELETE',
        headers: { 'x-admin-key': 'test-admin-secret-key' },
      });
      expect(ok.status).toBe(200);
      const delBody = await ok.json();
      expect(delBody.success).toBe(true);

      // Same email and username can now register again cleanly
      const reReg = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...u, password: 'NewPassword456!' }),
      });
      expect(reReg.status).toBe(201);
    } finally {
      if (prevKey === undefined) delete process.env.ADMIN_API_KEY;
      else process.env.ADMIN_API_KEY = prevKey;
    }
  });
});
