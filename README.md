# Wolfmon

Wolfmon archiviert die Werte einer Wolf-Wärmepumpe aus Wolf Smartset lokal in SQLite und zeigt Stromverbrauch, Wärmemenge, JAZ und Stromkosten in einer iPhone-optimierten Web-App. Das responsive PWA-Frontend läuft auch auf iPad und Desktop. Es gibt einen Demo-Modus mit 60 Tagen Beispieldaten und einen Live-Modus mit den eigenen Smartset-Zugangsdaten.

## Schnellstart auf dem Mac

Voraussetzung ist Node.js 22.5 oder neuer (eingebaute SQLite-Unterstützung).

```sh
npm install
npm run build
npm start
```

Öffne anschließend <http://localhost:8787>. Ohne Wolf-Zugangsdaten startet automatisch der Demo-Modus. Er erzeugt eine separate `data/wolfmon-demo.db` mit realistischen 5-Minuten-Messpunkten über 60 Tage; der Live-Collector fragt alle 60 Sekunden ab.

Für die Entwicklung laufen Server und Vite-Frontend in zwei Terminals:

```sh
npm start
npm run dev
```

Vite öffnet das Frontend unter <http://localhost:5173> und leitet `/api` an den lokalen Server weiter.

## Wolf Smartset Live-Modus

```sh
cp .env.example .env
```

Alternativ zu `.env` können Benutzername, Passwort, Fachmann-PIN und optionale System-ID im Einstellungen-Tab unter „Wolf Smartset Live-Verbindung“ eingegeben werden. Die Zugangsdaten werden erst nach erfolgreichem Test lokal in `data/wolfmon-live-secrets.json` mit Dateirechten `0600` gespeichert; die Datei ist gitignoriert und die API gibt Passwörter/PINs nie zurück. Ohne System-ID wird Auto-Discovery verwendet. Der Live-POST ist auf localhost oder HTTPS begrenzt; Zugangsdaten nicht über unverschlüsseltes HTTP im WLAN senden.

Die `.env`-Konfiguration wird weiterhin unterstützt. `WOLF_SYSTEM_ID` ist optional; ohne Angabe wird das erste in Smartset verfügbare System gewählt. Beispiel:

```dotenv
WOLF_DEMO=0
WOLF_USERNAME=deine-anmeldeadresse
WOLF_PASSWORD=dein-passwort
WOLF_EXPERT_PIN=1111
WOLF_EXPERT_ENABLED=1
WOLF_SYSTEM_ID=12345
PORT=8787
HOST=0.0.0.0
```

Wolfmon verwendet OIDC Authorization Code mit PKCE, einen relativen IdentityServer-Callback, Cookie- und Redirect-Verfolgung sowie den Bearer-Token für `CreateSession2`. Deutsche Parameterlabels werden aus der Smartset-Lokalisierung geladen; falls einzelne Bundles oder der Fachmann-Login fehlschlagen, werden Diagnosehinweise erfasst und verfügbare Werte weitergelesen. Die Portal-Session wird mindestens minütlich erneuert. Fachmann-Login ist standardmäßig eingeschaltet. Parameter-Bundle-IDs werden aus den umschließenden Tab-Ansichten geerbt. Live-Bundles werden bei jedem Minutenabruf mit `GuiIdChanged: true` und `LastAccess: null` neu angefordert, damit die ISM-Schnittstelle nicht auf dem zuletzt aktiven Tab stehen bleibt. Reine Konfigurations-/Firmware-Bundles folgen beim ersten Abruf und danach alle 15 Minuten; neue Portal-Sitzungen lesen sie erneut. Die Einteilung erfolgt anhand der Parameter, nicht fester Bundle-IDs. Unbekannte/gemischte Bundles bleiben im Minutentakt; ohne erkannte Live-Bundles werden alle minütlich gelesen. Die Zugangsdaten-Maske erfasst Login, Anlagen-/Bundle-/Parameterdiagnose und startet nach erfolgreichem Abruf den Live-Collector. Niemals `.env`, `data/wolfmon-live-secrets.json`, SQLite-Dateien oder Portal-Tokens veröffentlichen.

Smartset schützt den Portalzugriff vor zu häufigen Anmeldungen und fehlerhaften Abrufen. Nach dem Ruhezustand versucht Wolfmon, eine abgelaufene Portal-Sitzung zunächst mit dem vorhandenen Token zu erneuern. Bei HTTP 429 erfolgt kein sofortiger Neuversuch. Nach Fehlern verlängert sich die Wartezeit exponentiell; ein erfolgreicher manueller Abruf startet wieder den Minutentakt. Die Fachmann-Anmeldung kann auf der Wolf-Seite IP-gebunden und dauerhaft sein. Erst im Demo-Modus testen und keine ungültigen System-IDs erzwingen.

## Kennzahlen

- Schnellauswahl für heute, 7 oder 30 Tage, Monat, Jahr und Gesamt sowie freie Von-/Bis-Daten.
- Wärmemenge aus den kumulativen Zählern „Energiemenge HZ“, „Energiemenge WW“ und „Energiemenge Kühl.“. Fehlen Zähler oder bleiben sie trotz Stromverbrauch unverändert, integriert Wolfmon ersatzweise eine Wärmeleistung (bevorzugt „Heizleistung“) und kennzeichnet das Verfahren. Bei unveränderten Zählern erfolgt die Aufteilung nach Betriebsart, ersatzweise Ventilstellung; Abtauen wird nicht zugeordnet. Fehlt die Betriebsart für einen Teil der Integration, bleibt die Aufteilung offen. Ohne integrierbare Wärmeleistung bleibt die JAZ offen.
- Stromverbrauch aus vorhandenen S0-Zählern; falls diese fehlen oder null liefern, Integration von „Leistungsaufnahme (WP + EHZ)“. Lücken über fünf Minuten werden nicht hochgerechnet.
- Bei mehr als fünf Minuten zwischen Abrufen zeigt Wolfmon die Zeit ohne Messwerte über den Kennzahlen und markiert betroffene Diagrammintervalle rot. Die Zeit vor dem ersten Messwert zählt nicht. Integrierter Stromverbrauch und JAZ können unvollständig sein; Wärme- und Startzähler laufen in der Wärmepumpe weiter.
- JAZ wird als Wärmemenge / Stromverbrauch für den Gesamtzeitraum und je Diagramm-Intervall berechnet. Stromkosten verwenden den in den Einstellungen pflegbaren Preis (ct/kWh).
- Verdichterstarts kommen bevorzugt aus kumulativen Starts- und Betriebsstundenzählern (Reset-sicher); falls kein Starts-Zähler existiert, werden 0→>0-Flanken der Frequenz als Schätzung verwendet. Die Frequenz in Hz ist die momentane Drehzahl und nicht die Zahl der Starts. Die Übersicht zeigt Starts/Tag, mittlere Laufzeit pro Start und deren Intervallverlauf.
- Der Laufzeitverlauf nutzt bevorzugt Zeiten mit Verdichterfrequenz über null und berücksichtigt keine Messlücken über fünf Minuten. Ohne Frequenzwerte werden Betriebsstundenzähler-Deltas einschließlich Resets anteilig auf Intervalle verteilt; ihre zeitliche Verteilung ist geschätzt. Die Linie zeigt die Laufzeit geteilt durch die Starts des jeweiligen Intervalls, nicht die tatsächliche Dauer einzelner Starts.
- JAZ, Verbrauch, Kosten und Taktungs-Kennzahlen vergleichen mit dem direkt davorliegenden gleich langen Zeitraum. Ampeln erläutern ihre Schwellen; Live-Werte wie Vorlauf, Spreizung und Heizstab-Leistung tragen kontextabhängige Hinweise. Trends sind neutral, wenn kein Vorzeitraum vorhanden ist.
- Das editierbare Gebäudeprofil wird in SQLite gespeichert. Die Voreinstellung ist ein anonymes KfW-55-Profil (Baujahr 2023, 193,7 m², FBH 35/28 °C, 6.926 kWh/a Heizwärme, 3.777 kWh/a Warmwasser, 3.606 kWh/a WP-Strom, DIN-JAZ 3,31 und Praxisziel 4,2); in den Einstellungen lässt es sich ändern oder zurücksetzen.
- Das Wärme-Soll verteilt den Heizanteil mit monatlichen deutschen Gradtaggewichten (VDI-2067-orientiert) über die Kalendertage und Warmwasser gleichmäßig über das Jahr, einschließlich Schaltjahren. Da der Nachweis keine WP-Strom-Aufteilung für Heizung und Warmwasser enthält, wird der WP-Jahresstrom proportional zur saisonalen Wärme-Sollverteilung angesetzt. Der Energieausweis-Referenzwert von 22,1 kWh/(m²·a) enthält Hilfsenergie und wird nicht als reiner WP-Strom ausgewiesen.
- Die KfW-Ampeln berücksichtigen saisonalen Strom- und Wärmebedarf, DIN-/Praxis-JAZ (bei Frost abgesenkt), FBH-Taktung, Vorlauf, Spreizung und den Bivalenzpunkt. Ohne separaten Heizstab-Messwert bleibt dessen Ampel neutral; die zusammengefasste WP+EHZ-Leistung wird nicht als Heizstabverbrauch ausgegeben.
- Die Spreizungsbewertung verwendet den zuletzt bekannten Sollwert WP010, sonst 5 K. Kleine Spreizung kann bei Teillast oder hohem Durchfluss normal sein; sehr große Spreizung weist auf möglicherweise zu geringen Durchfluss hin. Während Warmwasserbereitung und Abtauen bleibt die Bewertung neutral.
- „Heizkurve & Wetter“ liest die Wolf-Kurvenparameter aus den gespeicherten Anlagenwerten, stellt theoretische Kurve, 35 °C FBH-Auslegung und aktive Heiz-Messpunkte gegenüber und gibt nur vorsichtige, lesende Hinweise. Für belastbare Hinweise müssen mindestens eine Stunde Messzeit und fünf Grad Außentemperaturspanne vorliegen.
- Die grün gestrichelte Ist-Kurve zeigt Mittelwerte je Grad Außentemperatur. Antippen zeigt Anzahl und Vorlaufspanne; ein orangefarbener Punkt enthält mindestens eine Messung bei Sonneneinstrahlung ab 150 W/m².
- Das Statusfeld zeigt die aktuelle Betriebsart und positive Sub-Störcodes. Die Abtauzahl zählt beobachtete Übergänge in Betriebsart 6 im gewählten Zeitraum; eine schon laufende Abtauung zählt nicht erneut. Beim Abtauen, bei Warmwasser und beim Antilegionellenbetrieb entfällt die FBH-Bewertung von Vorlauf und Spreizung.
- CHA-07 (Wolf 3066072, Ausgaben 202302 und 202607): Beim Abtauen gelten 27 l/min Mindestdurchfluss, im Heizbetrieb 20 l/min Nennwert bei 5 K und 10 l/min Prüfschwelle. Die grüne Heizgrenze von 16 l/min und das grüne Druckband 1,5–2,3 bar sind Orientierungswerte der App, keine KfW-Vorgaben. WP011 und WP020 werden nur mit den jeweiligen Werkswerten verglichen; Wolfmon ändert keine Anlagenparameter.
- Open-Meteo ist optional und ohne Schlüssel: in den Einstellungen einen Ort/PLZ (Geocoding) oder Koordinaten speichern. Der Standort bleibt in SQLite; bei aktiviertem Wetterabgleich werden Koordinaten für Stundenwerte zu Temperatur, Solarstrahlung, Sonne und Wind an Open-Meteo übertragen und die Antworten lokal gecacht. Der Vergleich umfasst nur UTC-Stunden mit Wolf-Außentemperaturmessung; die Anzahl gemeinsamer Stunden wird angezeigt. „Standort löschen“ deaktiviert den Abruf. Im Demo-Modus werden Wetter und Kurvenpunkte synthetisch erzeugt.
- Live speichert Wolfmon jeden Wert- oder Statuswechsel in SQLite (Change-Only). Unveränderte Leistung und Verdichterfrequenz werden spätestens beim ersten Abruf nach vier Minuten erneut gespeichert, andere Werte nach 60 Minuten. Das Abrufprotokoll unterscheidet unveränderte Werte von Ausfällen. Die Auswertung berücksichtigt den letzten erfolgreichen Abruf vor einem Wechsel. Bestehende Messwerte bleiben erhalten.
- Die Einstellungen zeigen die Datenbankgröße inklusive WAL. Der CSV-Export enthält die gespeicherten Messpunkte, nicht für jede Minute eine Kopie aller unveränderten Werte. Die tatsächliche Speicherdauer hängt von der Änderungshäufigkeit ab.

SQLite-Dateien liegen standardmäßig unter `data/`. Der Demo-Modus verwendet ausdrücklich eine separate DB; zum Löschen der Beispieldaten Wolfmon anhalten und nur `data/wolfmon-demo.db*` entfernen.

## Status-Badge für andere Apps

`GET /api/badge` liefert eine kompakte Bewertung des heutigen Tages (im Hintergrund nach neuen Daten bzw. spätestens nach 30 Sekunden aktualisiert):

- `collector_issue`: nur im Live-Modus, wenn der letzte Abruf fehlschlug oder seit mehr als 5,5 Minuten keine Daten ankamen (bzw. noch keine vorliegen).
- `alert`: Störcode, Durchflussmangel oder mindestens eine rote Kennzahl.
- `ok`: sonst; gelbe Hinweise ändern den Zustand nicht.

Weitere Felder: `mode`, `headline`, `detail`, `operatingMode`, `latestSampleAt`, `powerKw`, `jaz`, `collectorStatus`, `collectorMessage`, `ongoingGapMinutes`, `badAlertCount`, `topAlert`.

## iPhone und iPad im WLAN

Auf dem Mac oder der UDM `HOST=0.0.0.0` setzen und im Safari des Geräts die Serveradresse öffnen. Für die Home-Bildschirm-Installation und den Offline-App-Shell benötigt iOS/iPadOS einen vertrauenswürdigen HTTPS-Endpunkt; HTTP im lokalen Netz reicht dafür nicht. Wolfmon kann direkt TLS terminieren, wenn ein für den Gerätenamen vertrauenswürdiges Zertifikat vorliegt:

```dotenv
HTTPS_CERT_FILE=/path/to/fullchain.pem
HTTPS_KEY_FILE=/path/to/private-key.pem
```

Alternativ TLS über einen lokalen Reverse-Proxy bereitstellen. In Safari „Teilen“ → „Zum Home-Bildschirm“ wählen. API-Antworten werden nicht offline zwischengespeichert; Messdaten bleiben auf dem Server.

## Raumklima & Heizbedarf

Im Live-Modus unter **Einstellungen** verbinden. Die Sensoren laufen unabhängig vom Wolf-Abruf. Im Demo-Modus erscheinen vier simulierte Räume. `GET /api/rooms?from=2026-01-01&to=2026-01-07` liefert letzte Werte und zeitgewichtete Mittel für den gewählten Zeitraum. SQLite speichert Änderungen und spätestens beim nächsten Bericht nach einer Stunde einen neuen Messpunkt. Unveränderte Berichte aktualisieren die letzte Empfangszeit. Werte gelten für Mittelwerte höchstens eine Stunde über den letzten Bericht hinaus.

- **Tado V3:** „Tado verbinden“, Link öffnen, Freigabe bei Tado erteilen und in Wolfmon „Anmeldung bestätigen“. Das Passwort bleibt bei Tado. Das erste Zuhause und dessen Heizzonen werden verwendet. Standard: alle 20 Minuten eine Sammelabfrage, Zonen täglich oder über „Räume synchronisieren“. Bei zwei oder weniger Restabrufen oder HTTP 429 pausiert Wolfmon. „Tado trennen“ löscht die lokalen Tokens; bereits erfasste Messwerte bleiben erhalten.
- **Shelly lokal:** URLs in den Einstellungen erstellen und sofort kopieren. Beim Gen1 H&T die erste URL als `report_url` eintragen; das Gerät ergänzt Temperatur, Feuchte und ID. Beim Plus/Gen3 die zweite URL als Aktion bei Temperatur- und Feuchteänderungen hinterlegen. Ohne Batterieanzeige den Parameter `batt` entfernen. Weitere Sender können `GET /api/sensors/shelly/push` oder JSON-POST mit `id`, `temp`, `hum`, optional `batt` und `room` verwenden. Schlüssel über `X-Wolfmon-Token` oder `token` übermitteln. Erneutes Erstellen ersetzt den Schlüssel.
- **Shelly Cloud v2 (optional):** Geräte-ID und Raum pro Zeile eintragen, Cloud-Host und Auth-Key ergänzen und speichern. Wolfmon prüft den Zugriff und fragt alle 15 Minuten ab. Host leeren und speichern deaktiviert die Cloud. Raumzuordnungen funktionieren auch ohne Cloud. BLU-Werte benötigen vom Gateway zugeordnete BTHome-Messgrößen.
- Der Heizkurvenhinweis vergleicht den wärmsten Sollraum (ohne Soll: Istwert) und Tado-Räume mit wenig Heizbedarf oder Übertemperatur bei mehr als acht Starts pro Tag. Das sind Anhaltspunkte, keine automatische Heizungssteuerung.

**Datenschutz:** Sensorzugänge liegen lokal in `data/wolfmon-sensor-secrets.json` (0600). Nicht veröffentlichen oder auf zwei aktiven Servern verwenden: Tado rotiert seine Refresh-Tokens. Die Konfiguration ist für gleichursprüngliche Anfragen über HTTPS, Loopback oder private IPv4-Adressen erreichbar. Nur in vertrauenswürdigen Netzen betreiben. LAN-HTTP verschlüsselt weder Schlüssel noch Raumdaten. Webhook-URLs wie Passwörter schützen und nicht in Zugriffsprotokollen speichern.

## UniFi Dream Machine (UDM)

Die [UDM-Anleitung](deploy/udm/README.md) beschreibt das Deployment vom Mac mit `deploy/udm/deploy-udm.sh` und die optionale Live-Migration per `--migrate-data`. Die UDM verwendet ein geprüftes Node.js-22-ARM64-Binary ohne npm-Pakete. Datenbank und Konfiguration verbleiben unter `/data/wolfmon/`.

## Tests und Build

```sh
npm test
npm run check
npm run build
```

Die Tests prüfen Energie- und JAZ-Berechnung, saisonale KfW-55-Sollwerte und Ampelgrenzen, Zähler-Resets, Integrationslücken, SQLite-Profilpersistenz, API/CSV, OIDC/PKCE-Redirects, Bearer-Sessionstart, deutsche Parameterlokalisierung, Fachmann-Login und 429-Fehlerbehandlung.
