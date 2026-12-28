import fs from 'node:fs';
import path from 'node:path';

export function readLiveCredentials(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const contents = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!contents || typeof contents.username !== 'string' || typeof contents.password !== 'string') {
    throw new Error('Die lokale Live-Konfiguration ist unvollständig. Bitte im Einstellungen-Tab neu speichern.');
  }
  return {
    username: contents.username,
    password: contents.password,
    expertPin: typeof contents.expertPin === 'string' && contents.expertPin ? contents.expertPin : '1111',
    expertEnabled: contents.expertEnabled !== false,
    systemId: contents.systemId == null || contents.systemId === '' ? null : Number(contents.systemId)
  };
}

export function writePrivateJson(filePath, credentials) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, JSON.stringify(credentials), { encoding: 'utf8', mode: 0o600, flag: 'wx', flush: true });
    fs.renameSync(temporaryPath, filePath);
    fs.chmodSync(filePath, 0o600);
  } finally {
    if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
  }
}

export { writePrivateJson as writeLiveCredentials };

export function maskUsername(username = '') {
  const [name, domain] = username.split('@');
  const mask = (part) => part.length < 2 ? `${part.slice(0, 1)}…` : `${part[0]}${'•'.repeat(Math.min(5, part.length - 1))}`;
  return domain ? `${mask(name)}@${mask(domain)}` : mask(username);
}
