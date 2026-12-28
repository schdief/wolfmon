# Wolfmon auf der UniFi Dream Machine

Voraussetzungen: Debian auf ARM64, systemd, beschreibbares `/data`, `curl`, `tar`, `xz`, `sha256sum` und ein SSH-Zugang mit Root-Rechten. Den SSH-Hostschlüssel vorab prüfen und in `known_hosts` hinterlegen. Auf dem Mac werden Node.js 22, npm, Bash, SSH und für die Migration `lsof` benötigt.

## Installation vom Mac

Im Projektverzeichnis `UDM_HOST` auf das SSH-Ziel (`Benutzer@Host` oder SSH-Alias) und optional `SSH_KEY` auf den privaten Schlüsselpfad setzen. Alternativ `--host` und `--ssh-key` verwenden. Schlüssel und Zugangsdaten nicht ins Repository kopieren.

```sh
npm ci
npm test && npm run check && npm run build
```

**Einmalige Live-Migration:** Den Mac-Collector mit Strg+C oder SIGTERM beenden. Prüfen, dass `lsof -nP -iTCP:8787 -sTCP:LISTEN` keinen lokalen Listener mehr zeigt. Anschließend:

```sh
deploy/udm/deploy-udm.sh --migrate-data
```

Das Skript prüft, dass die lokale Datenbank geschlossen ist, führt einen WAL-Checkpoint aus und überträgt `data/wolfmon.db` und `data/wolfmon-live-secrets.json` per SSH. Die Zieldateien gehören `wolfmon` und haben Modus `0600`. Vorhandene Live-Daten oder eine `.env` am Ziel verhindern die Migration. Die Mac-Dateien bleiben als Sicherung erhalten. Den Mac-Collector **nicht parallel starten**.

**Neuinstallation ohne Daten oder Update:** `deploy/udm/deploy-udm.sh` ohne `--migrate-data` ausführen. Vorhandene Daten bleiben erhalten. Ohne gespeicherte Zugangsdaten oder lokale `/data/wolfmon/.env` startet der Demo-Modus. Für Updates zuvor erneut lokal bauen.

Die UDM lädt das aktuelle offizielle Node.js 22 für Linux ARM64, prüft das Archiv gegen `SHASUMS256.txt` und installiert nur das Binary in `/data/wolfmon/node/bin/`. Keine Systempakete, kein npm und keine `node_modules` auf der UDM. Der Dienst läuft mit `MemoryHigh=128M`, `MemoryMax=192M` und einem V8-Old-Space-Limit von 128 MiB. Bei großen Zeiträumen Speicher und freien Platz beobachten.

## Betrieb

Auf der UDM:

```sh
systemctl status wolfmon --no-pager
systemctl show wolfmon -p MemoryCurrent -p MemoryPeak -p NRestarts
journalctl -u wolfmon -n 20 --no-pager
df -h /data
```

Im vertrauenswürdigen LAN `http://<UDM-Adresse>:8787/api/status` prüfen: `live`, `collector.status` gleich `ok` und eine neue `latestSampleAt` nach dem Umzug. HTTP bietet keine Verschlüsselung; Port nicht ins Internet freigeben. Für iOS-Installation und Zugangsdaten im Netzwerk vertrauenswürdiges HTTPS konfigurieren. Das Skript ändert weder UniFi-Dienste noch Firewall-Regeln.

Nach Firmware-Updates Benutzer, Unit und Autostart prüfen, bei Bedarf ohne Migration neu installieren. Daten regelmäßig geschützt sichern (SQLite-Backup oder nach Dienststopp). Für einen Rückwechsel zuerst `systemctl disable --now wolfmon` auf der UDM ausführen und vor dem lokalen Start die neueren Messwerte sichern und übernehmen.
