// Which language is drawn. App calls it before it draws anything, and sets the language
// while rendering, so that everything after it has the right one.
//
// The texts of every language but English are fetched. At the start nothing is drawn until
// they are here, so no English is seen on the way. When the language is changed, the old one
// stays until the new one is here. If the file cannot be fetched (an open tab after an
// update), the old one stays, or English at the start: the board must always open.
import { useEffect, useState } from 'react';
import { isLoaded, loadLanguage, resolveLanguage, setLanguage, type Language, type LanguageSetting } from './i18n.ts';

// `known` is false while the server's choice is awaited. Null: draw nothing yet.
export function useLanguage(setting: LanguageSetting, known: boolean): Language | null {
  // The browser's language can change while the page is open.
  const [, setBrowserLanguageChanges] = useState(0);
  useEffect(() => {
    const onChange = () => setBrowserLanguageChanges(n => n + 1);
    window.addEventListener('languagechange', onChange);
    return () => window.removeEventListener('languagechange', onChange);
  }, []);

  const wanted = resolveLanguage(setting, navigator.languages);
  const [shown, setShown] = useState<Language | null>(null);
  useEffect(() => {
    let old = false;
    // Fetched also before the choice is known: it is most often the right one.
    loadLanguage(wanted).then(() => wanted, () => null).then(loaded => {
      if (known && !old) setShown(before => loaded ?? before ?? 'en');
    });
    return () => { old = true; };
  }, [known, wanted]);

  const language = !known ? null : isLoaded(wanted) ? wanted : shown;
  if (language) setLanguage(language);
  return language;
}
