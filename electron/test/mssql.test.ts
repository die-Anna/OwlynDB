/* SQL-Server-Treiber gegen den Test-Container: Genauigkeit (decimal, datetime2, datetimeoffset, real), Systemversionierung
   (History-Tabelle, versteckte Periodenspalten), Schemas nur mit Routinen, indizierte und verschlüsselte Views, Trigger-Zähler
   beim Speichern, Aliastypen in der Suche, FOR JSON-Hinweis, Plan für CREATE PROCEDURE, Export-Abbruch, Dump eines Schemas
   ungleich dbo (Views, Routinen, Trigger ohne Schema im Text) für einen Benutzer mit Standardschema dbo, Editor-Skript dazu.
   Vorher: npm run testdb:up. Aufruf: npm run test:mssql */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ConnectionInput, JobStatus } from '../../shared/api-types';
import { pickStatements } from '../../shared/query-pick';
import { ConnectionStore } from '../connection-store';
import { Manager } from '../manager';
import { assertTestContainers } from './guard';

const dir = mkdtempSync(path.join(os.tmpdir(), 'dbv-ms-'));
const store = new ConnectionStore(path.join(dir, 'c.json'), { encrypt: (s) => 'x' + s, decrypt: (s) => s.slice(1) });
let nextFile = '';
const m = new Manager(store, { pickFile: async () => null, saveFile: async () => nextFile, showInFolder: () => undefined }, 0);

let failed = 0;
async function step(name: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FEHL ${name}\n       ${(e as Error).message.split('\n').join('\n       ')}`);
  }
}

const PORT = 15433;
const input: ConnectionInput = { name: 'mssql', dialect: 'mssql', host: '127.0.0.1', port: PORT, user: 'sa', password: 'Dbviewer-Test1', options: { trustServerCertificate: true } };

async function waitJob(id: string): Promise<JobStatus> {
  for (;;) {
    const s = await m.jobStatus(id);
    if (s.state !== 'running') return s;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function run(connectionId: string, db: string | undefined, sqls: string[]): Promise<{ rows: unknown[][]; messages: string[] }[]> {
  const { sessionId } = await m.openSession(connectionId, db);
  try {
    const out: { rows: unknown[][]; messages: string[] }[] = [];
    for (const sql of sqls) {
      const r = await m.runQuery(sessionId, [{ sql, offset: 0 }], 100);
      if (r.statements[0]?.error) throw new Error(`${sql.slice(0, 100)}: ${r.statements[0].error}`);
      out.push({ rows: r.results[0]?.rows ?? [], messages: r.messages });
    }
    return out;
  } finally {
    await m.closeSession(sessionId);
  }
}
const scalar = async (id: string, db: string, sql: string) => (await run(id, db, [sql]))[0].rows[0]?.[0];

/**
 * Dump eines Schemas ungleich dbo, dessen Views, Routinen und Trigger ohne Schema im Text gespeichert sind (angelegt von einem
 * Benutzer mit diesem Standardschema), eingespielt von einem Benutzer mit Standardschema dbo: alles landet im Schema der Quelle.
 */
async function schemaDump(sa: string) {
  console.log('\nSchema ungleich dbo: Views, Routinen und Trigger ohne Schema im Text');
  const x = 'mssql_werk';
  const y = 'mssql_werk_y';
  const login = 'dbv_werk';
  const dropDb = (name: string) => `IF DB_ID('${name}') IS NOT NULL BEGIN ALTER DATABASE [${name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${name}]; END`;
  const dropLogin = `IF SUSER_ID('${login}') IS NOT NULL DROP LOGIN [${login}]`;
  /** Objekte je Schema im Ziel: „schema.name“ */
  const names = async (db: string, where: string) =>
    (await run(sa, db, [`SELECT s.name + '.' + o.name FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id WHERE o.is_ms_shipped = 0 AND ${where} ORDER BY 1`]))[0].rows.map((r) => String(r[0]));
  const file = path.join(dir, 'werk.sql');
  let text = '';
  /** Verbindung des Benutzers mit Standardschema werk */
  let owner = '';

  await step('Quelle: Benutzer mit Standardschema werk legt alles ohne Schema an', async () => {
    await run(sa, 'master', [dropDb(x), dropDb(y), dropLogin, `CREATE DATABASE [${x}]`, `CREATE LOGIN [${login}] WITH PASSWORD = '${input.password}', CHECK_POLICY = OFF`]);
    await run(sa, x, ['CREATE SCHEMA werk', `CREATE USER [${login}] FOR LOGIN [${login}] WITH DEFAULT_SCHEMA = werk`, `ALTER ROLE db_owner ADD MEMBER [${login}]`]);
    owner = (await store.save({ ...input, name: 'mssql werk', user: login })).id;
    await run(owner, x, [
      'CREATE TABLE person (nr int PRIMARY KEY, name varchar(40) NOT NULL)',
      'CREATE TABLE schicht (id int PRIMARY KEY, nr int NOT NULL, tag date NOT NULL)',
      'CREATE TABLE zulage (id int PRIMARY KEY, betrag decimal(9,2) NOT NULL)',
      'CREATE TABLE protokoll (id int IDENTITY PRIMARY KEY, hinweis varchar(40) NOT NULL)',
      // wie gemeldet: Spaltenliste im Kopf, Tabellen im Rumpf ohne Schema, Komma-Join
      'CREATE VIEW v_plan (tag, name) AS SELECT s.tag, p.name FROM schicht s, person p WHERE s.nr = p.nr',
      'CREATE VIEW v_oben AS SELECT tag, name FROM v_plan',
      'CREATE FUNCTION f_anzahl() RETURNS int AS BEGIN RETURN (SELECT COUNT(*) FROM zulage) END',
      'CREATE PROCEDURE p_zaehl AS SELECT COUNT(*) AS n FROM protokoll',
      "CREATE TRIGGER /* Protokoll */ tr_zulage ON zulage AFTER INSERT AS INSERT INTO protokoll (hinweis) SELECT 'neu' FROM inserted",
      "INSERT INTO person VALUES (1, 'Kunde 0001'), (2, 'Kunde 0002')",
      "INSERT INTO schicht VALUES (1, 1, '2025-01-06'), (2, 2, '2025-01-06'), (3, 1, '2025-01-07')",
      'INSERT INTO zulage VALUES (1, 12.50), (2, 20)',
    ]);
    // umbenannt und ins Schema verschoben: gespeichert bleibt „CREATE VIEW dbo.v_alt“
    await run(sa, x, ['CREATE VIEW dbo.v_alt AS SELECT 1 AS x', "EXEC sp_rename 'dbo.v_alt', 'v_neu'", 'ALTER SCHEMA werk TRANSFER dbo.v_neu']);
    assert.deepEqual(await names(x, "o.type IN ('U', 'V', 'P', 'FN', 'TR') AND s.name <> 'werk'"), [], 'alles im Schema werk');
    assert.match(await m.getDdl({ connectionId: sa, database: x, schema: 'werk', name: 'v_plan', kind: 'view' }), /^CREATE VIEW v_plan /, 'Text ohne Schema gespeichert');
  });

  await step('Dump: Schema und Name im Kopf, bei Triggern auch die Tabelle; Hinweis zur Grenze', async () => {
    nextFile = file;
    const objects = await m.listObjects(sa, x, 'werk');
    const pick = (kind: string) => objects.filter((o) => (o.kind === 'view') === (kind === 'view')).map((o) => ({ schema: 'werk', name: o.name }));
    const s = await waitJob(
      (await m.startDump({ connectionId: sa, database: x, tables: pick('table'), views: pick('view'), structure: true, data: true, dropFirst: true, targetDialect: 'mssql', rowsPerInsert: 100, baseName: 'x', routines: true }))!,
    );
    assert.equal(s.state, 'done', s.error);
    assert.deepEqual(s.log, [], s.log.join(' | '));
    text = readFileSync(file, 'utf8');
    assert.match(text, /^CREATE OR ALTER VIEW \[werk\]\.\[v_plan\] \(tag, name\) AS SELECT s\.tag, p\.name FROM schicht s, person p /m);
    assert.match(text, /^CREATE OR ALTER VIEW \[werk\]\.\[v_neu\] AS SELECT 1 AS x/m, 'Name aus dem Katalog, nicht der alte aus dem Text');
    assert.match(text, /^CREATE OR ALTER FUNCTION \[werk\]\.\[f_anzahl\]\(\) /m);
    assert.match(text, /^CREATE OR ALTER PROCEDURE \[werk\]\.\[p_zaehl\] AS /m);
    assert.match(text, /^CREATE OR ALTER TRIGGER \/\* Protokoll \*\/ \[werk\]\.\[tr_zulage\] ON \[werk\]\.\[zulage\] AFTER INSERT AS INSERT INTO protokoll /m);
    assert.match(text, /^-- .*ALTER USER \[benutzer\] WITH DEFAULT_SCHEMA = \[werk\];$/m);
    assert.ok(!/^CREATE (OR ALTER )?(VIEW|FUNCTION|PROCEDURE|TRIGGER) (?!\[werk\]\.|\/\*)/m.test(text), 'kein Kopf ohne Schema');
  });

  await step('als Benutzer mit Standardschema dbo in eine leere Datenbank einspielen: alles im Schema werk', async () => {
    assert.equal(await scalar(sa, 'master', 'SELECT SCHEMA_NAME()'), 'dbo');
    const imp = await waitJob(await m.startImport({ connectionId: sa, database: y, createDatabase: true, file, stopOnError: true, transaction: true, skipUse: true }));
    assert.equal(imp.state, 'done', imp.error);
    assert.deepEqual(await names(y, "o.type IN ('V', 'P', 'FN', 'TR')"), ['werk.f_anzahl', 'werk.p_zaehl', 'werk.tr_zulage', 'werk.v_neu', 'werk.v_oben', 'werk.v_plan']);
    assert.deepEqual(await names(y, "o.type = 'U'"), ['werk.person', 'werk.protokoll', 'werk.schicht', 'werk.zulage']);
    assert.equal(await scalar(sa, y, "SELECT OBJECT_SCHEMA_NAME(parent_id) + '.' + OBJECT_NAME(parent_id) FROM sys.triggers WHERE name = 'tr_zulage'"), 'werk.zulage');
    // die Rümpfe ohne Schema finden ihre Tabellen im Schema des Objekts
    assert.equal(Number(await scalar(sa, y, 'SELECT COUNT(*) FROM werk.v_oben')), 3);
    assert.equal(Number(await scalar(sa, y, 'SELECT werk.f_anzahl()')), 2);
    assert.equal(Number(await scalar(sa, y, 'EXEC werk.p_zaehl')), 2, 'Protokoll: zwei Zeilen aus der Quelle (der Trigger kommt erst nach den Daten)');
    await run(sa, y, ['INSERT INTO werk.zulage VALUES (3, 5)']);
    assert.equal(Number(await scalar(sa, y, 'EXEC werk.p_zaehl')), 3, 'Trigger schreibt ins Protokoll');
  });

  await step('noch einmal in dieselbe Datenbank (DROP vorab mit Schema)', async () => {
    const imp = await waitJob(await m.startImport({ connectionId: sa, database: y, createDatabase: false, file, stopOnError: true, transaction: true, skipUse: true }));
    assert.equal(imp.state, 'done', imp.error);
    assert.equal(Number(await scalar(sa, y, "SELECT COUNT(*) FROM sys.objects WHERE is_ms_shipped = 0 AND type IN ('V', 'P', 'FN', 'TR') AND schema_id = SCHEMA_ID('werk')")), 6);
    assert.equal(Number(await scalar(sa, y, 'SELECT COUNT(*) FROM werk.zulage')), 2);
  });

  await step('Grenze: dynamisches SQL im Rumpf richtet sich nach dem Standardschema des Aufrufers', async () => {
    await run(sa, y, ["CREATE PROCEDURE werk.p_dyn AS EXEC('SELECT COUNT(*) AS n FROM zulage')", `CREATE USER [${login}] FOR LOGIN [${login}] WITH DEFAULT_SCHEMA = werk`, `ALTER ROLE db_owner ADD MEMBER [${login}]`]);
    await assert.rejects(run(sa, y, ['EXEC werk.p_dyn']), /zulage/, 'Standardschema dbo: zulage nicht gefunden');
    assert.equal(Number(await scalar(owner, y, 'EXEC werk.p_dyn')), 2, 'Standardschema werk: gefunden');
  });

  await step('Editor-Skript mit Standardschema dbo ausführen (F5): ändert die Routine im Schema werk, legt nichts in dbo an', async () => {
    const base = { connectionId: sa, database: x, schema: 'werk' };
    const proc = await m.getRoutineDdl({ ...base, name: 'p_zaehl', kind: 'procedure' });
    const trg = await m.getRoutineDdl({ ...base, name: 'tr_zulage', kind: 'trigger', table: 'zulage' });
    assert.equal(proc, 'CREATE OR ALTER PROCEDURE [werk].[p_zaehl] AS SELECT COUNT(*) AS n FROM protokoll\nGO\n');
    assert.match(trg, /^CREATE OR ALTER TRIGGER \/\* Protokoll \*\/ \[werk\]\.\[tr_zulage\] ON \[werk\]\.\[zulage\] AFTER INSERT AS INSERT INTO protokoll /);
    // geändert ausführen (ohne GO: run schickt einen Batch)
    const batch = (s: string) => s.replace(/\nGO\n$/, '');
    await run(sa, x, [batch(proc).replace('COUNT(*)', 'COUNT(*) + 100'), batch(trg).replace("'neu'", "'neu2'")]);
    assert.deepEqual(await names(x, "o.type IN ('P', 'FN', 'TR') AND s.name <> 'werk'"), [], 'keine zweite Routine in dbo');
    assert.equal(Number(await scalar(sa, x, "SELECT COUNT(*) FROM sys.triggers WHERE parent_id = OBJECT_ID('werk.zulage')")), 1);
    await run(sa, x, ['INSERT INTO werk.zulage VALUES (9, 1)']);
    assert.equal(Number(await scalar(sa, x, 'EXEC werk.p_zaehl')), 103, 'geänderte Prozedur: zwei Zeilen aus der Anlage, eine vom Trigger, plus 100');
    assert.equal(await scalar(sa, x, 'SELECT TOP 1 hinweis FROM werk.protokoll ORDER BY id DESC'), 'neu2', 'geänderter Trigger');
  });

  await step('aufräumen', async () => {
    // erst die Verbindungen des Logins schließen: ein angemeldetes Login lässt sich nicht löschen
    await m.disconnect(owner);
    await run(sa, 'master', [dropDb(x), dropDb(y), dropLogin]);
  });
}

async function main() {
  assertTestContainers([{ name: 'mssql', host: '127.0.0.1', port: PORT }]);
  const id = (await store.save(input)).id;
  const db = 'mssql_x';
  const obj = (name: string, schema = 'dbo') => ({ connectionId: id, database: db, schema, name, kind: 'table' as const });
  console.log('\nSQL Server');

  await step('Testdatenbank anlegen', async () => {
    await run(id, 'master', [`IF DB_ID('${db}') IS NOT NULL BEGIN ALTER DATABASE [${db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${db}]; END`, `CREATE DATABASE [${db}]`]);
    await run(id, db, [
      'CREATE TABLE p (id int IDENTITY(1,1) PRIMARY KEY, d decimal(38,10) NULL, m money NULL, dt datetime2(7) NULL, t time(7) NULL, dto datetimeoffset(7) NULL, r real NULL, c varchar(20) NULL, n nvarchar(20) NULL)',
      "INSERT INTO p (d, m, dt, t, dto, r, c, n) VALUES (12345678901234567890.1234567890, 123456.7890, '2024-06-01 10:00:00.1234567', '10:00:00.1234567', '2024-06-01 10:00:00.1234567 +02:00', 3.14, 'abc', N'Öl')",
    ]);
  });

  await step('F061/F062/F250: Tabellenansicht liest decimal, datetime2, datetimeoffset und real exakt', async () => {
    const r = await m.fetchTable({ object: obj('p'), limit: 10, offset: 0, sort: [] });
    const col = (n: string) => r.columns.findIndex((c) => c.name === n);
    const row = r.rows[0];
    assert.equal(row[col('d')], '12345678901234567890.1234567890');
    assert.equal(row[col('m')], '123456.7890');
    assert.equal(row[col('dt')], '2024-06-01 10:00:00.1234567');
    assert.equal(row[col('t')], '10:00:00.1234567');
    assert.equal(row[col('dto')], '2024-06-01 10:00:00.1234567 +02:00');
    assert.equal(row[col('r')], '3.14');
    // Typ und Zahl-Kennzeichen wie in der Tabelle, obwohl als Text gelesen
    assert.equal(r.columns[col('d')].typeName, 'decimal(38,10)');
    assert.equal(r.columns[col('d')].numeric, true);
    assert.match(r.sql, /CONVERT\(varchar\(50\), \[d\]\) AS \[d\]/);
  });

  // Review 25.12.2026, #29
  await step('Tabellenansicht sortiert money, numeric(18,0) und datetimeoffset nach dem Wert, auch beim Blättern', async () => {
    await run(id, db, [
      'CREATE TABLE sortiert (id numeric(18,0) PRIMARY KEY, betrag money NOT NULL, am datetimeoffset(0) NOT NULL)',
      "INSERT INTO sortiert VALUES (9, 9, '2024-06-01 12:00:00 +05:00'), (10, 10, '2024-06-01 09:00:00 +00:00'), " +
        "(100, 100, '2024-06-01 08:00:00 -02:00')",
    ]);
    const ids = async (column: string, extra: { limit?: number; offset?: number; where?: string } = {}) => {
      const r = await m.fetchTable({ object: obj('sortiert'), limit: 10, offset: 0, sort: [{ column, dir: 'asc' }], ...extra });
      return r.rows.map((x) => Number(x[0]));
    };
    assert.deepEqual(await ids('id'), [9, 10, 100]);
    assert.deepEqual(await ids('betrag'), [9, 10, 100]);
    // Zeitpunkte 07:00, 09:00 und 10:00 UTC
    assert.deepEqual(await ids('am'), [9, 10, 100]);
    assert.deepEqual(await ids('betrag', { limit: 2, offset: 1 }), [10, 100]);
    // die Bedingung darf die Tabelle weiter beim Namen nennen
    assert.deepEqual(await ids('id', { where: 'sortiert.id > 9' }), [10, 100]);
  });

  await step('F062/F250/F061: freie Abfrage – Nachkommastellen bis 100 ns, real kurz, Hinweis bei gerundeten Dezimalzahlen', async () => {
    const [{ rows, messages }] = await run(id, db, ['SELECT d, dt, t, dto, r FROM p']);
    assert.equal(rows[0][1], '2024-06-01 10:00:00.1234567');
    assert.equal(rows[0][2], '10:00:00.1234567');
    assert.equal(rows[0][3], '2024-06-01 08:00:00.1234567 +00:00');
    assert.equal(rows[0][4], '3.14');
    assert.ok(messages.some((x) => /Gerundet: d \(decimal\(38,10\)\)/.test(x)), messages.join(' | '));
  });

  await step('F061: Dump und Einspielen – Werte kommen exakt an', async () => {
    const file = path.join(dir, 'p.sql');
    nextFile = file;
    const dumpId = await m.startDump({ connectionId: id, database: db, tables: [{ schema: 'dbo', name: 'p' }], views: [], structure: true, data: true, dropFirst: true, targetDialect: 'mssql', rowsPerInsert: 100, baseName: 'x' });
    const s = await waitJob(dumpId!);
    assert.equal(s.state, 'done', s.error);
    await run(id, 'master', ["IF DB_ID('mssql_y') IS NOT NULL BEGIN ALTER DATABASE [mssql_y] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [mssql_y]; END"]);
    const imp = await waitJob(await m.startImport({ connectionId: id, database: 'mssql_y', createDatabase: true, file, stopOnError: true, transaction: true, skipUse: true }));
    assert.equal(imp.state, 'done', imp.error);
    for (const c of ['d', 'm', 'dt', 't', 'dto', 'r']) {
      assert.equal(await scalar(id, 'mssql_y', `SELECT CONVERT(varchar(50), ${c}, 121) FROM p`), await scalar(id, db, `SELECT CONVERT(varchar(50), ${c}, 121) FROM p`), c);
    }
  });

  await step('F065/F066: Systemversionierung – History-Tabelle unsichtbar, versteckte Periodenspalten im Dump', async () => {
    await run(id, db, [
      'CREATE TABLE tv (id int PRIMARY KEY, v int NULL, vf datetime2 GENERATED ALWAYS AS ROW START HIDDEN NOT NULL, vt datetime2 GENERATED ALWAYS AS ROW END HIDDEN NOT NULL, PERIOD FOR SYSTEM_TIME (vf, vt)) WITH (SYSTEM_VERSIONING = ON (HISTORY_TABLE = dbo.tv_hist))',
      'INSERT INTO tv (id, v) VALUES (1, 10), (2, 20)',
      'UPDATE tv SET v = 11 WHERE id = 1',
    ]);
    const objects = await m.listObjects(id, db, 'dbo');
    assert.ok(objects.some((o) => o.name === 'tv'));
    assert.ok(!objects.some((o) => o.name === 'tv_hist'), 'History-Tabelle sichtbar');
    const er = await m.erModel(id, db, 'dbo');
    assert.ok(!er.tables.some((t) => t.name === 'tv_hist'));
    const info = await m.describeTable(obj('tv'));
    assert.match(info.special ?? '', /versioniert/);
    assert.ok(info.columns.find((c) => c.name === 'vf')?.hidden, 'versteckte Spalte');
    // Tabellenansicht zeigt die versteckten Spalten mit
    const r = await m.fetchTable({ object: obj('tv'), limit: 10, offset: 0, sort: [] });
    assert.ok(r.columns.some((c) => c.name === 'vf'));
    const file = path.join(dir, 'tv.sql');
    nextFile = file;
    const s = await waitJob((await m.startDump({ connectionId: id, database: db, tables: [{ schema: 'dbo', name: 'tv' }], views: [], structure: true, data: true, dropFirst: false, targetDialect: 'mssql', rowsPerInsert: 100, baseName: 'x' }))!);
    assert.equal(s.state, 'done', s.error);
    assert.ok(s.log.some((l) => /versioniert/.test(l)), s.log.join(' | '));
    const imp = await waitJob(await m.startImport({ connectionId: id, database: 'mssql_y', createDatabase: false, file, stopOnError: true, transaction: true, skipUse: true }));
    assert.equal(imp.state, 'done', imp.error);
    assert.equal(Number(await scalar(id, 'mssql_y', 'SELECT COUNT(*) FROM tv WHERE vf IS NOT NULL')), 2);
  });

  await step('F064: Schema nur mit einer Prozedur erscheint', async () => {
    await run(id, db, ['CREATE SCHEMA nurproc']);
    await run(id, db, ['CREATE PROCEDURE nurproc.p AS SELECT 1']);
    assert.ok((await m.listSchemas(id, db)).includes('nurproc'));
  });

  await step('F068/F069: verschlüsselte View wirft, indizierte View bringt ihre Indizes mit', async () => {
    await run(id, db, ['CREATE VIEW v_enc WITH ENCRYPTION AS SELECT 1 AS x']);
    await assert.rejects(m.getDdl({ connectionId: id, database: db, schema: 'dbo', name: 'v_enc', kind: 'view' }), /nicht lesbar/);
    await run(id, db, ['CREATE TABLE base (id int NOT NULL PRIMARY KEY, v int NOT NULL)', 'INSERT INTO base VALUES (1, 1)']);
    await run(id, db, ['CREATE VIEW dbo.v_ix WITH SCHEMABINDING AS SELECT id, v FROM dbo.base', 'CREATE UNIQUE CLUSTERED INDEX ix_v_ix ON dbo.v_ix (id)']);
    const ddl = await m.getDdl({ connectionId: id, database: db, schema: 'dbo', name: 'v_ix', kind: 'view' });
    assert.match(ddl, /CREATE UNIQUE CLUSTERED INDEX \[ix_v_ix\] ON \[dbo\]\.\[v_ix\] \(\[id\]\)/);
    const file = path.join(dir, 'vix.sql');
    nextFile = file;
    const s = await waitJob((await m.startDump({ connectionId: id, database: db, tables: [{ schema: 'dbo', name: 'base' }], views: [{ schema: 'dbo', name: 'v_ix' }, { schema: 'dbo', name: 'v_enc' }], structure: true, data: true, dropFirst: true, targetDialect: 'mssql', rowsPerInsert: 100, baseName: 'x' }))!);
    assert.equal(s.state, 'done', s.error);
    assert.ok(s.log.some((l) => /v_enc übersprungen/.test(l)), s.log.join(' | '));
    const imp = await waitJob(await m.startImport({ connectionId: id, database: 'mssql_y', createDatabase: false, file, stopOnError: true, transaction: true, skipUse: true }));
    assert.equal(imp.state, 'done', imp.error);
    assert.equal(Number(await scalar(id, 'mssql_y', "SELECT COUNT(*) FROM sys.indexes WHERE object_id = OBJECT_ID('dbo.v_ix') AND type > 0")), 1, 'Index der View im Ziel');
  });

  await step('F071: Speichern mit Trigger ohne SET NOCOUNT ON', async () => {
    await run(id, db, ['CREATE TABLE tr (id int PRIMARY KEY, n int NULL)', 'CREATE TABLE tr_log (id int IDENTITY PRIMARY KEY, msg varchar(20))', 'INSERT INTO tr VALUES (1, 1)']);
    await run(id, db, ["CREATE TRIGGER tr_upd ON tr AFTER UPDATE AS INSERT INTO tr_log (msg) VALUES ('a'), ('b')"]);
    const r = await m.applyChanges({ object: obj('tr'), changes: [{ kind: 'update', key: { id: 1 }, values: { n: 2 }, original: { n: 1 } }], preview: false });
    assert.equal(r.applied, 1);
    assert.equal(Number(await scalar(id, db, 'SELECT n FROM tr WHERE id = 1')), 2);
  });

  await step('F255: Spaltensuche nennt Aliastypen der Zieldatenbank', async () => {
    await run(id, db, ['CREATE TYPE dbo.plz2 FROM varchar(10)', 'CREATE TABLE adr (id int PRIMARY KEY, plz_code dbo.plz2 NULL)']);
    const hits = await m.searchObjects(id, 'plz_code');
    const hit = hits.hits.find((h) => h.kind === 'column' && h.column === 'plz_code');
    assert.ok(hit, JSON.stringify(hits.hits));
    assert.equal(hit.dataType, 'plz2');
  });

  await step('F258: FOR JSON – Hinweis in den Meldungen', async () => {
    const [{ messages }] = await run(id, db, ['SELECT id FROM p FOR JSON PATH']);
    assert.ok(messages.some((x) => /FOR JSON/.test(x)), messages.join(' | '));
  });

  await step('F074: geschätzter Plan für CREATE OR ALTER PROCEDURE – Sitzung bleibt', async () => {
    const { sessionId } = await m.openSession(id, db);
    try {
      const plan = await m.explainQuery(sessionId, [{ sql: 'CREATE OR ALTER PROCEDURE dbo.p_plan AS SELECT COUNT(*) FROM p', offset: 0 }], false);
      assert.ok(!plan.statements.some((s) => /Sitzungszustand verloren/.test(s.error ?? '')), JSON.stringify(plan.statements.map((s) => s.error)));
      const r = await m.runQuery(sessionId, [{ sql: 'SELECT 1', offset: 0 }], 10);
      assert.ok(!r.statements[0].error, r.statements[0].error);
      // vom Nutzer gesetztes SHOWPLAN: kein „Verbindung verloren“
      const r2 = await m.runQuery(sessionId, [{ sql: 'SET SHOWPLAN_XML ON', offset: 0 }], 10);
      assert.ok(!r2.statements[0].error, r2.statements[0].error);
      const r3 = await m.runQuery(sessionId, [{ sql: 'SELECT 2', offset: 0 }], 10);
      assert.ok(!r3.statements[0].error, r3.statements[0].error);
      await m.runQuery(sessionId, [{ sql: 'SET SHOWPLAN_XML OFF', offset: 0 }], 10);
    } finally {
      await m.closeSession(sessionId);
    }
  });

  await step('F075: Export bricht bei Schreibfehler ab, Anfrage beendet', async () => {
    const { sessionId } = await m.openSession(id, db);
    try {
      nextFile = path.join(dir, 'gibt-es-nicht', 'x.csv');
      const t0 = Date.now();
      await assert.rejects(m.exportQuery(sessionId, { sql: "SELECT TOP (2000000) REPLICATE('x', 2000) AS pad FROM sys.all_objects a CROSS JOIN sys.all_objects b", offset: 0 }, 0, { format: 'csv', baseName: 'x' }));
      assert.ok(Date.now() - t0 < 15_000, `Export brauchte ${Date.now() - t0} ms`);
    } finally {
      await m.closeSession(sessionId);
    }
    await new Promise((r) => setTimeout(r, 500));
    const running = await scalar(id, db, "SELECT COUNT(*) FROM sys.dm_exec_requests r CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) t WHERE t.text LIKE '%REPLICATE(''x'', 2000) AS pad%' AND r.session_id <> @@SPID");
    assert.equal(Number(running), 0, 'Anfrage läuft auf dem Server weiter');
  });

  // Review 25.12.2026, #31
  await step('Abfrage-Tab: „alles“ läuft als Batch – Variablen, RETURN, PRINT, Zeilengrenze', async () => {
    await run(id, db, ['CREATE TABLE kunden (id int PRIMARY KEY, alt int NOT NULL)', 'INSERT INTO kunden VALUES (1, 1), (2, 0), (3, 0)']);
    const { sessionId } = await m.openSession(id, db);
    try {
      const all = (text: string, maxRows = 100) =>
        m.runQuery(sessionId, pickStatements({ text, mode: 'all', cursor: 0, dialect: 'mssql' })!.input, maxRows);
      const vars = await all("DECLARE @x int = 5;\nPRINT 'vorher';\nSELECT @x AS x;\nSELECT id FROM kunden ORDER BY id;", 2);
      assert.equal(vars.statements[0].error, undefined);
      assert.deepEqual(vars.results.map((s) => [s.rows.map((r) => Number(r[0])), s.truncated]), [[[5], false], [[1, 2], true]]);
      assert.ok(vars.messages.includes('vorher'), vars.messages.join(' | '));
      const guarded = await all("IF DB_NAME() <> 'test' RETURN;\nDELETE FROM kunden WHERE alt = 1;");
      assert.equal(guarded.statements[0].error, undefined);
      assert.equal(Number(await scalar(id, db, 'SELECT COUNT(*) FROM kunden')), 3, 'RETURN beendet den ganzen Batch');
    } finally {
      await m.closeSession(sessionId);
    }
  });

  await step('Fehler im Batch: Zeile, alle Meldungen und die Ergebnisse bleiben', async () => {
    const { sessionId } = await m.openSession(id, db);
    try {
      const insert = 'INSERT INTO kunden VALUES (1, 0);\nINSERT INTO kunden VALUES (2, 0);';
      const text = `SELECT id FROM kunden WHERE id = 1;\n${insert}\nSELECT 7 AS x;`;
      const r = await m.runQuery(sessionId, [{ sql: text, offset: 0 }], 100);
      const [s] = r.statements;
      assert.equal(s.error?.match(/PRIMARY KEY/g)?.length, 2, s.error);
      assert.deepEqual(r.results.map((x) => Number(x.rows[0][0])), [1, 7]);
      assert.equal(s.resultSets, 2);
      const bad = await m.runQuery(sessionId, [{ sql: 'SELECT 1 AS a;\n\nSELECT * FROM nichtda;', offset: 0 }], 100);
      assert.equal(bad.results.length, 1);
      const [from, to] = bad.statements[0].errorRanges![0];
      assert.equal(bad.statements[0].sql.slice(from, to), 'nichtda');
    } finally {
      await m.closeSession(sessionId);
    }
  });

  await step('CREATE hinter einer anderen Anweisung: Hinweis auf GO an der Meldung', async () => {
    const { sessionId } = await m.openSession(id, db);
    try {
      const fn = 'SELECT 1; CREATE FUNCTION f_go() RETURNS int AS BEGIN RETURN 1 END';
      for (const sql of ['SELECT 1;\nCREATE VIEW v_go AS SELECT 1 AS a', fn]) {
        const r = await m.runQuery(sessionId, [{ sql, offset: 0 }], 10);
        assert.match(r.statements[0].error ?? '', /first statement in a query batch\. Davor eine Zeile mit GO setzen/, sql);
      }
    } finally {
      await m.closeSession(sessionId);
    }
  });

  // Review 25.12.2026, #72
  await step('Zähler je Anweisung statt einer Summe, ohne die der Ergebnismengen', async () => {
    const { sessionId } = await m.openSession(id, db);
    const out = async (sql: string) => {
      const r = await m.runQuery(sessionId, [{ sql, offset: 0 }], 10);
      assert.equal(r.statements[0].error, undefined, sql);
      const s = r.statements[0];
      return [s.resultSets, s.rowsAffected, s.rowCounts];
    };
    const none = 'DELETE FROM kunden WHERE id < 0';
    try {
      assert.deepEqual(await out(`DECLARE @x int = 1; ${none}`), [0, undefined, [1, 0]]);
      assert.deepEqual(await out(`DECLARE @x int = 1; SELECT @x = id FROM kunden; ${none}`), [0, undefined, [1, 3, 0]]);
      assert.equal((await m.listHistory({}))[0].info, 'Betroffene Zeilen je Anweisung: 1, 3, 0');
      assert.deepEqual(await out(none), [0, 0, undefined]);
      assert.deepEqual(await out(`SELECT id FROM kunden; ${none}`), [1, 0, undefined]);
      assert.equal((await m.listHistory({}))[0].info, '3 Zeilen · 0 Zeilen betroffen');
      assert.deepEqual(await out('SELECT id FROM kunden; SELECT id FROM kunden WHERE id < 0'), [2, undefined, undefined]);
      assert.deepEqual(await out(`UPDATE kunden SET id = id OUTPUT inserted.id; ${none}`), [1, 0, undefined]);
      assert.deepEqual(await out(`SELECT id FROM kunden FOR JSON PATH; ${none}`), [1, 0, undefined]);
      assert.deepEqual(await out(`SET NOCOUNT ON; ${none}`), [0, undefined, undefined]);
      assert.deepEqual(await out(`SET NOCOUNT ON; SELECT 1 AS a; SET NOCOUNT OFF; ${none}`), [1, 0, undefined]);
    } finally {
      await m.closeSession(sessionId);
    }
  });

  await step('Nur lesen: Schreibversuch hinter „;“ im Batch – nichts läuft', async () => {
    const ro = (await store.save({ ...input, name: 'nur lesen', options: { ...input.options, readOnly: true } })).id;
    const { sessionId } = await m.openSession(ro, db);
    try {
      for (const sql of ['SELECT 1; DELETE FROM kunden', 'SELECT 1; REVERT']) {
        const r = await m.runQuery(sessionId, [{ sql, offset: 0 }], 10);
        assert.match(r.statements[0].error ?? '', /^Nur lesen/, sql);
        assert.equal(r.results.length, 0);
      }
      const reading = ';DECLARE @x int = 1;\nSELECT COUNT(*) AS n FROM kunden WHERE id >= @x;';
      const ok = await m.runQuery(sessionId, [{ sql: reading, offset: 0 }], 10);
      assert.equal(ok.statements[0].error, undefined);
      assert.equal(Number(ok.results[0].rows[0][0]), 3);
    } finally {
      await m.closeSession(sessionId);
    }
  });

  await schemaDump(id);

  await m.shutdown();
  console.log(failed ? `\n${failed} Fehler` : '\nalles ok');
  process.exit(failed ? 1 : 0);
}

void main();
