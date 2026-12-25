/* Reine Logik ohne Datenbank (npm run test:unit): Schema-Vergleich – Schema im Kopf, Textvergleich ohne Schema, Reihenfolge
   der Löschungen und Kopfzeilen im Abgleich-Skript (electron/compare.ts, shared/compare-script.ts) – Review Thema 6 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ColumnInfo, CompareItem, SqlDialect, TableInfo } from '../../../shared/api-types';
import { compareScript } from '../../../shared/compare-script';
import { compareSchemas, rewriteHead, rewriteTrigger, withoutSchema } from '../../compare';
import type { MetaDriver } from '../../drivers/common';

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
