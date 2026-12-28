# The languages of the board

One file per language. `en.json` is the source, and `_context.json` says where each text is shown, what its placeholders are and how long it may be. The command line, the MCP server, the errors in the API and the documentation are in English only.

## Correct a text

Change it in the file of the language, and run `node server/i18n-test.ts`. In the pull request, say what was wrong if it is not plain to see: a reader who does not know the language has to understand the change. If the word is in the [glossary](glossary), change it there and everywhere else too.

## Add a language

1. Write the glossary first: `glossary/<code>.md`, like the ones that are there. Decide on the form of address, and on one word for card, board, column, section header, value and lock.
2. Copy `en.json` to `<code>.json` and translate it with `_context.json` beside you. `node server/i18n-test.ts` lists what is left. As long as the language is not in the list in step 4 the file is a draft: nobody sees it, and it fails no test.
3. Plural entries have the forms that the language uses (`Intl.PluralRules`): Polish needs `one`, `few`, `many` and `other`, and Japanese only `other`.
4. When the test finds nothing, add the language to the list, which is `language` in `en.json`, with its name in the language itself. Add the same line to the other language files, describe it in `_context.json`, and add the file to `FILES` in `src/lib/i18n.ts`. `npm run typecheck` says what is missing.
5. Add the file to `tools/package/files.txt`, as `dist/assets/<code>-HASH.js`, and name the language in the README.
6. Look at every view on a computer and on a phone (390 px wide). Long words show there and not in the file.

Somebody other than the translator reads the whole file before it is offered, and translates the texts that warn or delete back to English.

## Rules

- Translate what the text means where it stands, not word for word. Short and plain, as in English.
- Keep every `{placeholder}` as it is. The order is free. A name that is put in never gets an ending.
- File names, commands and column names are never translated. *Nothing was saved* is, always with the same words.
- A text that is the same as in English on purpose is added to `SAME_AS_ENGLISH` in `server/i18n-test.ts`.
