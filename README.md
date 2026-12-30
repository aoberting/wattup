# Wattup

<img src="assets/logo.png" alt="Logo: Wattup, EV Stats" width="240">

Statisches Dashboard, das Messdaten aus Fahrten mit einem Elektroauto auswertet. Das Kennfeld zeigt Verbrauch, Reichweite, Leistung und Datendichte über Fahrgeschwindigkeit und Umgebungstemperatur.

**Stand: Phase 5.** Fahrzeug-Check, Vergleich zweier Zeiträume, Import von Messreihen und Fahrtmittelwerten, Kennfeld aus Messung und Modell, Verbrauchsprognose, Erkenntnis, Fahrzeugvarianten, Diagramme, Fahrtenliste, Zeitraumfilter und Export.

## Starten

Lokal, im Ordner mit `index.html`:

```
python3 -m http.server 8000
```

Dann `http://localhost:8000` öffnen. Per Doppelklick geöffnet lädt der Browser die Startdaten nicht.

Auf GitHub Pages: alle Dateien ins Repository legen und unter Settings > Pages den Branch und den Ordner `/ (root)` wählen.

## Datenformat

| Spalte | Pflicht | Bedeutung |
|---|---|---|
| `fahrt_id` | nein | Fehlt sie, beginnt nach 10 min Pause eine neue Fahrt |
| `zeitstempel` | ja | ISO 8601 oder `TT.MM.JJJJ HH:MM:SS` |
| `geschwindigkeit_kmh` | ja | Fahrgeschwindigkeit |
| `aussentemperatur_c` | ja | Umgebungstemperatur |
| `leistung_kw` | ja | Batterieleistung, Rekuperation negativ |
| `soc_prozent` | nein | Ladestand |

- Trennzeichen Komma, Semikolon oder Tab, Dezimalpunkt oder Dezimalkomma.
- Gängige deutsche und englische Spaltennamen werden erkannt. Steht eine der Einheiten mph, m/s, °F oder W im Spaltennamen, wird umgerechnet.
- Mehrere gleichzeitig gewählte Dateien werden zusammengeführt. Ein Import ersetzt die angezeigten Daten.
- Zeilen mit unlesbaren Werten werden übersprungen und gezählt. Das gilt auch außerhalb von 0 bis 300 km/h, −50 bis 60 °C und −600 bis 1000 kW.

### Eine Zeile je Fahrt

Exporte mit Mittelwerten je Fahrt werden ebenfalls erkannt, zum Beispiel mit den Spalten `Arrival time`, `Driving time (minutes)`, `Average speed (km/h)`, `Distance (km)` und `Avg. consumption (kWh/100 km)`.

- Statt der Ankunftszeit genügt eine Spalte `datum` ohne Uhrzeit. Überschneidungen lassen sich dann nicht prüfen, und gleiche Zeilen gelten nicht als doppelt.
- `aussentemperatur_c` ist ergänzbar. Fahrten ohne Temperatur fehlen in Kennfeld und Modell, zählen aber in den übrigen Auswertungen.
- Steht in `temperatur_quelle` „Wetterdaten“, weist die Seite darauf hin und kennzeichnet Fahrten über 50 km als Näherung (≈).
- Das Kennfeld zeigt dann ganze Fahrten nach mittlerem Tempo, nicht den Verbrauch bei konstantem Tempo. Dasselbe gilt für Modell und Prognose.
- Geprüft wird, ob Strecke, Tempo und Fahrzeit zusammenpassen, ob sich Fahrten überschneiden und ob der Verbrauch ungewöhnlich ist (unter 5 oder über 60 kWh/100 km).

## Rechenregeln

- Ein Messwert gilt bis zum nächsten Messwert derselben Fahrt. Lücken über 120 s zählen nicht.
- Verbrauch = Summe Energie / Summe Strecke × 100, nie der Mittelwert einzelner Verbräuche.
- Raster 10 km/h × 5 °C ab 10 km/h. Die Kennzahlen enthalten auch Standzeiten.
- Ein Feld zeigt erst ab 3 min und 1 km eine Zahl.

## Modell

```
P = c0 + c1·v + c2·v³·ρ(T) + c3·max(0, 20−T) + c4·max(0, T−22)
```

Grundlast, Rollwiderstand, Luftwiderstand, Heizen und Kühlen. Angepasst nach der Methode der kleinsten Quadrate, gewichtet nach Dauer, alle Koeffizienten ≥ 0.

- Mindestens 5 Geschwindigkeitsbereiche, 3 Temperaturbereiche und 200 Messpunkte. Ein Bereich zählt ab 3 min und 1 km. Sonst bleibt das Modell mit Begründung ausgeblendet.
- Hochgerechnete Felder erscheinen als Rahmen, gedeckte als Fläche.
- Die Abweichung ist der mittlere Betrag der Differenz je gedecktem Feld, gewichtet nach Dauer.

## Auswertung

- **Zeitraum:** gilt für alle Karten, auch für Modell und Prognose. Eine Fahrt zählt zu dem Tag, an dem sie beginnt. „Letzte 30 Tage“ zählt ab der letzten Fahrt in den Daten.
- **Temperaturbänder:** kalt unter 10 °C, mild 10 bis unter 20 °C, warm ab 20 °C.
- **Fahrtenliste:** ein Klick markiert die Felder, die eine Fahrt im Kennfeld berührt.
- **Export:** eine Zeile je Feld mit Messung und Modell, Semikolon und Dezimalkomma für deutsches Excel.

## Fahrzeugvarianten

Über „Variante hinzufügen“ lassen sich Fahrzeuge mit Bezeichnung und nutzbarer Batteriekapazität anlegen. Die Kapazität bestimmt die Reichweite, der Verbrauch kommt aus den geladenen Fahrten. Varianten werden nur im eigenen Browser gespeichert.

## Fahrzeug-Check

Prüft, ob die Batterie der gewählten Variante für die geladenen Fahrten reicht.

- Nutzbare Energie = Kapazität × (Ladestand bei Abfahrt − Reserve bei Ankunft). Beides ist einstellbar.
- Bewertet werden Einzelfahrten und Fahrtage mit einer Ladung je Tag. Ladevorgänge stehen nicht in den Daten.
- Die Leistung wird mit der optional eingetragenen Maximalleistung verglichen. Fahrtmittelwerte enthalten keine Spitzen und erlauben deshalb kein Urteil über Beschleunigung oder Steigungen.

## Zeiträume vergleichen

Sommer (Juni bis August) gegen Winter (Dezember bis Februar) oder zwei eigene Zeiträume. Die Kernzahl vergleicht bei gleichem Tempo: je Geschwindigkeitsbereich, gewichtet mit der gemeinsamen Strecke. So verfälschen mehr Autobahnfahrten in einem der Zeiträume das Ergebnis nicht.

## Fahrzeugvergleich

`vergleich.html` stellt zwei Fahrzeuge gegenüber. Fahrzeug 1 startet mit `data/fahrten.csv`, Fahrzeug 2 lädst du über „CSV laden“. Beide Dateien lassen sich ersetzen.

- Verglichen wird je Feld aus Tempo und Temperatur, und nur dort, wo beide Fahrzeuge genug Daten haben (3 min und 1 km). Jedes Feld zählt mit der Strecke beider Fahrzeuge.
- So verfälschen mehr Winterfahrten oder mehr Autobahn bei einem der Fahrzeuge das Ergebnis nicht. Streckenprofil, Zuladung, Reifen und Fahrweise bleiben unberücksichtigt.
- Zusätzlich getrennt nach Fahrten unter 10 km, 10 bis unter 50 km und ab 50 km, weil kurze Fahrten je Kilometer mehr verbrauchen.
- Unter 3 gemeinsamen Feldern nennt die Seite kein Ergebnis.
- Bezeichnung und Batteriekapazität werden im eigenen Browser gespeichert, Fahrten nicht.

## Daten und Datenschutz

`data/fahrten.csv` enthält 687 echte Fahrten eines Elektroautos als Beispieldaten, eine Zeile je Fahrt. Sie erscheinen beim Öffnen der Seite, bis eine eigene CSV geladen wird.

- Uhrzeiten sind entfernt, Fahrten eines Tages nach Strecke sortiert und Temperaturen auf ganze Grad gerundet.
- Quelle der Temperaturen: Deutscher Wetterdienst, je Fahrt gemittelt und gerundet. Sie stammen nicht aus dem Fahrzeug.
- Fahrten, deren `fahrt_id` mit `DEMO-` beginnt, kennzeichnet die Seite als simuliert.

Eine GitHub-Pages-Seite ist in der Regel öffentlich. Lege keine GPS-Positionen, Kennzeichen oder Fahrgestellnummern in `data/` ab. Dateien, die du über „CSV laden“ öffnest, bleiben im Browser.

## Schrift

Figtree, SIL Open Font License, siehe `assets/fonts/LICENSE-Figtree.txt`.
