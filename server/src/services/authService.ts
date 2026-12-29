import crypto from 'node:crypto';
import { ensureLegacyIdentityMigration } from './legacyIdentityMigration.js';
import { r2Storage } from './r2StorageService.js';

export interface StoredCredential {
  userId: string;
  email: string;
  username: string;
  salt: string;
  hash: string;
  createdAt: string;
  updatedAt: string;
}

export interface SessionPayload {
  userId: string;
  username: string;
  exp: number; // Unix timestamp in seconds
}

interface PasswordResetRecord {
  userId: string;
  salt: string;
  codeHash: string;
  expiresAt: number;
  attempts: number;
}

export class AuthService {
  private static instance: AuthService;
  private credentials = new Map<string, StoredCredential>(); // keyed by userId, email.toLowerCase(), username.toLowerCase()
  private resetCodes = new Map<string, PasswordResetRecord>(); // keyed by userId.toLowerCase()
  private readonly CREDENTIALS_KEY = 'auth/credentials.json';
  private readonly SESSION_SECRET = (() => {
    if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16) {
      return process.env.SESSION_SECRET.trim();
    }
    const stableSeed =
      process.env.VAULT_MASTER_KEY ||
      process.env.ADMIN_API_KEY ||
      process.env.R2_SECRET_ACCESS_KEY;
    if (stableSeed && stableSeed.trim().length >= 8) {
      return crypto
        .createHmac('sha256', stableSeed.trim())
        .update('traderrank-session-secret-v1')
        .digest('hex');
    }
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        '[FATAL] Production session secret is unconfigured. Set SESSION_SECRET, VAULT_MASTER_KEY, or ADMIN_API_KEY in environment.'
      );
    }
    return 'traderrank_jwt_hmac_secret_key_2026_dev_fallback';
  })();
  private readonly TOKEN_EXPIRY_SECONDS = 7 * 24 * 60 * 60; // 7 days
  private loadPromise: Promise<void> | null = null;
  private loadedSuccessfully = false;
  private persistQueue: Promise<void> = Promise.resolve();

  private constructor() {
    this.loadPromise = this.loadCredentials().catch(() => {});
  }

  public async ensureLoaded(force = false): Promise<void> {
    if (force || !this.loadPromise) {
      this.loadPromise = this.loadCredentials().catch(() => {});
    }
    await this.loadPromise;
  }

  public isLoadedSuccessfully(): boolean {
    return this.loadedSuccessfully;
  }

  public async waitForPendingWrites(): Promise<void> {
    await this.persistQueue.catch(() => {});
  }

  private async ensureWritableBaseline(): Promise<boolean> {
    await this.ensureLoaded();
    if (!this.loadedSuccessfully) {
      await this.ensureLoaded(true);
    }
    return this.loadedSuccessfully;
  }

  public static getInstance(): AuthService {
    if (!AuthService.instance) {
      AuthService.instance = new AuthService();
    }
    return AuthService.instance;
  }

  public hashPassword(password: string, salt: string): string {
    return crypto.scryptSync(password, salt, 64).toString('hex');
  }

  public generateSalt(): string {
    return crypto.randomBytes(16).toString('hex');
  }

  public verifyPassword(password: string, salt: string, storedHash: string): boolean {
    try {
      const computed = this.hashPassword(password, salt);
      const computedBuf = Buffer.from(computed, 'hex');
      const storedBuf = Buffer.from(storedHash, 'hex');
      if (computedBuf.length !== storedBuf.length) {
        return false;
      }
      return crypto.timingSafeEqual(computedBuf, storedBuf);
    } catch {
      return false;
    }
  }

  public createSessionToken(userId: string, username: string): string {
    const exp = Math.floor(Date.now() / 1000) + this.TOKEN_EXPIRY_SECONDS;
    const payload: SessionPayload = { userId, username, exp };
    const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signature = crypto
      .createHmac('sha256', this.SESSION_SECRET)
      .update(payloadB64)
      .digest('base64url');
    return `${payloadB64}.${signature}`;
  }

  public verifySessionToken(token: string): SessionPayload | null {
    if (!token || typeof token !== 'string') return null;
    const parts = token.trim().split('.');
    if (parts.length !== 2) return null;

    const [payloadB64, signature] = parts;
    const expectedSig = crypto
      .createHmac('sha256', this.SESSION_SECRET)
      .update(payloadB64)
      .digest('base64url');

    try {
      const sigBuf = Buffer.from(signature);
      const expectedBuf = Buffer.from(expectedSig);
      if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
        return null;
      }

      const payloadStr = Buffer.from(payloadB64, 'base64url').toString('utf-8');
      const payload: SessionPayload = JSON.parse(payloadStr);

      const now = Math.floor(Date.now() / 1000);
      if (
        !payload ||
        typeof payload !== 'object' ||
        typeof payload.userId !== 'string' ||
        !payload.userId.trim() ||
        typeof payload.username !== 'string' ||
        !payload.username.trim() ||
        typeof payload.exp !== 'number' ||
        !Number.isFinite(payload.exp) ||
        payload.exp < now ||
        payload.exp > now + 60 * 24 * 60 * 60
      ) {
        return null;
      }
      return payload;
    } catch {
      return null;
    }
  }

  public async loadCredentials(): Promise<void> {
    try {
      await ensureLegacyIdentityMigration();
      const saved = await r2Storage.getJsonStrict<Record<string, StoredCredential>>(this.CREDENTIALS_KEY);
      if (saved && typeof saved === 'object') {
        for (const [k, v] of Object.entries(saved)) {
          if (v && v.userId && v.hash && v.salt) {
            this.credentials.set(k.toLowerCase(), v);
            this.credentials.set(v.userId.toLowerCase(), v);
            this.credentials.set(v.email.toLowerCase(), v);
            this.credentials.set(v.username.toLowerCase(), v);
          }
        }
      }
      this.loadedSuccessfully = true;
    } catch (err) {
      this.loadedSuccessfully = false;
      console.error('[AuthService] Fatal: Could not safely load credentials from storage:', err);
      throw err;
    }
  }

  public saveCredential(cred: StoredCredential): void {
    this.credentials.set(cred.userId, cred);
    this.credentials.set(cred.email.toLowerCase(), cred);
    this.credentials.set(cred.username.toLowerCase(), cred);
  }

  public async persistCredentials(): Promise<void> {
    const run = this.persistQueue.then(async () => {
      const records: Record<string, StoredCredential> = {};
      const seen = new Set<string>();
      for (const cred of this.credentials.values()) {
        if (!seen.has(cred.userId)) {
          seen.add(cred.userId);
          records[cred.userId] = cred;
        }
      }
      await r2Storage.uploadJson(this.CREDENTIALS_KEY, records, { 'x-traderrank-type': 'auth_credentials' });
    });
    // Keep queue alive even if one persist fails
    this.persistQueue = run.catch(() => {});
    return run;
  }

  public getCredential(emailOrUserOrId: string): StoredCredential | null {
    const clean = String(emailOrUserOrId || '').trim().toLowerCase();
    return this.credentials.get(clean) || null;
  }

  public async findUserById(userId: string): Promise<StoredCredential | null> {
    await this.ensureLoaded();
    const clean = String(userId || '').trim().toLowerCase();
    const direct = this.credentials.get(clean);
    if (direct) return direct;
    for (const c of this.credentials.values()) {
      if (c.userId.toLowerCase() === clean) return c;
    }
    return null;
  }

  public async deleteUser(userIdOrEmailOrUsername: string): Promise<boolean> {
    if (!(await this.ensureWritableBaseline())) {
      throw new Error('Authentication storage is unreadable; refusing to mutate credentials.');
    }
    const clean = String(userIdOrEmailOrUsername || '').trim().toLowerCase();
    let cred = this.credentials.get(clean);
    if (!cred) {
      for (const c of this.credentials.values()) {
        if (
          c.userId.toLowerCase() === clean ||
          c.email.toLowerCase() === clean ||
          c.username.toLowerCase() === clean
        ) {
          cred = c;
          break;
        }
      }
    }
    if (!cred) return false;

    const targetUserId = cred.userId.toLowerCase();
    const targetEmail = cred.email.toLowerCase();
    const targetUsername = cred.username.toLowerCase();
    const targetNoU = targetUserId.replace(/^u_/, '');

    for (const [k, c] of Array.from(this.credentials.entries())) {
      const kNorm = k.toLowerCase();
      if (
        kNorm === targetUserId ||
        kNorm === targetEmail ||
        kNorm === targetUsername ||
        kNorm === targetNoU ||
        c.userId.toLowerCase() === targetUserId ||
        c.email.toLowerCase() === targetEmail ||
        c.username.toLowerCase() === targetUsername
      ) {
        this.credentials.delete(k);
      }
    }
    await this.persistCredentials();
    return true;
  }

  public async resetAll(): Promise<void> {
    this.credentials.clear();
    await this.persistCredentials();
  }

  public async register(
    userId: string,
    username: string,
    email: string,
    passwordPlain: string
  ): Promise<{ success: boolean; error?: string }> {
    if (!(await this.ensureWritableBaseline())) {
      return {
        success: false,
        error: 'Authentication storage is temporarily unavailable. Please try again shortly.',
      };
    }
    if (!passwordPlain || passwordPlain.length < 6) {
      return { success: false, error: 'Password must be at least 6 characters long' };
    }

    const cleanUser = username.trim();
    const cleanEmail = email.trim().toLowerCase();

    if (this.credentials.has(cleanUser.toLowerCase())) {
      return { success: false, error: 'Username is already taken' };
    }
    if (this.credentials.has(cleanEmail)) {
      return { success: false, error: 'Email is already registered' };
    }

    const salt = this.generateSalt();
    const hash = this.hashPassword(passwordPlain, salt);

    const cred: StoredCredential = {
      userId,
      username: cleanUser,
      email: cleanEmail,
      salt,
      hash,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    this.saveCredential(cred);
    try {
      await this.persistCredentials();
      return { success: true };
    } catch (err) {
      // Roll back in-memory credentials on durability failure to prevent inconsistent states
      this.credentials.delete(cred.userId);
      this.credentials.delete(cleanUser.toLowerCase());
      this.credentials.delete(cleanEmail);
      console.error('[AuthService] Registration durability failure:', err);
      return { success: false, error: 'User registration could not be saved to durable storage. Please try again.' };
    }
  }

  public async setPasswordForUser(userId: string, passwordPlain: string): Promise<boolean> {
    if (!(await this.ensureWritableBaseline())) {
      return false;
    }
    const cred = this.credentials.get(userId) || this.credentials.get(userId.toLowerCase());
    if (!cred) return false;

    const previousSalt = cred.salt;
    const previousHash = cred.hash;
    const previousUpdatedAt = cred.updatedAt;

    cred.salt = this.generateSalt();
    cred.hash = this.hashPassword(passwordPlain, cred.salt);
    cred.updatedAt = new Date().toISOString();
    this.saveCredential(cred);

    try {
      await this.persistCredentials();
      return true;
    } catch (err) {
      // Rollback memory on persistence failure
      cred.salt = previousSalt;
      cred.hash = previousHash;
      cred.updatedAt = previousUpdatedAt;
      this.saveCredential(cred);
      console.error('[AuthService] Password update durability failure:', err);
      return false;
    }
  }

  public async updateUsername(
    userId: string,
    newUsername: string
  ): Promise<{ success: boolean; conflict?: boolean; error?: string }> {
    if (!(await this.ensureWritableBaseline())) {
      return {
        success: false,
        error: 'Authentication storage is temporarily unavailable. Please try again shortly.',
      };
    }
    const cleanNew = String(newUsername || '').trim();
    if (!cleanNew || cleanNew.length < 2) {
      return { success: false, error: 'Username must be at least 2 characters long' };
    }
    const cred =
      this.credentials.get(userId) ||
      this.credentials.get(userId.toLowerCase());
    if (!cred) {
      return { success: true }; // No credential record (e.g., synthetic/legacy test user)
    }

    const oldLower = cred.username.toLowerCase();
    const newLower = cleanNew.toLowerCase();
    if (oldLower === newLower && cred.username === cleanNew) {
      return { success: true };
    }

    const existingOwner = this.credentials.get(newLower);
    if (existingOwner && existingOwner.userId.toLowerCase() !== cred.userId.toLowerCase()) {
      return { success: false, conflict: true, error: 'Username is already taken' };
    }

    const prevUsername = cred.username;
    const prevUpdatedAt = cred.updatedAt;
    if (oldLower !== newLower && oldLower !== cred.userId.toLowerCase() && oldLower !== cred.email.toLowerCase()) {
      this.credentials.delete(oldLower);
    }
    cred.username = cleanNew;
    cred.updatedAt = new Date().toISOString();
    this.saveCredential(cred);

    try {
      await this.persistCredentials();
      return { success: true };
    } catch (err) {
      // Rollback in-memory state on persistence failure
      if (newLower !== oldLower && newLower !== cred.userId.toLowerCase() && newLower !== cred.email.toLowerCase()) {
        this.credentials.delete(newLower);
      }
      cred.username = prevUsername;
      cred.updatedAt = prevUpdatedAt;
      this.saveCredential(cred);
      console.error('[AuthService] Username update durability failure:', err);
      return { success: false, error: 'Could not persist username change to durable storage.' };
    }
  }

  public async createPasswordResetCode(
    emailOrUser: string
  ): Promise<{ found: boolean; userId?: string; email?: string; username?: string; code?: string }> {
    await this.ensureLoaded();
    const cred = this.getCredential(emailOrUser);
    if (!cred || !cred.email) {
      return { found: false };
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const salt = crypto.randomBytes(16).toString('hex');
    const codeHash = crypto.createHash('sha256').update(`${salt}:${code}`).digest('hex');

    // Prune expired reset codes to keep map bounded
    const now = Date.now();
    for (const [k, rec] of this.resetCodes.entries()) {
      if (rec.expiresAt <= now) this.resetCodes.delete(k);
    }

    this.resetCodes.set(cred.userId.toLowerCase(), {
      userId: cred.userId,
      salt,
      codeHash,
      expiresAt: now + 15 * 60 * 1000, // 15 minutes
      attempts: 0,
    });

    return {
      found: true,
      userId: cred.userId,
      email: cred.email,
      username: cred.username,
      code,
    };
  }

  public async verifyAndResetPassword(
    emailOrUser: string,
    code: string,
    newPasswordPlain: string
  ): Promise<{ success: boolean; error?: string }> {
    await this.ensureLoaded();
    if (!newPasswordPlain || newPasswordPlain.length < 6) {
      return { success: false, error: 'New password must be at least 6 characters long' };
    }
    const cleanCode = String(code || '').trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      return { success: false, error: 'Invalid or expired reset code' };
    }

    const cred = this.getCredential(emailOrUser);
    if (!cred) {
      return { success: false, error: 'Invalid or expired reset code' };
    }

    const key = cred.userId.toLowerCase();
    const record = this.resetCodes.get(key);
    if (!record || record.expiresAt <= Date.now()) {
      this.resetCodes.delete(key);
      return { success: false, error: 'Invalid or expired reset code. Please request a new one.' };
    }

    if (record.attempts >= 5) {
      this.resetCodes.delete(key);
      return { success: false, error: 'Too many failed attempts. Please request a new reset code.' };
    }

    const expectedHash = crypto.createHash('sha256').update(`${record.salt}:${cleanCode}`).digest('hex');
    const a = Buffer.from(expectedHash, 'hex');
    const b = Buffer.from(record.codeHash, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      record.attempts += 1;
      return { success: false, error: 'Invalid or expired reset code' };
    }

    const updated = await this.setPasswordForUser(cred.userId, newPasswordPlain);
    if (!updated) {
      return { success: false, error: 'Failed to save new password. Please try again.' };
    }
    this.resetCodes.delete(key);
    return { success: true };
  }
}

export const authService = AuthService.getInstance();

