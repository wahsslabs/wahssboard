# German

The words that come back in the interface, so that they are the same everywhere. How to translate: [README.md](../README.md).

## Form of address

**du**, in lower case (du, dein). [Trello's guide](https://trello.com/de/guide/trello-101) says *du*. [GitHub's documentation](https://docs.github.com/de/issues/planning-and-tracking-with-projects/learning-about-projects/about-projects) says *du* in most places and *Sie* in some. [GitLab's rules for translators](https://archives.docs.gitlab.com/16.11/ee/development/i18n/translation.html) had *du* (informal) in version 16.11. Read in December 2026. *Sie* would sound like a public authority in a tool that one developer runs alone. Never mix the two.

Buttons and menu items have no form of address: the infinitive, *Speichern*, not *Speichere*.

## Never translated

- The column names Backlog, Doing, Review, Done, Discovery, Waiting and Later. They are headings in the plan file.
- `PLAN.md`, `PLAN-ARCHIVE.md`, every other file name, and commands such as `wahss init` and `wahss repair --write`.
- Wahssboard, Markdown, HTML and Git, and the names of agents: Code, Chat, Cowork, Design.
- The names of fields and their values when a text quotes the file: `Value`, `high`, `story`. The labels on the board are translated.
- *Commit*. Developers use the English word.

## Words

T: Trello uses the word. G: GitHub does. Without a letter it is a choice made here.

| English | Use | Not | Why |
|---|---|---|---|
| card | die Karte | Ticket, Aufgabe | T, G. A task is one type of card |
| board | das Board | Tafel, Pinnwand | T, G |
| column | die Spalte | Liste | G. Trello has lists, but here a list is another view of a column |
| section header | die Rubrik | Kopfzeile, Überschrift, Zwischenüberschrift | It is inside a column, over a group of cards. *Überschrift* is needed for headings in the file, and the longer word does not fit |
| section | der Abschnitt | Bereich, Sektion | The header and its cards |
| heading (in the file) | die Überschrift | Titel |  |
| title (of a card) | der Titel | Name, Überschrift |  |
| archive (noun, verb) | das Archiv, archivieren | ablegen |  |
| delete | löschen | entfernen | Used for cards, headers, columns and comments, as in English |
| assignee | Zuständig | Bearbeiter, Zugewiesener | No gender, and it fits. GitHub says *zugewiesene Person*, which is too long |
| unassigned | Niemand | Nicht zugewiesen | Answers *Zuständig?* and fits |
| value | der Wert | Priorität, Preis | What the card is worth to the project. *Hoch, Mittel, Niedrig* |
| size | die Größe | Aufwand, Umfang | An estimate: XS to XL |
| type | der Typ | Art | *Story, Aufgabe, Bug* |
| planned | Geplant | Fällig | It is not a deadline |
| lock, locked | die Sperre, gesperrt | blockiert, Schloss | *Blockiert* means that work cannot go on |
| checklist, item | die Checkliste, der Punkt | Aufgabenliste, Element | *Element* is GitHub's word for a card |
| comment | der Kommentar, kommentieren | Anmerkung |  |
| repair | reparieren, die Reparatur | beheben, korrigieren | It gives cards the id that they lack, nothing more |
| plan file | die Plandatei | Plan, Planungsdatei | Say `PLAN.md` when the English does |
| field | das Feld | Eigenschaft | G |
| queue, queued | die Warteschlange, wartend | eingereiht |  |
| draft | der Entwurf | Konzept |  |
| unsaved changes | nicht gespeicherte Änderungen | ungesicherte Änderungen |  |
| discard | verwerfen | löschen, wegwerfen |  |
| tab, pin, unpin | der Tab, anheften, lösen | Reiter, pinnen |  |
| settings | Einstellungen | Optionen |  |
| is committing | erstellt gerade einen Commit | committet | *Der Commit*, plural *die Commits* |
| committed, uncommitted | in einem Commit, ohne Commit | committet, uncommittet | *Änderungen ohne Commit* reads as German |
| id | die ID, plural die IDs; die Id-Zeile | Kennung | The line in the file is called `Id`, so *Id-Zeile* has the spelling of the file |
| remove (a person or an agent) | entfernen | löschen | A person is taken off a list. For a card, a comment or a checklist item *remove* is *löschen* |
| card panel | das Panel | Bereich, Fenster | *Bereich* says too little, and it is not a window |
| force save | Erzwingen | Überschreiben | It overrides an abandoned lock, and it fits |
| theme | das Farbschema | Design, Thema | *Design* is a type of card and an agent |
| Nothing was saved | Es wurde nichts gespeichert |  | A promise: always the same words |

## Where there is little room

These words are longer than the button or label, which `_context.json` gives a length:

- `common.retry` (14): *Wiederholen*, not *Erneut versuchen*
- `panel.restore` (10): *Übernehmen*, not *Wiederherstellen*
- `panel.creating` (12): *Erstellen…*, not *Wird erstellt…*
- `column.readOnly` (10): *nur lesen*, not *schreibgeschützt*
- `time.justNow` (10): *eben*, not *gerade eben*
- `card.pending` (22): *wartet auf Commit*, not *wird nach dem Commit gespeichert*
- `panel.saveAsNew` (16): *Neu anlegen*, not *Als neu speichern*
- `panel.saveAnyway` (16): *Erneut speichern*, not *Trotzdem speichern*
- `server.restartNow` (16): *Neu starten*, not *Jetzt neu starten*

## Signs

- Quotes: „ “. A quote inside a quote: ‚ ‘.
- An en dash with spaces – like this – and … as one character.
- The keyboard has *Strg*, *Eingabetaste*, *Leertaste* and *Esc*.
- A name never gets an ending or an article: *Version von {owner}*, *Geändert von {name}*.
- A noun has its capital also in texts that start in lower case.
