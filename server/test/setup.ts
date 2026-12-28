import { afterAll, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Run before imports: storage and several provider clients are module singletons.
// Use the isolated fork's environment, since tests may call vi.unstubAllEnvs().
const root = mkdtempSync(join(tmpdir(), 'traderrank-'));
for (const key of Object.keys(process.env)) {
  if (/^(METAAPI_|META_API_|R2_|ONBOARDING_|ALERT_EMAIL_)/.test(key)) delete process.env[key];
}
Object.assign(process.env, {
  TMPDIR: root, TMP: root, TEMP: root, DATA_DIR: root, NODE_ENV: 'test',
  ADMIN_API_KEY: '', ALLTICK_API_TOKEN: '', RESEND_API_KEY: '',
  EXNESS_API_URL: 'https://exness.test', SESSION_SECRET: '', VAULT_MASTER_KEY: '',
});

// Keep loopback integration tests real. Record violations even if the client
// catches the exception and returns a successful offline fallback.
const loopback = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const violations = new Set<string>();
function checkHost(host: string) {
  if (loopback.has(host)) return;
  violations.add(host);
  throw new Error(`Unexpected outbound request to ${host}`);
}

const localFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  checkHost(new URL(input instanceof Request ? input.url : input).hostname);
  return localFetch(input, { ...init, redirect: 'error' });
};

// Also guard Node HTTP(S), WebSocket clients and SDK transports.
const connect = Socket.prototype.connect;
Socket.prototype.connect = new Proxy(connect, {
  apply(target, socket, args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (typeof options === 'object' && options.host) checkHost(options.host);
    if (typeof options === 'number' && typeof args[1] === 'string') checkHost(args[1]);
    return Reflect.apply(target, socket, args);
  },
});

function assertOffline() {
  if (!violations.size) return;
  const hosts = [...violations].join(', ');
  violations.clear();
  throw new Error(`Unmocked external requests blocked: ${hosts}`);
}

afterEach(assertOffline);
afterAll(() => {
  globalThis.fetch = localFetch;
  Socket.prototype.connect = connect;
  rmSync(root, { recursive: true, force: true });
  assertOffline();
});
