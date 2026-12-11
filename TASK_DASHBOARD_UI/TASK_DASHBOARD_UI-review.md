# Review des Dashboard-UI-Plans

Prüfstand ist `f076a0e` mit Arbeitskopie. Der Produktdiff entfernt zwei Konsolenausgaben und eine Leerzeile in `DashboardContent`. Daneben existiert eine unabhängige Dokumentationsänderung. Die folgenden Befunde betreffen die geplante Umsetzung. Die Gegenbeispiele beruhen auf statischer Prüfung. Es gab keinen UI-Test, keinen Datenbankzugriff und keinen Branchwechsel.

### 1 · major · Telegram kann eine bestehende Sitzung beim erneuten Verbinden verlieren

**Fundstelle.** Spec §6.2/§6.5, Plan Task 3, `src/components/dashboard/TelegramIntegrationPanel.tsx` (`telegramConnected`, `requestCode`), `src/app/api/telegram-user/request-code/route.ts` (`POST`, `onConflictDoUpdate`).

**Gegenbeispiel.** Ein bereits verbundener Nutzer öffnet den Telegram-Deep-Link. Während die Statusantwort aussteht, ergibt der geplante Ausdruck `null === true` den Wert `false`. Sobald die Nutzer-ID vorliegt, bietet das Panel die Codeanforderung an. Wird sie erfolgreich ausgelöst, setzt der vorhandene Handler bei derselben Nutzer-ID `encryptedSession` auf `null` und den Status auf `awaiting_code`. Auch ein fehlgeschlagener Statusabruf ist kein Nachweis, dass eine neue Anmeldung angebracht ist.

**Korrektur.** Laden, Abruffehler, bestätigt getrennt und verbunden unterscheiden. Das Anmeldeformular nur bei bestätigt getrennter Sitzung freigeben. Für Abruffehler eine übersetzte Wiederholungsmöglichkeit vorsehen und AC4 entsprechend präzisieren.

**Verifikation.** Die Freigabeentscheidung mit verzögertem Erfolg, HTTP-Fehler, Netzwerkfehler und explizitem `connected: false` testen. Nur der letzte Fall darf die Codeanforderung freigeben. Gemockte Antworten genügen.

### 2 · major · Ein HTTP-Fehler lässt das Telegram-Badge dauerhaft im Ladezustand

**Fundstelle.** Spec AC4 und §9, Plan Task 3 Schritt 1, `src/app/dashboard/page.tsx:979` (Statuseffekt in `DashboardContent`).

**Gegenbeispiel.** Bei HTTP 503 erfüllt sich das Fetch-Promise regulär. `if (!res.ok || cancelled) return` beendet den Effekt vor dem Setter. Nach dem Wechsel des Anfangswerts von `false` auf `null` bleibt das Badge bis zum nächsten Abruf leer. Der in §9 angeführte Catch-Zweig greift nur bei einer Ausnahme.

**Korrektur.** Abbruch und HTTP-Fehler getrennt behandeln. Jeder beendete, weiterhin gültige Abruf muss den Ladezustand verlassen. Für HTTP- und Netzwerkfehler dieselbe explizite Fehlerdarstellung festlegen.

**Verifikation.** Den Effekt mit aufgelöstem HTTP 503, abgewiesenem Promise und nach Abbruch eintreffendem Erfolg prüfen. Die ersten beiden müssen den Fehlerzustand liefern, der letzte darf den aktuellen Zustand nicht überschreiben.

### 3 · major · URL und aktive Ansicht können auseinanderlaufen

**Fundstelle.** Spec §6.2/AC8, Plan Task 3 Schritt 1, `src/app/dashboard/page.tsx` (`DashboardContent`, geplantes `setView`).

**Gegenbeispiel.** Bei einer clientseitigen Navigation von `/dashboard?view=live` nach `/dashboard?view=telegram` innerhalb derselben Page bleibt der einmalig initialisierte React-State auf Live. Auch die umgekehrte Synchronisierung ist fragil. Der Plan übergibt `window.history.state` an `replaceState`. Der lokal vorliegende App-Router überspringt bei einem mit `__NA` markierten State die Aktualisierung seiner URL-Abonnenten. So können Adressleiste und `useSearchParams` nach einem Menüklick verschiedene Werte liefern. Die installierte Next-Version ist 14.2.15, das Lockfile nennt 14.2.35.

**Korrektur.** Die Ansicht bei jedem Render aus den aktuellen Suchparametern ableiten. Für die Auswahl einen vom gesperrten Router unterstützten Replace-Aufruf verwenden, der die Abonnenten aktualisiert und weitere Parameter sowie das Fragment erhält. Den vorhandenen OAuth-Fehlerparameter dabei einmalig konsumieren, da der Effekt bei jeder Änderung von `searchParams` erneut einen Alert auslösen kann.

**Verifikation.** Mit einem Router-Double einen Parameterwechsel ohne Remount sowie die Auswahl aus `?lang=de&view=live#abschnitt` prüfen. Ansicht, Untertitel, aktiver Menüeintrag und URL müssen übereinstimmen. Zwei Menüwechsel nach einem fehlgeschlagenen OAuth-Rücksprung dürfen nur einen Fehlerdialog ergeben. Die Router-Semantik gegen die Lockfile-Version prüfen.

### 4 · major · Ein Ansichtswechsel unterbricht die Telegram-Codeeingabe

**Fundstelle.** Spec §6.5/AC6, Plan Task 3 Schritt 3, `src/components/dashboard/TelegramIntegrationPanel.tsx:31` (`phoneNumber`, `codeSent`, `requestCode`, `verifyCode`).

**Gegenbeispiel.** Code anfordern, während der Zustellung Live wählen und nach Telegram zurückkehren. Die bedingte Einbindung zerstört das Panel. Beim erneuten Mount ist `codeSent` wieder `false`. Obwohl schon ein Code zugestellt wurde, ist dessen Eingabefeld unerreichbar. Eine erneute Anforderung überschreibt den gespeicherten `phoneCodeHash`.

**Korrektur.** Den angefangenen Dialog für die Lebensdauer des Dashboards erhalten, etwa durch ein nach dem ersten Aufruf gemountetes, außerhalb der Telegram-Ansicht verborgenes Panel. AC6 auf Sichtbarkeit und Bedienbarkeit beziehen. Telefonnummer und Code ausschließlich im flüchtigen Zustand halten.

**Verifikation.** Einen erfolgreichen Versand simulieren und zwischen Ansichten wechseln. Nach der Rückkehr muss die Verifikation mit dem ersten Code möglich sein. Die Anzahl der Versandaufrufe muss eins bleiben.

### 5 · major · Der Instagram-Haken kann nach einem fehlgeschlagenen OAuth-Rücksprung erneut erscheinen

**Fundstelle.** Spec R3/R4 und §6.2, Plan Task 3, `src/app/dashboard/page.tsx:1028` (OAuth-Effekt in `DashboardContent`).

**Gegenbeispiel.** Bei gespeichertem `instagramConnected=true` führt ein Rücksprung mit `?instagramConnected=false` zunächst zum negativen React-State. Ein späterer Aufruf von `/dashboard` liest erneut das alte `true`. Darüber hinaus genügt ein vom Nutzer gesetzter Erfolgsparameter für einen dauerhaften Haken. Der Indikator belegt damit keine tatsächlich bestehende Verbindung. Das betrifft die Anzeige, eine Umgehung serverseitiger Berechtigungen ist daraus nicht ableitbar.

**Korrektur.** Innerhalb des gesetzten Scopes den Cache an die angemeldete Nutzer-ID binden, beide Callback-Ergebnisse konsistent verarbeiten und verbrauchte Parameter entfernen. R3/R4 ausdrücklich auf den lokal zuletzt bekannten Verbindungsstand begrenzen. Falls ein verlässlicher Ist-Status gefordert bleibt, muss die Spezifikation dafür eine authentifizierte Statusquelle zulassen.

**Verifikation.** Mit einem Speicher-Double Erfolg, Fehlschlag, erneuten Aufruf ohne Parameter und Wechsel der Nutzer-ID prüfen. Weder ein widersprochener noch ein fremder Erfolgswert darf den Haken setzen.

### 6 · major · Die verschobene Simulationsschaltfläche verletzt die Übersetzungsanforderung

**Fundstelle.** Spec R7/AC10, Plan Task 2 und Task 3 Schritt 3, `src/app/dashboard/page.tsx:1751` (`simulatingWebhook`).

**Gegenbeispiel.** Bei deutscher Sprache und aktivem Testmodus erscheinen in der neuen Instagram-Ansicht durch das verlangte unveränderte JSX „Simulate Review DM“ und während der Anfrage „Creating test DM...“. Der Paritätstest liest nur die Kataloge und kann in allen sechs Sprachen grün sein.

**Korrektur.** Beide Buttonzustände in Task 2 als Pflichtschlüssel in allen sechs Katalogen ergänzen und in Task 3 über `t` beziehen.

**Verifikation.** Für beide Zustände die Schlüsselverwendung am Button prüfen und die Existenz nichtleerer Übersetzungen in jedem Katalog explizit testen. Den Paritätstest zusätzlich ausführen.

### 7 · minor · Mobile Tastaturnavigation erreicht das Menü erst nach dem Formular

**Fundstelle.** Spec §6.3, Plan Task 3 Schritt 3, `src/app/dashboard/page.tsx` (geplanter Wrapper um `main` und `aside`).

**Gegenbeispiel.** Auf einer schmalen Anzeige steht das Menü dank `flex-col-reverse` oberhalb des Craft-Editors. Im DOM folgen seine Buttons erst nach sämtlichen Editorfeldern. Wer vom Header mit Tab zur ersten sichtbaren Menüoption wechseln möchte, muss den gesamten Editor durchlaufen.

**Korrektur.** Die Navigation vor dem Hauptinhalt in den DOM setzen und ihre rechte Desktopposition per responsivem Grid oder Flex-Reihenfolge festlegen.

**Verifikation.** Die DOM-Reihenfolge statisch prüfen. Die vorgesehene manuelle Mobilabnahme um den Tab-Schritt vom Header zur Navigation ergänzen.

### 8 · minor · Der Feature-Commit würde fremde Änderungen mit zurückrollen

**Fundstelle.** Plan Task 2 Schritt 4, Task 3 Schritt 5 und Task 4 Schritt 2, `src/app/dashboard/page.tsx:2747` (`DashboardContent`, bestehender Diff) und `src/messages/*.json`.

**Gegenbeispiel.** Der Plan nimmt die bereits vorliegenden entfernten Persona-Logs ausdrücklich in den Feature-Commit auf. Ein späteres Revert stellt damit auch die Ausgabe des vollständigen ausgewählten Persona-Objekts wieder her. Beim pauschalen Staging aller Sprachdateien können zeitgleiche Änderungen anderer Sitzungen mit in denselben Commit geraten. Die abschließende Dateistatistik unterscheidet solche Hunks nicht.

**Korrektur.** Vorherigen Arbeitsbaum- und Index-Diff als Vergleich heranziehen. Ausschließlich die eigenen Hunks stagen und den tatsächlichen Index-Diff vor dem Commit prüfen. Bei überlappenden Änderungen den fremden Hunk separat belassen.

**Verifikation.** Im Feature-Patch dürfen weder die beiden Loglöschungen noch unabhängige Übersetzungsänderungen vorkommen. Den Verbleib der ursprünglichen Änderungen im Arbeitsbaum gesondert vergleichen.

**Urteil: request changes**
