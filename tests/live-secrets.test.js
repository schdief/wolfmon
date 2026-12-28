import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { maskUsername, readLiveCredentials, writeLiveCredentials } from '../src/server/live-secrets.js';

test('stores live credentials with private permissions and exposes only a masked username', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wolfmon-secrets-'));
  const filePath = path.join(directory, 'secrets.json');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const credentials = { username: 'owner@example.test', password: 'private value', expertPin: '1111', expertEnabled: true, systemId: 12345 };
  writeLiveCredentials(filePath, credentials);
  assert.deepEqual(readLiveCredentials(filePath), credentials);
  assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  assert.equal(maskUsername(credentials.username), 'o••••@e•••••');
  assert.equal(maskUsername(''), '…');
});
