# Radlers Spion & Imposter

Partyspiel für vor Ort mit 3–20 Personen: Alle sitzen zusammen und jeder hat sein eigenes Handy. Alle kennen den geheimen Begriff – bis auf den Spion bzw. Imposter.

- **🕵️ Spion (mit Fragen):** Reihum stellen sich die Spieler Fragen zum Begriff. Die App zeigt an, wer fragt. Wer gefragt wurde, fragt als Nächstes, Zurückfragen ist nicht erlaubt. Der Spion darf jederzeit raten (ein Versuch). Nach dem Timer wird über die Handys abgestimmt.
- **🎭 Imposter (mit Begriffen):** Reihum nennt jeder ein passendes Wort. Die App lost aus, wer anfängt, und zeigt die Reihenfolge an. Der Imposter sieht nur die Kategorie oder gar nichts. Nach den Wortrunden folgen die Diskussion und die Abstimmung.
- **Abstimmung:** Bei Gleichstand gibt es eine Stichwahl. Wird ein Unschuldiger gewählt, gewinnt der Spion/Imposter. Wird er entlarvt, darf er noch den Begriff raten und gewinnt bei einem Treffer trotzdem. Bei mehreren Spionen wird so lange abgestimmt, bis alle entlarvt sind.
- **Geheime Karte:** Sie ist verdeckt und nur durch Gedrückthalten sichtbar, damit die Nachbarn nicht mitlesen.

Design, Lobby, QR-Beitritt, Bier-Icons und Wiederverbinden sind aus **Radlers Dito** übernommen.

## Technik

- **Server:** Node.js, Express und Socket.IO. Es ist ein einziger Dienst, der auch das Frontend ausliefert.
- **Der Server ist die einzige Quelle der Wahrheit:** Rollen, Begriff, Reihenfolge und Abstimmung werden nur dort festgelegt. Jedes Handy bekommt nur seine eigene Karte.
- **Speicher:** Räume liegen im Arbeitsspeicher. Eigene Kategorien liegen in `data/eigene-kategorien.json` auf dem Server.

```
server.js            Spiellogik + Webserver
kategorien.json      Standardkategorien (10 Stück, je ~35 Begriffe)
public/index.html    komplettes Frontend (HTML/CSS/JS)
data/                eigene Kategorien (wird automatisch angelegt, nicht im Git)
```

## Einstellungen in der Lobby (Spielleiter)

| Einstellung | Bedeutung |
|---|---|
| Variante | Spion oder Imposter |
| Anzahl Spione/Imposter | Auto: 1 bis 6 Spieler, 2 ab 7 Spielern, 3 ab 13 Spielern. Manuell änderbar, höchstens knapp unter der Hälfte der Spieler |
| Timer Fragerunde (Spion) | aus, oder 1–15 min, danach automatische Abstimmung. Standard 8 min |
| Wortrunden (Imposter) | 1–5 Runden vor der Abstimmung |
| Timer Diskussion (Imposter) | aus, oder 1–15 min nach den Wortrunden |
| Imposter sieht | die Kategorie oder gar nichts |
| Spielleiter | spielt mit, oder leitet nur und sieht dann verdeckt die Lösung |
| Kategorien | mehrere auswählbar. Ein Begriff kommt in einer Sitzung nicht doppelt |

Es gibt keinen Punktestand, das Ergebnis zeigt nur, wer die Runde gewonnen hat.

## Kategorien

- **Standard:** in `kategorien.json` bearbeiten (`id`, `name`, `begriffe`).
- **Eigene:** In der Lobby über **★ Eigene …** erstellen, bearbeiten und löschen. Sie werden auf dem Server gespeichert.
- **Achtung bei Render Free:** Dort gehen Dateien bei jedem Neustart oder Deploy verloren. Eigene Kategorien, die bleiben sollen, trägst du deshalb zusätzlich in `kategorien.json` ein. Alternativ hängst du eine Render Disk an (kostenpflichtig) und setzt `DATA_DIR` auf deren Pfad. Lokal oder auf einem eigenen Rechner (z. B. einem Raspberry Pi) bleibt alles erhalten.

## Umgebungsvariablen

| Variable    | Pflicht | Bedeutung |
|-------------|---------|-----------|
| `HOST_PIN`  | ja      | Spielleiter-PIN zum Erstellen von Spielen |
| `PORT`      | –       | Standard 3000, setzt Render automatisch |
| `MAX_ROOMS` | –       | maximale Anzahl gleichzeitiger Räume (Standard 20) |
| `DATA_DIR`  | –       | Ordner für eigene Kategorien (Standard `./data`) |
| `HUB_URL`   | –       | wird nicht mehr verwendet: Der 🏠-Knopf zeigt fest auf https://radlertrinker.github.io/Radlers-Bierkasten/ |

## Lokal starten

```bash
npm install
HOST_PIN=1234 npm start     # dann http://localhost:3000 öffnen
```

Im WLAN spielen: Den Rechner über seine IP aufrufen (z. B. `http://192.168.1.20:3000`). Der QR-Code nutzt automatisch diese Adresse.

## Auf Render veröffentlichen (wie Dito)

1. **New + → Web Service**, GitHub-Repo **Radlers-Spion-Imposter** auswählen.
2. Region Frankfurt, Branch `main`, Runtime Node, Build `npm install`, Start `npm start`, Instance Type **Free**.
3. Environment Variable `HOST_PIN` setzen.
4. Optional: Health Check Path `/healthz`.

## Testcheckliste

- [ ] Raum mit PIN erstellen, 3 weitere Handys per QR-Code beitreten.
- [ ] Karte ist verdeckt und nur beim Gedrückthalten sichtbar. Die Runde beginnt, sobald alle sie angeschaut haben.
- [ ] Spion: Nur die fragende Person sieht die Namensauswahl, Zurückfragen ist gesperrt. Der Timer läuft und startet am Ende die Abstimmung.
- [ ] Spion rät während der Fragerunde: Richtig → Spion gewinnt, falsch → Gruppe gewinnt.
- [ ] Imposter: Die Reihenfolge läuft durch alle Wortrunden, danach kommt die Diskussion mit Timer.
- [ ] Abstimmung: Gleichstand → Stichwahl. Unschuldiger gewählt → Spion/Imposter gewinnt. Entlarvt → darf raten.
- [ ] Spielleiter „leitet nur“: Er bekommt keine Rolle, sieht verdeckt Begriff und Spion und stimmt nicht ab.
- [ ] Eigene Kategorie anlegen: Sie ist nach einem Server-Neustart noch da (lokal).
- [ ] Reconnect: Handy sperren oder WLAN wechseln, danach ist man wieder im Spiel.
