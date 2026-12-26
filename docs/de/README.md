# ioBroker.pingwa

Das Wichtigste auf Deutsch. Die ganze Anleitung gibt es auf Englisch in der [README](../../README.md).

Mit dem Adapter bekommst du WhatsApp-Nachrichten von ioBroker, beantwortest Fragen per Taste und öffnest zum Beispiel das Tor direkt aus dem Chat. Die Nachrichten laufen über [pingwa](https://pingwa.dev/de), einen kleinen Dienst, den ich selbst betreibe. Er nutzt die offizielle WhatsApp-Business-API.

**Vorab der Haken:** Eine Nachricht an eine deutsche Nummer ist teuer. Kostenlos sind es in Deutschland deshalb nur **10 Nachrichten im Monat**, mit Pro etwa 130 für 9 $ im Monat. In Österreich und der Schweiz sind es kostenlos 30. Alle Preise: <https://pingwa.dev/de/pricing>. Der Adapter selbst kostet nichts.

**Du kommst von CallMeBot?** Ändere in deinen Skripten `whatsapp-cmb.0` zu `pingwa.0`. In Blockly tauschst du den Baustein.

WhatsApp ist eine Marke von Meta. Dieser Adapter und pingwa stammen nicht von Meta oder CallMeBot und werden von ihnen nicht unterstützt.
