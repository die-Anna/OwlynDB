/* Reine Logik ohne Datenbank (npm run test:unit): Elasticsearch – Suche der Tabellenansicht und Erkennen mehrwertiger Felder */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EsHttpError, fieldsFromCaps, flattenMapping, multiValueField, searchQuery } from '../../drivers/elasticsearch';

// Review 25.12.2026, #57
test('mehrwertiges Feld wird an der Meldung des Servers erkannt', () => {
  assert.equal(multiValueField(new EsHttpError(400, 'Arrays (returned by [tags]) are not supported')), 'tags');
  assert.equal(multiValueField(new EsHttpError(400, 'Unknown column [tags]')), undefined);
  assert.equal(multiValueField(new Error('Arrays (returned by [tags]) are not supported')), undefined);
});

const fields = flattenMapping({
  name: { type: 'text', fields: { keyword: { type: 'keyword' } } },
  kundennr: { type: 'long' },
  stufe: { type: 'byte' },
  guthaben: { type: 'double' },
  geboren: { type: 'date', format: 'yyyy-MM-dd' },
  stempel: { type: 'date_nanos' },
  aktiv: { type: 'boolean' },
  herkunft: { type: 'ip' },
  intern: { type: 'long', index: false },
  positionen: {
    type: 'nested',
    properties: {
      artikel: { type: 'keyword' },
      menge: { type: 'integer' },
      teile: { type: 'nested', properties: { nr: { type: 'long' } } },
    },
  },
});

type Clause = Record<string, Record<string, unknown>>;
type Bool = { bool: { should: Clause[]; minimum_should_match: number } };

/** Teilabfragen eines Worts (ohne query_string und nested) als „art feld wert“ */
function clauses(q: object): string[] {
  return (q as Bool).bool.should
    .filter((c) => !c['query_string'] && !c['nested'])
    .map((c) => {
      const [kind, body] = Object.entries(c)[0];
      if (kind === 'ids') return `ids ${(body['values'] as string[]).join()}`;
      const [field, spec] = Object.entries(body)[0] as [string, Record<string, unknown>];
      return `${kind} ${field} ${String(spec['value'] ?? `${String(spec['gte'])} ${String(spec['format'])}`)}`;
    });
}
const of = (word: string) => clauses(searchQuery(word, fields)!).filter((c) => !c.startsWith('wildcard') && !c.startsWith('ids'));

// Review 25.12.2026, #47
test('Suche: je Typ die passende Teilabfrage, nur wenn das Wort dazu passt', () => {
  assert.deepEqual(of('10042'), ['term kundennr 10042', 'term guthaben 10042']);
  assert.deepEqual(of('7'), ['term kundennr 7', 'term stufe 7', 'term guthaben 7']);
  assert.deepEqual(of('10,5'), ['term guthaben 10.5']);
  assert.deepEqual(of('10.5'), ['term guthaben 10.5']);
  assert.deepEqual(of('TRUE'), ['term aktiv true']);
  assert.deepEqual(of('192.0.2.7'), ['term herkunft 192.0.2.7']);
  assert.deepEqual(of('2024-06'), ['range geboren 2024-06||/M yyyy-MM', 'range stempel 2024-06||/M yyyy-MM']);
  assert.deepEqual(of('2024-06-01'), ['range geboren 2024-06-01||/d yyyy-MM-dd', 'range stempel 2024-06-01||/d yyyy-MM-dd']);
  const formats = of('2024-06-01T12:00:00+02:00').map((c) => c.split(' ').pop());
  assert.deepEqual(formats, ['strict_date_optional_time', 'strict_date_optional_time']);
  // Jahr und zugleich Zahl; außerhalb von date_nanos nur das date-Feld
  assert.deepEqual(of('2024'), ['term kundennr 2024', 'term guthaben 2024', 'range geboren 2024||/y yyyy', 'range stempel 2024||/y yyyy']);
  assert.deepEqual(of('3005').filter((c) => c.startsWith('range')), ['range geboren 3005||/y yyyy']);
  for (const w of ['bern', '2024-13', '2023-02-29', '1e5', '192.0.2.0/24']) assert.deepEqual(of(w), [], w);
});

test('Suche: _id und nested je Pfad, Wortteile auf keyword', () => {
  const q = searchQuery('A-1', fields) as Bool;
  assert.deepEqual(clauses(q), ['wildcard name.keyword *A-1*', 'ids A-1']);
  type Nested = { path: string; ignore_unmapped: boolean; query: Bool };
  const nested = q.bool.should.filter((c) => c['nested']).map((c) => c['nested'] as unknown as Nested);
  assert.deepEqual(nested.map((n) => [n.path, n.ignore_unmapped]), [['positionen', true], ['positionen.teile', true]]);
  assert.deepEqual(clauses(nested[0].query), ['wildcard positionen.artikel *A-1*']);
  const three = ['wildcard name.keyword *3*', 'term kundennr 3', 'term stufe 3', 'term guthaben 3', 'ids 3'];
  assert.deepEqual(clauses(searchQuery('3', fields) as object), three);
});

test('Suche ohne Mapping-Recht (_field_caps): Felder eines nested-Pfads landen in dessen nested-Abfrage', () => {
  const caps = fieldsFromCaps({ fields: { positionen: { nested: {} }, 'positionen.menge': { integer: {} }, kundennr: { long: {} } } });
  const q = searchQuery('5', caps) as Bool;
  assert.deepEqual(clauses(q), ['term kundennr 5', 'ids 5']);
  const nested = q.bool.should.find((c) => c['nested'])!['nested'] as unknown as { query: Bool };
  assert.deepEqual(clauses(nested.query), ['term positionen.menge 5']);
});

test('Suche: zwei Wörter müssen beide treffen, Sonderzeichen wörtlich, leer = keine Abfrage', () => {
  const q = searchQuery('  a*b (x) ', fields) as { bool: { must: Bool[] } };
  assert.equal(q.bool.must.length, 2);
  assert.deepEqual(clauses(q.bool.must[0]), ['wildcard name.keyword *a\\*b*', 'ids a*b']);
  assert.equal((q.bool.must[0].bool.should[0]['query_string'] as { query: string }).query, '*a\\*b*');
  assert.equal((q.bool.must[1].bool.should[0]['query_string'] as { query: string }).query, '*\\(x\\)*');
  assert.equal(searchQuery('   ', fields), undefined);
});

test('Suche: je Art höchstens 50 Felder; Felder mehrerer Indizes mit verschiedenen Typen nur, wenn alle das Wort annehmen', () => {
  const many = flattenMapping(Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`n${i}`, { type: 'integer' }])));
  assert.equal(clauses(searchQuery('1', many)!).filter((c) => c.startsWith('term')).length, 50);
  const mixed = [
    { path: 'a', type: 'byte | long', subfields: [] },
    { path: 'b', type: 'long | keyword', subfields: [] },
    { path: 'c', type: 'date | long', subfields: [] },
  ];
  assert.deepEqual(clauses(searchQuery('2024', mixed)!), ['term b 2024', 'ids 2024']);
  assert.ok(!clauses(searchQuery('abc', mixed)!).some((c) => c.startsWith('term')));
});
