/* Reine Logik ohne Datenbank (npm run test:unit): Schema-Vergleich – Schema im Kopf, Textvergleich ohne Schema, Reihenfolge
   der Löschungen und Kopfzeilen im Abgleich-Skript (electron/compare.ts, shared/compare-script.ts) – Review Thema 6 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ColumnInfo, CompareItem, DbObject, RoutineInfo, SqlDialect, TableInfo } from '../../../shared/api-types';
import { compareScript } from '../../../shared/compare-script';
import { compareSchemas, mapSchema, rewriteHead, rewriteTrigger, sequenceRefs, withoutSchema, type CompareSideDriver } from '../../compare';
import type { MetaDriver, SchemaNames } from '../../drivers/common';

const column = (name: string, dataType: string, defaultValue: string | null, more: Partial<ColumnInfo> = {}): ColumnInfo => ({
  name,
  dataType,
  nullable: true,
  defaultValue,
  primaryKey: false,
  autoIncrement: /^nextval\(/.test(defaultValue ?? ''),
  ...more,
});

/** Treiber nur mit dem, was der Vergleich von Tabellen braucht */
function fake(tables: Record<string, ColumnInfo[]>, names: Partial<SchemaNames> = {}): MetaDriver {
  return {
    listObjects: async () => Object.keys(tables).map((name) => ({ name, kind: 'table' })),
    listRoutines: async () => [],
    describeTable: async (_db: string, _schema: string, name: string): Promise<TableInfo> => ({ columns: tables[name], indexes: [], foreignKeys: [], referencedBy: [] }),
    schemaNames: async () => ({ objects: [], types: [], sequences: [], ...names }),
  } as unknown as MetaDriver;
}

const compare = (dialect: SqlDialect, src: MetaDriver, dst: MetaDriver, from = 'public', to = 'staging') =>
  compareSchemas(dialect, { driver: src, database: 'shop', schema: from }, { driver: dst, database: 'shop', schema: to });

// Review 25.12.2026, #229
test('Schema-Qualifizierung: Bezeichner und regclass ziehen um, Zeichenketten und Kommentare bleiben', () => {
  const map = (s: string) => mapSchema('postgres', s, 'public', 'staging');
  assert.equal(map("nextval('public.kunden_id_seq'::regclass)"), "nextval('staging.kunden_id_seq'::regclass)");
  assert.equal(map(`SELECT 'public.x', "public" . "T" FROM public.t -- public.t`), `SELECT 'public.x', staging."T" FROM staging.t -- public.t`);
  assert.equal(map('$$ FROM public.t $$, a.public.t, x::public.farbe[]'), '$$ FROM public.t $$, a.public.t, x::staging.farbe[]');
  assert.equal(mapSchema('postgres', 'public.a(public.b)', 'public', '', (n) => n === 'a'), 'a(public.b)');
  assert.equal(mapSchema('mssql', "(NEXT VALUE FOR [DBO].[seq]), 'dbo.x'", 'dbo', 's 2'), "(NEXT VALUE FOR [s 2].[seq]), 'dbo.x'");
  assert.deepEqual(sequenceRefs('postgres', `(nextval('"Lager".nr'::regclass) + 1)`), [{ schema: 'Lager', name: 'nr' }]);
  assert.deepEqual(sequenceRefs('mssql', '(NEXT VALUE FOR [seq])'), [{ name: 'seq' }]);
});

// Review 25.12.2026, #229
test('Sequenz-Standardwerte: derselbe in zwei Schemas ist gleich, ein geänderter wird nie zu DROP DEFAULT', async () => {
  const seq = [{ schema: 'staging', name: 'nummern' }];
  const src = fake({ t: [column('id', 'integer', "nextval('public.t_id_seq'::regclass)"), column('nr', 'integer', "nextval('public.nummern'::regclass)")] }, { objects: ['t_id_seq', 'nummern'] });
  const dst = fake({ t: [column('id', 'integer', "nextval('staging.t_id_seq'::regclass)"), column('nr', 'integer', null)] }, { sequences: seq });
  const r = await compare('postgres', src, dst);
  assert.deepEqual(r.items.flatMap((i) => i.script.tables ?? []), ["ALTER TABLE staging.t ALTER COLUMN nr SET DEFAULT nextval('staging.nummern'::regclass);"]);
  // ohne die Sequenz im Ziel: nur ein Hinweis, die Anweisung auskommentiert
  const missing = await compare('postgres', src, fake({ t: [column('id', 'integer', "nextval('staging.t_id_seq'::regclass)"), column('nr', 'integer', '5')] }));
  assert.match(missing.items[0].details.join(' | '), /Sequenz staging\.nummern fehlt im Ziel/);
  assert.deepEqual(missing.items[0].script.tables![0].split('\n').filter((l) => !l.startsWith('--')), []);
});

// Review 25.12.2026, #229
test('SQL Server: Typänderung mit Sequenz-Standardwert legt die DEFAULT-Einschränkung wieder an', async () => {
  const src = fake({ t: [column('nr', 'bigint', '(NEXT VALUE FOR [dbo].[nummern])')] });
  const dst = fake({ t: [column('nr', 'int', '(NEXT VALUE FOR [dbo].[nummern])')] }, { sequences: [{ schema: 'dbo', name: 'nummern' }] });
  const [item] = (await compare('mssql', src, dst, 'dbo', 'dbo')).items;
  assert.match(item.script.tables!.join('\n'), /ADD DEFAULT \(NEXT VALUE FOR \[dbo\]\.\[nummern\]\) FOR \[nr\]/);
});

// Review 25.12.2026, #230
test('PostgreSQL-Views: qualifiziert gelesen, der Rumpf zieht mit ins Ziel-Schema um', async () => {
  const views = (defs: Record<string, string>): MetaDriver =>
    ({
      ...fake({}, { objects: ['kunden', 'v_k'] }),
      listObjects: async () => Object.keys(defs).map((name) => ({ name, kind: 'view' })),
      // unqualifiziert, wie der Server es bei „public“ im search_path liefert, wenn niemand qualifiziert liest
      getDdl: async (_db: string, schema: string, name: string, _kind: string, qualified?: boolean) =>
        `CREATE OR REPLACE VIEW "${schema}"."${name}" AS\n SELECT id FROM ${qualified || schema !== 'public' ? `${defs[name]}.` : ''}kunden`,
    }) as unknown as MetaDriver;
  const created = await compare('postgres', views({ v_k: 'public' }), views({}));
  assert.deepEqual(created.items[0].script.views, ['CREATE OR REPLACE VIEW staging.v_k AS\n SELECT id FROM staging.kunden;']);
  assert.equal((await compare('postgres', views({ v_k: 'public' }), views({ v_k: 'staging' }))).same, 1);
  // eine View im Ziel, die noch die Tabellen der Quelle liest, ist verschieden
  assert.equal((await compare('postgres', views({ v_k: 'public' }), views({ v_k: 'public' }))).items[0]?.status, 'different');
});

// Review 25.12.2026, #229
test('Neue Tabelle mit Sequenz-Standardwert: eigene Sequenz als serial, fremde als SET DEFAULT', async () => {
  const src = fake(
    { t: [column('id', 'integer', "nextval('public.t_id_seq'::regclass)", { nullable: false }), column('nr', 'integer', "nextval('public.nummern'::regclass)")] },
    { objects: ['t_id_seq', 'nummern'] },
  );
  const [item] = (await compare('postgres', src, fake({}, { sequences: [{ schema: 'staging', name: 'nummern' }] }))).items;
  const sql = item.script.tables!.join('\n');
  assert.match(sql, /id serial NOT NULL/);
  assert.match(sql, /ALTER TABLE staging\.t ALTER COLUMN nr SET DEFAULT nextval\('staging\.nummern'::regclass\);/);
  assert.ok(!/IDENTITY/.test(sql), sql);
});

/** Seite eines Vergleichs ohne Datenbank: Views und Routinen mit dem Text, wie SQL Server ihn gespeichert hätte */
function side(schema: string, views: Record<string, string>, routines: (RoutineInfo & { ddl: string })[]): CompareSideDriver {
  const driver = {
    listObjects: async (): Promise<DbObject[]> => Object.keys(views).map((name) => ({ name, kind: 'view' })),
    getDdl: async (_db: string, _schema: string, name: string) => views[name],
    listRoutines: async (): Promise<RoutineInfo[]> => routines.map(({ ddl: _ddl, ...r }) => r),
    routineDdl: async (_db: string, _schema: string, r: RoutineInfo) => routines.find((x) => x.kind === r.kind && x.name === r.name)!.ddl,
  };
  return { driver: driver as unknown as MetaDriver, database: 'db', schema };
}

/** was das Abgleich-Skript im Ziel hinterließe: je Objekt der Text der Anweisung (ohne GO) */
function applied(schema: string, items: CompareItem[]): CompareSideDriver {
  const text = (i: CompareItem) => (i.script.views ?? i.script.routines)![0].replace(/\nGO$/, '');
  return side(
    schema,
    Object.fromEntries(items.filter((i) => i.kind === 'view').map((i) => [i.name, text(i)])),
    items.filter((i) => i.kind !== 'view').map((i) => ({ name: i.name, kind: i.kind as RoutineInfo['kind'], ...(i.table ? { table: i.table } : {}), ddl: text(i) })),
  );
}

/** Quelle im Schema werk: Texte ohne Schema, mit altem Namen (sp_rename) und mit fremdem Schema im Kopf (ALTER SCHEMA … TRANSFER) */
const werk = () =>
  side(
    'werk',
    {
      v_plan: 'CREATE VIEW v_plan (tag) AS SELECT tag FROM schicht',
      v_neu: 'CREATE VIEW v_alt AS SELECT id FROM werk.zulage',
      v_geholt: '-- aus dbo geholt\nALTER VIEW dbo.v_geholt AS SELECT 1 AS x',
    },
    [
      { name: 'p_zaehl', kind: 'procedure', ddl: 'CREATE PROC p_zaehl AS SELECT COUNT(*) FROM [werk].[protokoll]' },
      { name: 'f_anzahl', kind: 'function', ddl: 'CREATE FUNCTION f_anzahl() RETURNS int AS BEGIN RETURN 1 END' },
      { name: 'tr_neu', kind: 'trigger', table: 'zulage', ddl: 'CREATE TRIGGER tr_alt ON zulage AFTER INSERT AS SELECT 1 FROM a JOIN b ON a.id = b.id' },
    ],
  );

test('SQL Server: Abgleich-Skript mit Schema und Namen aus dem Katalog im Kopf, bei Triggern auch vor der Tabelle', async () => {
  const src = werk();
  const r = await compareSchemas('mssql', src, side('werk', {}, []));
  assert.deepEqual(r.warnings, []);
  const script = Object.fromEntries(r.items.map((i) => [i.name, (i.script.views ?? i.script.routines)![0]]));
  assert.deepEqual(script, {
    // ohne Schema gespeichert: mit – sonst landete das Objekt im Standardschema dessen, der das Skript ausführt
    v_plan: 'CREATE OR ALTER VIEW [werk].[v_plan] (tag) AS SELECT tag FROM schicht\nGO',
    // nach sp_rename: der Name aus dem Katalog, nicht der alte aus dem Text
    v_neu: 'CREATE OR ALTER VIEW [werk].[v_neu] AS SELECT id FROM werk.zulage\nGO',
    // nach ALTER SCHEMA … TRANSFER: das Schema aus dem Katalog, nicht das alte aus dem Text
    v_geholt: '-- aus dbo geholt\nCREATE OR ALTER VIEW [werk].[v_geholt] AS SELECT 1 AS x\nGO',
    p_zaehl: 'CREATE OR ALTER PROC [werk].[p_zaehl] AS SELECT COUNT(*) FROM [werk].[protokoll]\nGO',
    f_anzahl: 'CREATE OR ALTER FUNCTION [werk].[f_anzahl]() RETURNS int AS BEGIN RETURN 1 END\nGO',
    // ohne Schema vor der Tabelle scheiterte der Trigger (Msg 1088); ein ON weiter hinten bleibt
    tr_neu: 'CREATE OR ALTER TRIGGER [werk].[tr_neu] ON [werk].[zulage] AFTER INSERT AS SELECT 1 FROM a JOIN b ON a.id = b.id\nGO',
  });
  // danach gleich: der Vergleich schreibt den Kopf beider Seiten gleich, der alte Name im Text der Quelle zählt nicht
  const again = await compareSchemas('mssql', src, applied('werk', r.items));
  assert.deepEqual(again.items.map((i) => `${i.status}:${i.kind}:${i.name}`), []);
  assert.equal(again.same, 6);
  // ein Ziel aus einer früheren Fassung des Skripts (Schema im Kopf, Name bloß) gilt weiter als gleich
  const old = side('werk', { v_plan: 'CREATE OR ALTER VIEW [werk].v_plan (tag) AS SELECT tag FROM schicht' }, []);
  assert.deepEqual((await compareSchemas('mssql', side('werk', { v_plan: 'CREATE VIEW v_plan (tag) AS SELECT tag FROM schicht' }, []), old)).items, []);
  // ein anderer Rumpf bleibt ein Unterschied
  const other = side('werk', { v_plan: 'CREATE VIEW v_plan (tag) AS SELECT tag FROM schicht WHERE tag IS NOT NULL' }, []);
  const diff = await compareSchemas('mssql', side('werk', { v_plan: 'CREATE VIEW v_plan (tag) AS SELECT tag FROM schicht' }, []), other);
  assert.deepEqual(diff.items.map((i) => `${i.status}:${i.kind}:${i.name}`), ['different:view:v_plan']);
});

test('SQL Server: anderes Ziel-Schema – Kopf aus dem Katalog aufs Ziel-Schema, Verweise im Rumpf wie bisher umgeschrieben', async () => {
  const src = werk();
  const r = await compareSchemas('mssql', src, side('lager', {}, []));
  assert.deepEqual(r.warnings, []);
  const script = Object.fromEntries(r.items.map((i) => [i.name, (i.script.views ?? i.script.routines)![0]]));
  assert.deepEqual(script, {
    v_plan: 'CREATE OR ALTER VIEW [lager].[v_plan] (tag) AS SELECT tag FROM schicht\nGO',
    v_neu: 'CREATE OR ALTER VIEW [lager].[v_neu] AS SELECT id FROM [lager].zulage\nGO',
    v_geholt: '-- aus dbo geholt\nCREATE OR ALTER VIEW [lager].[v_geholt] AS SELECT 1 AS x\nGO',
    p_zaehl: 'CREATE OR ALTER PROC [lager].[p_zaehl] AS SELECT COUNT(*) FROM [lager].[protokoll]\nGO',
    f_anzahl: 'CREATE OR ALTER FUNCTION [lager].[f_anzahl]() RETURNS int AS BEGIN RETURN 1 END\nGO',
    tr_neu: 'CREATE OR ALTER TRIGGER [lager].[tr_neu] ON [lager].[zulage] AFTER INSERT AS SELECT 1 FROM a JOIN b ON a.id = b.id\nGO',
  });
  const again = await compareSchemas('mssql', src, applied('lager', r.items));
  assert.deepEqual(again.items.map((i) => `${i.status}:${i.kind}:${i.name}`), []);
});

test('SQL Server: Kopf nicht erkannt – Text wie bisher, mit Hinweis', async () => {
  const src = side('werk', { v: 'SELECT 1' }, [{ name: 'tr', kind: 'trigger', table: 't', ddl: 'CREATE TRIGGER tr AFTER INSERT AS SELECT 1' }]);
  const r = await compareSchemas('mssql', src, side('lager', {}, []));
  assert.deepEqual(r.items.map((i) => (i.script.views ?? i.script.routines)![0]), ['SELECT 1\nGO', 'CREATE OR ALTER TRIGGER [lager].tr AFTER INSERT AS SELECT 1\nGO']);
  assert.deepEqual(r.warnings, [
    'View v: Kopf der Definition nicht erkannt – Schema und Name stehen im Skript wie gespeichert, bitte prüfen.',
    'tr: Kopf der Definition nicht erkannt – Schema und Name stehen im Skript wie gespeichert, bitte prüfen.',
  ]);
});

test('F037: PostgreSQL – Funktion und Trigger auf das Ziel-Schema', () => {
  assert.equal(rewriteHead('postgres', 'CREATE OR REPLACE FUNCTION public.f_x()\n RETURNS integer', 'public', 'staging'), 'CREATE OR REPLACE FUNCTION staging.f_x()\n RETURNS integer');
  assert.equal(rewriteHead('postgres', 'CREATE OR REPLACE FUNCTION "Public"."F"(a int)', 'Public', 'test'), 'CREATE OR REPLACE FUNCTION test."F"(a int)');
  assert.equal(rewriteHead('postgres', 'CREATE PROCEDURE f(a int)', 'public', 'test'), 'CREATE PROCEDURE test.f(a int)');
  // ein anderes Schema bleibt
  assert.equal(rewriteHead('postgres', 'CREATE OR REPLACE FUNCTION util.f()', 'public', 'test'), 'CREATE OR REPLACE FUNCTION util.f()');
  assert.equal(
    rewriteTrigger('CREATE TRIGGER tg BEFORE INSERT ON public.t FOR EACH ROW EXECUTE FUNCTION public.fn()', 'public', 'test'),
    'CREATE TRIGGER tg BEFORE INSERT ON test.t FOR EACH ROW EXECUTE FUNCTION test.fn()',
  );
});

test('F036/F037: SQL Server – ALTER wird CREATE OR ALTER, Schema im Kopf aufs Ziel', () => {
  assert.equal(rewriteHead('mssql', 'CREATE OR ALTER PROCEDURE dbo.p_x AS SELECT 1', 'dbo', 'staging'), 'CREATE OR ALTER PROCEDURE [staging].p_x AS SELECT 1');
  assert.equal(rewriteHead('mssql', 'CREATE OR ALTER VIEW [dbo].[v] AS SELECT 1', 'dbo', 'staging'), 'CREATE OR ALTER VIEW [staging].[v] AS SELECT 1');
  assert.equal(rewriteHead('mssql', '-- Kopf\nCREATE OR ALTER PROC p AS SELECT 1', 'dbo', 'staging'), '-- Kopf\nCREATE OR ALTER PROC [staging].p AS SELECT 1');
  assert.equal(rewriteHead('mssql', 'CREATE OR ALTER PROCEDURE other.p AS SELECT 1', 'dbo', 'staging'), 'CREATE OR ALTER PROCEDURE other.p AS SELECT 1');
});

test('F037: Textvergleich ohne Schema-Qualifizierung', () => {
  assert.equal(withoutSchema('postgres', 'CREATE FUNCTION public.f() … FROM public.t JOIN "public".u', 'public'), 'CREATE FUNCTION f() … FROM t JOIN u');
  assert.equal(withoutSchema('mssql', 'SELECT * FROM [dbo].[t] JOIN dbo.u', 'dbo'), 'SELECT * FROM [t] JOIN u');
  // nicht mitten in Namen
  assert.equal(withoutSchema('postgres', 'SELECT * FROM notpublic.t', 'public'), 'SELECT * FROM notpublic.t');
});

/** Vergleich einer Tabelle t mit den gegebenen Spalten (ohne Datenbank) */
async function diff(dialect: SqlDialect, source: Partial<ColumnInfo>[], target: Partial<ColumnInfo>[], tableCollation?: string, targetCollation = tableCollation) {
  const base: ColumnInfo = { name: 'code', dataType: 'varchar(20)', nullable: true, defaultValue: null, primaryKey: false, autoIncrement: false };
  const column = (c: Partial<ColumnInfo>): ColumnInfo => ({ ...base, ...c });
  const side = (columns: Partial<ColumnInfo>[], collation?: string) => {
    const info: TableInfo = { columns: columns.map(column), indexes: [], foreignKeys: [], referencedBy: [], collation };
    const driver = {
      listObjects: async () => [{ name: 't', kind: 'table' }],
      listRoutines: async () => [],
      describeTable: async () => info,
    } as unknown as MetaDriver;
    return { driver, database: 'shop', schema: dialect === 'mysql' ? '' : dialect === 'mssql' ? 'dbo' : 'public' };
  };
  return (await compareSchemas(dialect, side(source, tableCollation), side(target, targetCollation))).items[0] as CompareItem | undefined;
}

// Review 25.12.2026, #232
test('Schema-Vergleich: nur die Sortierung verschieden – Unterschied, Skript gleicht sie an', async () => {
  const bin = { charset: 'utf8mb4', collation: 'utf8mb4_bin' };
  const ci = { charset: 'utf8mb4', collation: 'utf8mb4_general_ci' };
  const my = await diff('mysql', [bin], [ci], 'utf8mb4_general_ci');
  assert.deepEqual(my?.details, ['Spalte code: Sortierung utf8mb4_general_ci → utf8mb4_bin']);
  assert.deepEqual(my?.script.tables, ['ALTER TABLE `t` MODIFY COLUMN `code` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL;']);
  const pg = await diff('postgres', [{ collation: '"C"' }], [{}]);
  assert.deepEqual(pg?.details, ['Spalte code: Sortierung Vorgabe → "C"']);
  assert.deepEqual(pg?.script.tables, ['ALTER TABLE public.t ALTER COLUMN code TYPE varchar(20) COLLATE "C";']);
  const ms = await diff('mssql', [{}], [{ collation: 'Latin1_General_BIN2' }]);
  assert.deepEqual(ms?.details, ['Spalte code: Sortierung Latin1_General_BIN2 → Vorgabe']);
  assert.deepEqual(ms?.script.tables, ['ALTER TABLE [dbo].[t] ALTER COLUMN [code] varchar(20) NULL\nGO']);
  // Datenbanken mit verschiedener Vorgabe: dieselbe wirksame Sortierung ist kein Unterschied
  assert.equal(await diff('mssql', [{ collation: 'Latin1_General_BIN2' }], [{}], 'Latin1_General_CI_AS', 'Latin1_General_BIN2'), undefined);
});

// Review 25.12.2026, #232
test('Schema-Vergleich: eine Spaltenänderung behält Sortierung und (MySQL) den Kommentar nur im Ziel', async () => {
  const bin = { charset: 'utf8mb4', collation: 'utf8mb4_bin' };
  const my = await diff('mysql', [{ ...bin, dataType: 'varchar(30)' }], [{ ...bin, comment: 'Artikelcode' }], 'utf8mb4_general_ci');
  assert.deepEqual(my?.script.tables, [
    "ALTER TABLE `t` MODIFY COLUMN `code` varchar(30) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL COMMENT 'Artikelcode';",
  ]);
  const pg = await diff('postgres', [{ collation: '"C"', dataType: 'varchar(30)' }], [{ collation: '"C"' }]);
  assert.deepEqual(pg?.script.tables, ['ALTER TABLE public.t ALTER COLUMN code TYPE varchar(30) COLLATE "C";']);
  const ms = await diff('mssql', [{ collation: 'Latin1_General_BIN2', nullable: false }], [{ collation: 'Latin1_General_BIN2' }]);
  assert.deepEqual(ms?.script.tables, ['ALTER TABLE [dbo].[t] ALTER COLUMN [code] varchar(20) COLLATE Latin1_General_BIN2 NOT NULL\nGO']);
  // fehlende Spalte
  const add = await diff('mssql', [{}, { name: 'neu', collation: 'Latin1_General_BIN2' }], [{}]);
  assert.deepEqual(add?.script.tables, ['ALTER TABLE [dbo].[t] ADD [neu] varchar(20) COLLATE Latin1_General_BIN2 NULL\nGO']);
});

test('F035/F303: Löschphase in verträglicher Reihenfolge, Kopfzeilen ohne Zeilenumbruch', () => {
  const items: CompareItem[] = [
    { kind: 'table', name: 'nur_ziel', status: 'onlyTarget', details: [], script: { drop: ['DROP TABLE nur_ziel;'] } },
    { kind: 'table', name: 't', status: 'different', details: [], script: { drop: ['ALTER TABLE t DROP COLUMN c;'] } },
    { kind: 'view', name: 'v_base', status: 'onlyTarget', details: [], script: { drop: ['DROP VIEW v_base;'] } },
    { kind: 'view', name: 'v_top', status: 'onlyTarget', details: [], script: { drop: ['DROP VIEW v_top;'] } },
    { kind: 'procedure', name: 'p', status: 'onlyTarget', details: [], script: { drop: ['DROP PROCEDURE p;'] } },
  ];
  const s = compareScript('mysql', items, true, 'Abgleich: Ziel Prod\nDROP DATABASE shop;-- an Quelle');
  const lines = s.split('\n');
  assert.equal(lines[0], '-- Abgleich: Ziel Prod');
  assert.equal(lines[1], '-- DROP DATABASE shop;-- an Quelle');
  const order = ['ALTER TABLE t DROP COLUMN c;', 'DROP PROCEDURE p;', 'DROP VIEW v_top;', 'DROP VIEW v_base;', 'DROP TABLE nur_ziel;'].map((x) => lines.indexOf(x));
  assert.ok(order.every((x) => x >= 0), s);
  assert.deepEqual([...order].sort((a, b) => a - b), order, s);
  // auskommentiert: jede Zeile
  const c = compareScript('mysql', items, false, '-- schon mit Strichen');
  assert.equal(c.split('\n')[0], '-- schon mit Strichen');
  assert.ok(!/^DROP /m.test(c));
});
