import dotenv from 'dotenv';
dotenv.config();

import { createServer } from './api/server.js';
import { r2Storage } from './services/r2StorageService.js';

function logStartupConfigSummary(): void {
  const isProd = process.env.NODE_ENV === 'production';
  const summary = {
    nodeEnv: process.env.NODE_ENV || 'development',
    dataDirConfigured: Boolean(process.env.DATA_DIR),
    localDiskWritable: r2Storage.isLocalDiskWritable(),
    r2Configured: r2Storage.isConfigured(),
    sessionSigningConfigured: Boolean(
      (process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16) ||
        process.env.VAULT_MASTER_KEY ||
        process.env.ADMIN_API_KEY ||
        process.env.R2_SECRET_ACCESS_KEY
    ),
    vaultKeyConfigured: Boolean(process.env.VAULT_MASTER_KEY),
    metaApiTokenConfigured: Boolean(process.env.META_API_TOKEN),
    adminApiKeyConfigured: Boolean(process.env.ADMIN_API_KEY),
    resendConfigured: Boolean(process.env.RESEND_API_KEY),
    pendingReconciliationKeys: r2Storage.getPendingReconciliationCount(),
  };
  console.log(`[CONFIG] Startup verification: ${JSON.stringify(summary)}`);
  if (isProd && !summary.localDiskWritable && !summary.r2Configured) {
    console.error('[CONFIG] CRITICAL: Neither local disk nor R2 storage is available in production.');
  }
}

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 4000;
const { server, shutdown: drainServerResources } = createServer();
logStartupConfigSummary();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`====================================================`);
  console.log(`[CORE] TraderRank Core Infrastructure Running on Port ${PORT}`);
  console.log(`[GATEWAY] WebSocket Gateway: ws://0.0.0.0:${PORT}/ws`);
  console.log(`[VAULT] Secrets Vault: Initialized (AES-256-GCM)`);
  console.log(`[INGEST] Ingestion Workers: MT Gateway & Exness Native Ready`);
  console.log(`[STREAM] Redis Streams Normalization: Active`);
  console.log(`====================================================`);
});

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[CORE] Received ${signal}. Starting bounded graceful shutdown...`);

  const forceExitTimer = setTimeout(() => {
    console.warn('[CORE] Graceful shutdown deadline reached (5s); forcing exit.');
    process.exit(0);
  }, 5000);
  forceExitTimer.unref();

  try {
    await Promise.allSettled([
      new Promise<void>(resolve => {
        server.close(() => {
          console.log('[CORE] HTTP & WebSocket server closed.');
          resolve();
        });
      }),
      drainServerResources(4000),
    ]);
  } finally {
    clearTimeout(forceExitTimer);
    console.log('[CORE] Graceful shutdown complete.');
    process.exit(0);
  }
};

process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });
