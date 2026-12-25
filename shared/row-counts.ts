/* SQL Server: Zähler eines Batches. Der Server meldet je Anweisung eine Zahl, auch zu Ergebnismengen und Zuweisungen. */

/** so heißt die einzige Spalte, in der FOR JSON/FOR XML den Text stückweise liefert */
const CHUNKED = /^(JSON|XML)_F52E2B61-18A1-11d1-B105-00805F49916B$/i;

/**
 * Sammelt die Zähler, die nicht zu einer Ergebnismenge gehören, in der Reihenfolge des Servers. Gespeist mit den Ereignissen
 * des Batches. Der Zähler einer Ergebnismenge kommt nach ihren Zeilen und nennt deren Anzahl; bei FOR JSON/FOR XML kommt er
 * vor der zusammengesetzten Zeile und nennt die gelesenen Zeilen. Ein anderer Wert stammt von einer späteren Anweisung
 * (die Ergebnismenge hatte dann keinen Zähler, z. B. unter SET NOCOUNT ON).
 */
export class RowCounter {
  readonly counts: number[] = [];
  /** Ergebnismenge, deren Zähler noch aussteht */
  private open: { rows: number; chunked: boolean } | undefined;

  resultSet(columns: string[]) {
    this.open = { rows: 0, chunked: columns.length === 1 && CHUNKED.test(columns[0]) };
  }

  row() {
    if (!this.open) return;
    if (this.open.chunked) this.open = undefined;
    else this.open.rows++;
  }

  count(n: number) {
    const set = this.open;
    this.open = undefined;
    if (!set || (!set.chunked && set.rows !== n)) this.counts.push(n);
  }
}

/** so viele Zähler nennt die Anzeige höchstens (Schleifen liefern beliebig viele) */
const SHOWN = 20;

export function rowCountsText(counts: number[], format: (n: number) => string = String): string {
  const more = counts.length - SHOWN;
  const list = counts.slice(0, SHOWN).map(format).join(', ');
  return `Betroffene Zeilen je Anweisung: ${list}${more > 0 ? `, … (${format(more)} weitere)` : ''}`;
}
