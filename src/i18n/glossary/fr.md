# French

The words that come back in the interface, so that they are the same everywhere. How to translate: [README.md](../README.md).

## Form of address

**vous**. [Trello's guide](https://trello.com/fr/guide/trello-101) says *vous*. [GitHub's documentation](https://docs.github.com/fr/issues/planning-and-tracking-with-projects/learning-about-projects/about-projects) says *vous*. [GitLab's rules for translators](https://archives.docs.gitlab.com/16.11/ee/development/i18n/translation.html) had *vous* (formal) in version 16.11. Read in December 2026. All three agree.

Buttons and menu items have no form of address: the infinitive, *Enregistrer*, not *Enregistrez*. A sentence that tells the reader what to do has *vous*: *Réessayez plus tard*.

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
| card | la carte | fiche, ticket, tâche | T, G. A task is one type of card |
| board | le tableau | board, panneau | T, G. *Panneau* is the card panel |
| card panel | le panneau | volet, tableau |  |
| column | la colonne | liste | G. Trello has lists, but here a list is another view of a column |
| section header | la rubrique | en-tête, sous-titre, intertitre | It is inside a column, over a group of cards. The other words are about the page or do not fit |
| section | la rubrique et ses cartes | section | Only where the cards matter |
| loose card | la carte isolée | carte libre, carte orpheline | A card without a section header. Where there is room: *sans rubrique* |
| heading (in the file) | le titre | en-tête | Say *titre de colonne* where it can be mistaken for the title of a card |
| title (of a card) | le titre | nom, intitulé |  |
| archive (noun, verb) | les archives, archiver | l'archive, historique | The noun is plural. G has the verb |
| delete | supprimer | effacer, retirer |  |
| clear (a search, a filter, a date) | effacer | supprimer | Nothing in the file goes away. *Vider* for a field of a card |
| assignee | Responsable | assigné, destinataire | No gender. *Destinataire*, which GitHub has, is one who gets a letter |
| unassigned | Non assignée | personne | *Personne* is also the word for a person. The gender is that of *carte* |
| value | la valeur | priorité, prix | What the card is worth to the project. *Haute, Moyenne, Basse*, since the word is feminine |
| size | la taille | effort, estimation | An estimate: XS to XL |
| type | le type | catégorie | *Story, Tâche, Bug* |
| planned | Prévue | échéance | It is not a deadline |
| lock, locked | le verrou, verrouillée | bloquée | *Bloquée* means that work cannot go on |
| checklist, item | la checklist, l'élément | liste de contrôle, tâche | Short, and known from other boards. Not *point*, which is also a full stop |
| comment | le commentaire, commenter | remarque |  |
| repair | réparer, la réparation | corriger | It gives cards the id that they lack, nothing more |
| plan file | le fichier de plan | le plan, planning | Say `PLAN.md` when the English does |
| file | le fichier | la file | *La file* is the queue |
| field | le champ | propriété | G |
| id | l'id, *les id* | identifiant, ID | The name of the field in the file is `Id`, and the word has to fit on a button. *Id* with a capital only for the line in the file |
| queue, queued | la file d'attente, en attente | la queue |  |
| draft | le brouillon | ébauche |  |
| unsaved changes | modifications non enregistrées | changements non sauvegardés |  |
| save | enregistrer | sauvegarder | *Sauvegarder* is to make a backup |
| discard | abandonner | supprimer, ignorer |  |
| tab, pin, unpin | l'onglet, épingler, détacher | tab, fixer |  |
| settings | Paramètres | réglages, options |  |
| is committing | fait un commit | committe, valide | *Le commit*, plural *les commits* |
| Nothing was saved | Rien n'a été enregistré |  | A promise: always the same words |

## Where there is little room

These words are longer than the button or label, which `_context.json` gives a length:

- `card.locked` (8): *Verrou*, not *Verrouillée*
- `filter.priorityAll` (12): *Toute valeur*, not *Valeur : toutes*
- `column.readOnly` (10): *lecture*, not *lecture seule*
- `section.inputPlaceholder` (46): *valider*, not *enregistrer*. Everywhere else it is *enregistrer*
- `panel.saveAnyway` (16): *Garder les deux*, not *Enregistrer quand même*. The card already has the same text
- `panel.saving` (12): *En cours…*, and `status.saving` (12): *écriture…*, not *Enregistrement…*
- `repair.show` (16): *Prévisualiser*, not *Prévisualiser la réparation*. `serverText.id-would-change` quotes the button

## Signs

- A hard space before : ; ! ? and inside « ». U+00A0 or the narrow U+202F both work, but use one of them all through. An ordinary space can leave the sign alone on the next line.
- Quotes: « ». A quote inside a quote: “ ”.
- An en dash with spaces – like this – and … as one character. Capitals keep their accents: *À*, *État*.
- The keyboard has *Ctrl*, *Entrée*, *Espace* and *Échap*.
- 0 has the form one: *0 carte*. The form has to be right for both 0 and 1.
- *De* and *que* are cut before a vowel (*d'Alice*), and nobody knows the name in advance. Write around it: *Version : {owner}*, not *Version de {owner}*.
