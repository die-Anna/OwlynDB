/* Sehr lange Texte: die Anzeige (Tabellenseite, Abfrage-Ergebnis, Unterschiede im Datenvergleich) bekommt nur den
   Anfang samt Hinweis – so ein Wert darf nie zurück in die Datenbank. */

/** Texte in der Anzeige höchstens so lang (Zeichen): ein riesiger Wert ginge sonst ungekürzt an die Oberfläche */
export const TEXT_LIMIT = 1024 * 1024;

export const cutText = (v: string): string => (v.length > TEXT_LIMIT ? `${v.slice(0, TEXT_LIMIT)}… (${v.length} Zeichen)` : v);

/** ein von cutText gekürzter Wert (genau an der Grenze abgeschnitten, mit der ursprünglichen Länge dahinter) */
export function isCutText(v: unknown): boolean {
  if (typeof v !== 'string' || v.length <= TEXT_LIMIT) return false;
  const tail = v.slice(TEXT_LIMIT);
  return tail.startsWith('… (') && tail.endsWith(' Zeichen)') && Number(tail.slice(3, -' Zeichen)'.length)) > TEXT_LIMIT;
}
