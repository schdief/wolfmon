#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
host=${UDM_HOST:-}
key=${SSH_KEY:-}
migrate=0
usage() {
  echo "Usage: $0 --host USER@HOST [--ssh-key FILE] [--migrate-data]" >&2
  exit 2
}
while (($#)); do
  case "$1" in
    --host) host=${2:?}; shift 2 ;;
    --ssh-key) key=${2:?}; shift 2 ;;
    --migrate-data) migrate=1; shift ;;
    *) usage ;;
  esac
done
[[ -n $host && $host != -* ]] || usage
ssh_args=(-T -o BatchMode=yes -o StrictHostKeyChecking=yes)
if [[ -n $key ]]; then ssh_args+=(-i "$key" -o IdentitiesOnly=yes); fi
remote() { ssh "${ssh_args[@]}" "$host" "$@"; }

[[ -s dist/index.html ]] || { echo 'Bitte zuerst npm run build ausführen.' >&2; exit 1; }
remote 'set -e; test "$(id -u)" = 0; test "$(uname -m)" = aarch64; test -d /data; command -v systemctl >/dev/null'
files=(package.json src/server dist deploy/udm/wolfmon.service)
if ((migrate)); then
  remote 'set -e; test ! -e /data/wolfmon/data/wolfmon.db; test ! -e /data/wolfmon/data/wolfmon-live-secrets.json; test ! -e /data/wolfmon/.env' ||
    { echo 'Migration abgebrochen: Ziel prüfen. Bestehende Live-Daten werden nicht überschrieben.' >&2; exit 1; }
  [[ -s data/wolfmon.db && -s data/wolfmon-live-secrets.json ]] || { echo 'Lokale Live-Daten fehlen.' >&2; exit 1; }
  command -v lsof >/dev/null
  if lsof -t data/wolfmon.db >/dev/null; then
    echo 'Vor der Migration den lokalen Collector stoppen.' >&2
    exit 1
  fi
  node --input-type=module <<'NODE'
import { DatabaseSync } from 'node:sqlite';
import { readLiveCredentials } from './src/server/live-secrets.js';
const credentials = readLiveCredentials('data/wolfmon-live-secrets.json');
if (!credentials?.username || !credentials.password) throw new Error('Live-Zugangsdaten fehlen.');
const db = new DatabaseSync('data/wolfmon.db');
try {
  if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy) throw new Error('SQLite ist noch in Benutzung.');
  console.log(db.prepare('SELECT count(*) AS samples, max(sampled_at) AS latest FROM samples').get());
} finally { db.close(); }
NODE
  [[ ! -s data/wolfmon.db-wal ]] || { echo 'SQLite-WAL ist nicht leer.' >&2; exit 1; }
  files+=(data/wolfmon.db data/wolfmon-live-secrets.json)
fi

stage=$(remote 'mktemp -d /data/.wolfmon-install.XXXXXXXX')
[[ $stage =~ ^/data/\.wolfmon-install\.[a-zA-Z0-9]{8}$ ]] || exit 1
trap 'remote "find $stage -depth -delete"' EXIT
COPYFILE_DISABLE=1 tar --no-xattrs -cf - "${files[@]}" | remote "umask 077; tar -xf - -C $stage"
remote "cd $stage && bash -se" <<'REMOTE'
set -euo pipefail
root=/data/wolfmon
base=https://nodejs.org/dist/latest-v22.x
curl -fsS --retry 2 "$base/SHASUMS256.txt" -o SHASUMS256.txt
archive=$(awk '$2 ~ /^node-v22\.[0-9]+\.[0-9]+-linux-arm64\.tar\.xz$/ {print $2}' SHASUMS256.txt)
[[ $archive =~ ^node-v22\.[0-9]+\.[0-9]+-linux-arm64\.tar\.xz$ ]]
curl -fsS --retry 2 "$base/$archive" -o "$archive"
grep -F "  $archive" SHASUMS256.txt | sha256sum -c -
tar -xJf "$archive" --strip-components=1 --no-same-owner "${archive%.tar.xz}/bin/node"
bin/node -e 'require("node:sqlite"); console.log(process.version)'
if ! id wolfmon >/dev/null 2>&1; then
  useradd --system --user-group --home-dir "$root" --no-create-home --shell /usr/sbin/nologin wolfmon
fi
install -d -m 755 "$root" "$root/node/bin" "$root/src"
install -d -m 700 -o wolfmon -g wolfmon "$root/data"
if [[ -d data ]]; then
  for file in wolfmon.db wolfmon.db-wal wolfmon.db-shm wolfmon-live-secrets.json; do
    [[ ! -e "$root/data/$file" ]] || { echo "Zieldatei existiert: $file" >&2; exit 1; }
  done
fi
if systemctl is-active --quiet wolfmon; then systemctl stop wolfmon; fi
install -m 755 bin/node "$root/node/bin/node"
install -m 644 package.json "$root/package.json"
chmod -R u=rwX,go=rX src/server dist
cp -R src/server "$root/src/"
cp -R dist "$root/"
if [[ -d data ]]; then
  install -o wolfmon -g wolfmon -m 600 data/wolfmon.db data/wolfmon-live-secrets.json "$root/data/"
  cmp data/wolfmon.db "$root/data/wolfmon.db"
  cmp data/wolfmon-live-secrets.json "$root/data/wolfmon-live-secrets.json"
fi
install -m 644 deploy/udm/wolfmon.service /etc/systemd/system/wolfmon.service
systemctl daemon-reload
systemctl enable --now wolfmon
systemctl is-active wolfmon
REMOTE
