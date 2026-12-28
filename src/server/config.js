import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function loadEnv(file = path.join(root, '.env')) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match || Object.hasOwn(process.env, match[1])) continue;
    const value = match[2].replace(/^(['"])(.*)\1$/, '$2');
    process.env[match[1]] = value;
  }
}

export function appConfig(env = process.env) {
  const demo = env.WOLF_DEMO === '1' || !env.WOLF_USERNAME || !env.WOLF_PASSWORD;
  return {
    root,
    demo,
    username: env.WOLF_USERNAME ?? '',
    password: env.WOLF_PASSWORD ?? '',
    expertPin: env.WOLF_EXPERT_PIN ?? '1111',
    expertEnabled: env.WOLF_EXPERT_ENABLED !== '0',
    systemId: env.WOLF_SYSTEM_ID ? Number(env.WOLF_SYSTEM_ID) : null,
    host: env.HOST ?? '0.0.0.0',
    port: Number(env.PORT ?? 8787),
    databasePath: path.resolve(root, env.DATABASE_PATH ?? './data/wolfmon.db'),
    demoDatabasePath: path.resolve(root, env.DEMO_DATABASE_PATH ?? './data/wolfmon-demo.db'),
    liveCredentialsPath: path.resolve(root, env.LIVE_CREDENTIALS_PATH ?? './data/wolfmon-live-secrets.json'),
    tlsCertPath: env.HTTPS_CERT_FILE ? path.resolve(root, env.HTTPS_CERT_FILE) : null,
    tlsKeyPath: env.HTTPS_KEY_FILE ? path.resolve(root, env.HTTPS_KEY_FILE) : null
  };
}
