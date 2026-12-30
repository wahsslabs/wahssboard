# Spanish

The words that come back in the interface, so that they are the same everywhere. How to translate: [README.md](../README.md).

## Form of address

**tú**. [Trello's guide](https://trello.com/es/guide/trello-101) says *tú*. [GitHub's documentation](https://docs.github.com/es/issues/planning-and-tracking-with-projects/learning-about-projects/about-projects) says *tú* in most places and *usted* in some. [GitLab's rules for translators](https://archives.docs.gitlab.com/16.11/ee/development/i18n/translation.html) had *tú* (informal) in version 16.11. Read in December 2026. Never mix the two. Use *tú* and not *vos*, and words that are understood in Spain and in America.

Buttons and menu items have no form of address: the infinitive, *Guardar*, not *Guarda*.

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
| card | la tarjeta | ficha, tique, tarea | T, G. A task is one type of card |
| board | el tablero | board, panel | T, G. *Panel* is the card panel |
| card panel | el panel | tablero, ventana |  |
| column | la columna | lista | G. Trello has lists, but here a list is another view of a column |
| section header | el título de sección, short: la sección | encabezado, cabecera | It is inside a column, over a group of cards. *Encabezado* is needed for headings in the file |
| section | la sección | apartado | The header and its cards |
| heading (in the file) | el encabezado | título |  |
| title (of a card) | el título | nombre |  |
| archive (noun, verb) | el archivo, archivar | historial | G has the verb. See *file* |
| file | el fichero | archivo | *Archivo* is both a file and the archive, and the board has both side by side |
| delete | eliminar | borrar, quitar |  |
| assignee | Responsable | asignado, usuario asignado | No gender, and it fits. GitHub says *usuario asignado*, and an agent is no user |
| unassigned | Sin asignar | nadie, no asignada |  |
| value | el valor | prioridad, precio | What the card is worth to the project. *Alto, Medio, Bajo* |
| size | el tamaño | esfuerzo, talla | An estimate: XS to XL |
| type | el tipo | clase | *Story, Tarea, Bug* |
| planned | Prevista | vencimiento | It is not a deadline |
| lock, locked | el bloqueo, bloqueada | candado, cerrada | The word is also used for work that cannot go on, so say by whom where there is room: *Bloqueada por {name}* |
| override (a lock) | anular el bloqueo | forzar el bloqueo | *Forzar el bloqueo* can be read as putting the lock on. The button that saves over a lock is still *Forzar* |
| checklist, item | la checklist, el elemento | lista de verificación, punto | Short, and known from other boards |
| comment | el comentario, comentar | nota, observación |  |
| repair | reparar, la reparación | corregir, arreglar | It gives cards the id that they lack, nothing more |
| plan file | el fichero de plan | el plan, planificación | Say `PLAN.md` when the English does |
| field | el campo | propiedad | G |
| queue, queued | la cola, en cola | fila |  |
| draft | el borrador | esbozo |  |
| unsaved changes | cambios sin guardar | cambios no salvados |  |
| save | guardar | salvar, grabar |  |
| discard | descartar | desechar, eliminar |  |
| tab, pin, unpin | la pestaña, fijar, dejar de fijar | solapa, anclar, soltar, desfijar | *Soltar* is what one does with a card that is dragged, and *desfijar* is a rare word |
| settings | Configuración | ajustes, preferencias |  |
| computer, phone | el equipo, el teléfono | ordenador, computadora, móvil, celular | The usual words differ between Spain and America |
| is committing | está haciendo un commit | confirmando, comprometiendo | *El commit*, plural *los commits* |
| add | añadir | agregar, sumar | One word all through. *Agregar* is usual in America, but *añadir* is understood everywhere |
| id | el id, plural *los id* | ID, identificador | The field in the file is `Id`. The plural has no ending, so the word looks as in the file |
| human (assignee) | Persona | humano | No gender. The value in the file is still `human` |
| clear (search, filter) | limpiar | borrar, eliminar | Nothing is deleted |
| Nothing was saved | No se ha guardado nada |  | A promise: always the same words |

## Where there is little room

These words are longer than the button or label, which `_context.json` gives a length:

- `card.locked` (8): *Bloqueo*, not *Bloqueada*
- `card.pending` (22): *se guarda tras commit*, not *se guarda tras el commit*, and not *pendiente del commit*, which can be read as being about the card and not the change
- `column.readOnly` (10): *solo leer*, not *solo lectura*
- `insert.header` (18) and `list.header` (8): *Sección*, not *Título de sección*
- `panel.saveAsNew` (16): *Guardar aparte*, not *Guardar como nuevo*

## Signs

- A question starts with ¿ and an exclamation with ¡, where the question starts and not always where the sentence does: *Hay cambios sin guardar. ¿Los descartas?*
- Quotes: « » without spaces, all through. A quote inside a quote: “ ”.
- An en dash with spaces – like this – and … as one character.
- The keyboard has *Ctrl*, *Intro*, *Espacio* and *Esc*.
- *{name}* and *{owner}* can follow *de* and *por* as they are: *Versión de {owner}*.
