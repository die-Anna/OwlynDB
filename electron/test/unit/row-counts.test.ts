/* Reine Logik ohne Datenbank (npm run test:unit): Zähler eines SQL-Server-Batches (shared/row-counts.ts) */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RowCounter, rowCountsText } from '../../../shared/row-counts';

/** Ereignisse wie vom Treiber: 'RS' Ergebnismenge, 'row' Zeile, Zahl = Zähler */
const counts = (events: string, column = 'id') => {
  const c = new RowCounter();
  for (const e of events.split(' ')) {
    if (e === 'RS') c.resultSet([column]);
    else if (e === 'row') c.row();
    else c.count(Number(e));
  }
  return c.counts;
};

// Review 25.12.2026, #72
test('ohne Ergebnismenge bleibt jeder Zähler in der Reihenfolge des Servers', () => {
  assert.deepEqual(counts('1 3 0'), [1, 3, 0]);
});

// Review 25.12.2026, #72
test('der Zähler einer Ergebnismenge (SELECT, OUTPUT) fällt weg, auch bei null Zeilen', () => {
  assert.deepEqual(counts('RS row row 2 RS row 1 RS 0 5'), [5]);
});

// Review 25.12.2026, #72
test('Ergebnismenge ohne Zähler: der Zähler einer späteren Anweisung bleibt', () => {
  assert.deepEqual(counts('RS row 0'), [0]);
});

// Review 25.12.2026, #72
test('FOR JSON: der Zähler vor der zusammengesetzten Zeile gehört zur Ergebnismenge', () => {
  const json = 'JSON_F52E2B61-18A1-11d1-B105-00805F49916B';
  assert.deepEqual(counts('RS 3 row 0', json), [0]);
  // unter SET NOCOUNT ON kommt nur die Zeile
  assert.deepEqual(counts('RS row 4', json), [4]);
});

// Review 25.12.2026, #72
test('Anzeige der Zähler ist gekürzt', () => {
  assert.equal(rowCountsText([1, 0]), 'Betroffene Zeilen je Anweisung: 1, 0');
  assert.equal(rowCountsText(Array<number>(23).fill(1)), `Betroffene Zeilen je Anweisung: ${Array(20).fill(1).join(', ')}, … (3 weitere)`);
});
