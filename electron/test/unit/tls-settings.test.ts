/* Reine Logik ohne Datenbank: wann eine Verbindung als „TLS ohne Prüfung des Serverzertifikats“ gilt */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConnectionOptions, Dialect } from '../../../shared/api-types';
import { unverifiedTls } from '../../../shared/tls-settings';

type Case = [Dialect, ConnectionOptions, boolean];

function check(cases: Case[]) {
  for (const [dialect, o, expected] of cases) assert.equal(unverifiedTls(dialect, o), expected, `${dialect} ${JSON.stringify(o)}`);
}

// Rundgang 25.12.2026, R2
test('MySQL und PostgreSQL: TLS ohne Prüfung wird erkannt, unverschlüsselt und geprüft nicht', () => {
  for (const d of ['mysql', 'postgres'] as const) {
    check([
      [d, {}, false],
      [d, { ssl: true }, true],
      [d, { ssl: true, verifyServer: true }, false],
      [d, { ssl: true, caFile: 'ca.crt' }, true],
      // Häkchen eines anderen Typs zählen nicht
      [d, { encrypt: true, trustServerCertificate: true }, false],
    ]);
  }
});

test('TLS-Tunnel: ohne SSH zählt allein seine Prüfung, auch für das innere TLS', () => {
  for (const d of ['mysql', 'postgres', 'mssql'] as const) {
    check([
      [d, { tunnel: true }, true],
      [d, { tunnel: true, verifyServer: true }, false],
      [d, { tunnel: true, verifyServer: true, ssl: true, encrypt: true, trustServerCertificate: true }, false],
    ]);
  }
});

test('SSH: TLS zur Datenbank zählt auch durch die Weiterleitung, mit Tunnel beide Wege', () => {
  check([
    ['mysql', { ssh: true }, false],
    ['mysql', { ssh: true, ssl: true }, true],
    ['postgres', { ssh: true, ssl: true, verifyServer: true }, false],
    ['mysql', { ssh: true, tunnel: true }, true],
    ['mysql', { ssh: true, tunnel: true, verifyServer: true, ssl: true }, false],
    ['mssql', { ssh: true, tunnel: true, verifyServer: true, encrypt: true, trustServerCertificate: true }, true],
    ['mssql', { ssh: true, tunnel: true, verifyServer: true, encrypt: true }, false],
    ['mssql', { ssh: true, tunnel: true, encrypt: false }, true],
  ]);
});

test('SQL Server: „Serverzertifikat vertrauen“ zählt nur mit Verschlüsselung und ohne eigene CA', () => {
  check([
    ['mssql', { encrypt: true, trustServerCertificate: true }, true],
    ['mssql', { encrypt: true }, false],
    ['mssql', { encrypt: false, trustServerCertificate: true }, false],
    // ohne gespeicherten Wert verschlüsselt der Treiber
    ['mssql', { trustServerCertificate: true }, true],
    ['mssql', { encrypt: true, trustServerCertificate: true, caFile: 'ca.crt' }, false],
    // über die SSH-Weiterleitung gilt „vertrauen“ trotz CA
    ['mssql', { encrypt: true, trustServerCertificate: true, caFile: 'ca.crt', ssh: true }, true],
  ]);
});

test('Elasticsearch: HTTPS ohne Prüfung; der Tunnel zählt nur vor SSH', () => {
  check([
    ['elasticsearch', {}, false],
    ['elasticsearch', { ssl: true }, true],
    ['elasticsearch', { ssl: true, verifyServer: true }, false],
    ['elasticsearch', { tunnel: true }, false],
    ['elasticsearch', { tunnel: true, ssl: true, verifyServer: true }, false],
    ['elasticsearch', { ssh: true, tunnel: true }, true],
    ['elasticsearch', { ssh: true }, false],
    ['elasticsearch', { ssh: true, ssl: true }, true],
  ]);
});
