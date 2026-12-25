import type { Dialect, RoutineInfo } from '../shared/api-types';
import { commentText, quoteIdent } from '../shared/sql-util';

const KEYWORD: Record<RoutineInfo['kind'], string> = { procedure: 'PROCEDURE', function: 'FUNCTION', trigger: 'TRIGGER' };

/**
 * SQL Server speichert den Text der letzten Anweisung – auch „ALTER PROCEDURE …“, mit Kommentaren davor. Der Kopf
 * hinter den Kommentaren wird zu CREATE OR ALTER (ab 2016 SP1): legt an, was fehlt, und ändert, was da ist.
 */
export function createOrAlter(ddl: string): string {
  const m = /^((?:\s*(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/))*\s*)(CREATE\s+OR\s+ALTER|CREATE|ALTER)(\s+)(PROC|PROCEDURE|FUNCTION|TRIGGER|VIEW)\b/i.exec(ddl);
  if (!m) return ddl;
  return `${m[1]}CREATE OR ALTER${m[3]}${m[4]}${ddl.slice(m[0].length)}`;
}

/** Leerraum oder Kommentar zwischen zwei Wörtern des Kopfs */
const GAP = String.raw`(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)`;
/** SQL-Server-Bezeichner: [so], "so" oder bloß */
const IDENT = String.raw`(?:\[(?:[^\]]|\]\])*\]|"(?:[^"]|"")*"|[\p{L}\p{N}_@#$]+)`;
const NAME = String.raw`(?:${IDENT}${GAP}*\.${GAP}*)?${IDENT}`;
const MSSQL_HEAD = new RegExp(String.raw`^(${GAP}*)(?:CREATE${GAP}+OR${GAP}+ALTER|CREATE|ALTER)(${GAP}+(?:PROCEDURE|PROC|FUNCTION|TRIGGER|VIEW)${GAP}+)${NAME}`, 'iu');
const MSSQL_TRIGGER_ON = new RegExp(String.raw`^(${GAP}+ON${GAP}+)(${NAME})`, 'iu');

/**
 * SQL Server, Kopf für Dump, Schema-Vergleich und Editor: „CREATE OR ALTER VIEW [schema].[name]“, bei Triggern auch
 * „ON [schema].[tabelle]“ – Schema und Name aus dem Katalog. Gespeichert ist der Text so, wie er einmal ausgeführt wurde:
 * oft ohne Schema (dann legte ihn das Standardschema dessen fest, der ihn anlegte), nach sp_rename bzw. ALTER SCHEMA …
 * TRANSFER sogar mit dem alten Namen.
 * Ohne Schema im Kopf landete das Objekt beim Einspielen im Standardschema des Einspielenden: Views fänden ihre Tabellen
 * nicht (Msg 208), Trigger ihre Tabelle nicht (Msg 8197).
 *
 * Der Rumpf bleibt wörtlich: Steht das Schema im Kopf, sucht SQL Server Namen ohne Schema im Rumpf im Schema des Objekts und
 * danach in dbo – unabhängig vom Standardschema. Ausnahmen (zur Laufzeit, nach dem Standardschema des Aufrufers, wie in der
 * Quelle): dynamisches SQL, EXEC einer Prozedur ohne Schema, DDL im Rumpf.
 *
 * null: Kopf nicht erkannt (der Aufrufer nimmt den Text unverändert und meldet es).
 */
export function mssqlHead(ddl: string, schema: string, name: string, table?: string): string | null {
  const q = (s: string) => quoteIdent('mssql', s);
  const m = MSSQL_HEAD.exec(ddl);
  if (!m) return null;
  let rest = ddl.slice(m[0].length);
  if (table !== undefined && /TRIGGER/i.test(m[2])) {
    const on = MSSQL_TRIGGER_ON.exec(rest);
    if (!on) return null;
    rest = `${on[1]}${q(schema)}.${q(table)}${rest.slice(on[0].length)}`;
  }
  return `${m[1]}CREATE OR ALTER${m[2]}${q(schema)}.${q(name)}${rest}`;
}

/**
 * Text einer Routine zum Ansehen und Ändern im Abfrage-Tab. Ausgeführt wird nichts von selbst; das Skript ist so
 * vorbereitet, dass F5 die Routine ändert (SQL Server CREATE OR ALTER, PostgreSQL CREATE OR REPLACE bei Funktionen,
 * MySQL mit DELIMITER – dort muss die alte Fassung vorher gelöscht werden, die Zeile dafür steht auskommentiert da).
 *
 * SQL Server: Schema und Name im Kopf aus dem Katalog (mssqlHead), der Rumpf wörtlich. Mit dem gespeicherten Kopf änderte F5
 * nicht immer diese Routine: ohne Schema legte es bei anderem Standardschema eine zweite im eigenen Schema an (ein Trigger
 * scheiterte mit Msg 8197 oder hinge an einer gleichnamigen Tabelle dort), nach sp_rename eine zweite unter dem alten Namen –
 * bei einem Trigger liefen dann beide.
 */
export function editorScript(dialect: Dialect, schema: string, r: RoutineInfo, ddl: string): string {
  const q = (s: string) => quoteIdent(dialect, s);
  const kw = KEYWORD[r.kind];
  if (dialect === 'mysql') {
    return (
      `-- MySQL kennt kein CREATE OR REPLACE für ${r.kind === 'trigger' ? 'Trigger' : 'Routinen'}: zum Ändern erst löschen, dann neu anlegen.\n` +
      // Namen mit Zeilenumbruch: hinter dem Umbruch wäre die auskommentierte Zeile wieder lebendiges SQL
      `-- ${commentText(`DROP ${kw} IF EXISTS ${q(r.name)};`)}\n` +
      `DELIMITER ;;\n${ddl.trim()} ;;\nDELIMITER ;\n`
    );
  }
  if (dialect === 'postgres') {
    if (r.kind === 'trigger') {
      return `-- zum Ändern erst löschen, dann neu anlegen:\n-- ${commentText(`DROP TRIGGER IF EXISTS ${q(r.name)} ON ${q(schema)}.${q(r.table ?? '')};`)}\n${ddl.trim()};\n`;
    }
    // pg_get_functiondef liefert schon CREATE OR REPLACE
    return `${ddl.trim()};\n`;
  }
  // SQL Server (ab 2016 SP1): CREATE OR ALTER ändert die bestehende Routine; Kopf nicht erkannt: Text wie gespeichert
  const body = ddl.trim();
  return `${(schema ? mssqlHead(body, schema, r.name, r.table) : null) ?? createOrAlter(body)}\nGO\n`;
}

/**
 * Text für den Dump: optional vorher löschen, dann anlegen. MySQL ohne DEFINER (anderer Server, andere Benutzer)
 * und mit eigenem Trennzeichen, SQL Server je Routine ein eigener Batch.
 */
export function dumpScript(dialect: Dialect, schema: string, r: RoutineInfo, ddl: string, drop: boolean): string {
  const q = (s: string) => quoteIdent(dialect, s);
  const kw = KEYWORD[r.kind];
  if (dialect === 'mysql') {
    const body = ddl.trim().replace(/\s+DEFINER\s*=\s*\S+@\S+/i, '');
    return (drop ? `DROP ${kw} IF EXISTS ${q(r.name)};\n` : '') + `DELIMITER ;;\n${body} ;;\nDELIMITER ;\n`;
  }
  if (dialect === 'postgres') {
    if (r.kind === 'trigger') {
      return (drop ? `DROP TRIGGER IF EXISTS ${q(r.name)} ON ${q(schema)}.${q(r.table ?? '')};\n` : '') + `${ddl.trim()};\n`;
    }
    const args = r.args ?? '';
    return (drop ? `DROP ${kw} IF EXISTS ${q(schema)}.${q(r.name)}(${args});\n` : '') + `${ddl.trim()};\n`;
  }
  // gespeichert ist der Text der letzten Anweisung, womöglich ein ALTER – das scheiterte, wo die Routine fehlt; und oft ohne
  // Schema im Kopf – dann landete sie im Standardschema dessen, der einspielt
  const body = ddl.trim();
  return (drop ? `DROP ${kw} IF EXISTS ${q(schema)}.${q(r.name)};\nGO\n` : '') + `${mssqlHead(body, schema, r.name, r.table) ?? createOrAlter(body)}\nGO\n`;
}
