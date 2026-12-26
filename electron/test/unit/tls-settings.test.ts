/* Reine Logik ohne Datenbank: wann eine Verbindung als „TLS ohne Prüfung des Serverzertifikats“ gilt */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConnectionOptions, Dialect } from '../../../shared/api-types';
import { certError, certMessage, clientCertAlert } from '../../drivers/tls-errors';
import { unverifiedTls, withVerifyDefaults } from '../../../shared/tls-settings';

type Case = [Dialect, ConnectionOptions, boolean];

function check(cases: Case[]) {
  for (const [dialect, o, expected] of cases) assert.equal(unverifiedTls(dialect, o), expected, `${dialect} ${JSON.stringify(o)}`);
}

// Rundgang 25.12.2026, R2
test('Vorgabe: mit HTTPS bei Elasticsearch und mit TLS-Tunnel werden Zertifikat und Hostname geprüft', () => {
  const on = { verifyServer: true, verifyHostname: true };
  assert.deepEqual(withVerifyDefaults('elasticsearch', { ssl: true }), { ssl: true, ...on });
  assert.deepEqual(withVerifyDefaults('elasticsearch', { ssh: true, tunnel: true }), { ssh: true, tunnel: true, ...on });
  for (const d of ['mysql', 'postgres', 'mssql'] as const) {
    assert.deepEqual(withVerifyDefaults(d, { tunnel: true }), { tunnel: true, ...on });
  }
});

test('Vorgabe: ohne HTTPS und Tunnel bleibt die Prüfung aus, auch nach dem Ausschalten oder dem Wechsel des Typs', () => {
  const on = { verifyServer: true, verifyHostname: true };
  assert.deepEqual(withVerifyDefaults('elasticsearch', { ssl: false, ...on }), { ssl: false });
  // der Tunnel zählt bei Elasticsearch nur vor SSH
  assert.deepEqual(withVerifyDefaults('elasticsearch', { tunnel: true }), { tunnel: true });
  assert.deepEqual(withVerifyDefaults('mysql', { ssl: true, ...on }), { ssl: true });
  assert.deepEqual(withVerifyDefaults('postgres', { ssl: true }), { ssl: true });
  const mssql = { encrypt: true, trustServerCertificate: true };
  assert.deepEqual(withVerifyDefaults('mssql', mssql), mssql);
  assert.deepEqual(withVerifyDefaults('mysql', undefined), {});
});

test('gescheiterte Zertifikatsprüfung: die Meldung nennt den passenden Ausweg', () => {
  const says = (text: string, dialect: Dialect, tunnel: boolean, expected: RegExp) =>
    assert.match(certMessage(new Error(text), dialect, tunnel)!, expected);
  const untrusted = /nicht vertrauenswürdig – CA-Datei angeben oder die Prüfung des Serverzertifikats ausschalten/;
  says('self-signed certificate in certificate chain', 'mysql', false, untrusted);
  says('unable to verify the first certificate', 'postgres', true, untrusted);
  // SQL Server (tedious): Text mit Vorspann, der Schalter heißt anders – im Tunnel wie überall
  const mssql = 'Failed to connect to 192.0.2.7:1433 - self-signed certificate';
  says(mssql, 'mssql', false, /CA-Datei angeben oder „Serverzertifikat vertrauen“ einschalten\. \(self-signed certificate\)$/);
  says(mssql, 'mssql', true, /die Prüfung des Serverzertifikats ausschalten/);
  const name = "Hostname/IP does not match certificate's altnames: Host: db.example.org. is not in the cert's altnames: DNS:localhost";
  says(name, 'mysql', true, /passt nicht zum Servernamen – SNI-Name angeben oder die Prüfung des Hostnamens ausschalten/);
  says(name, 'postgres', false, /wie er im Zertifikat steht, oder die Prüfung des Hostnamens ausschalten/);
  says('certificate has expired', 'mysql', false, /abgelaufen – Zertifikat erneuern lassen oder/);
  says('certificate is not yet valid', 'mysql', false, /noch nicht gültig/);
  // alles andere bleibt, wie es ist – auch eine schon übersetzte Meldung
  const translated = 'Serverzertifikat nicht vertrauenswürdig (SELF_SIGNED_CERT_IN_CHAIN)';
  for (const other of ['connect ECONNREFUSED 192.0.2.7:3306', 'tlsv1 alert unknown ca', translated]) {
    const e = new Error(other);
    assert.equal(certError(e, 'mysql', false), e);
  }
});

test('TLS-Alarm zum Client-Zertifikat: erkannt im Wortlaut von OpenSSL (Node) und von BoringSSL (Electron)', () => {
  // Meldungen wie von Node 22.23 (OpenSSL 3.5) und Electron 44.13 (BoringSSL) an einem HAProxy mit „verify required“;
  // der Fehlercode ist 1000 + Nummer des Alarms
  const openssl = (name: string, nr: number) =>
    `00410000:error:0A000${(1000 + nr).toString(16).toUpperCase()}:SSL routines:ssl3_read_bytes:${name}:c:\\ws\\deps\\openssl\\openssl\\ssl\\record\\rec_layer_s3.c:918:SSL alert number ${nr}\n`;
  const boringssl = (name: string, nr: number) =>
    `8870912:error:10000${(1000 + nr).toString(16)}:SSL routines:OPENSSL_internal:${name}:..\\..\\third_party\\boringssl\\src\\ssl\\tls_record.cc:491:SSL alert number ${nr}\n`;
  // TLS 1.3, kein Client-Zertifikat gesendet
  assert.equal(clientCertAlert(openssl('tlsv13 alert certificate required', 116)), 'required');
  assert.equal(clientCertAlert(boringssl('TLSV1_ALERT_CERTIFICATE_REQUIRED', 116)), 'required');
  // Client-Zertifikat einer fremden CA
  assert.equal(clientCertAlert(openssl('tlsv1 alert unknown ca', 48)), 'rejected');
  assert.equal(clientCertAlert(boringssl('TLSV1_ALERT_UNKNOWN_CA', 48)), 'rejected');
  // die übrigen Alarme zum Zertifikat (42–46) tragen es im Namen, hier „abgelaufen“
  assert.equal(clientCertAlert(openssl('ssl/tls alert certificate expired', 45)), 'rejected');
  assert.equal(clientCertAlert(boringssl('SSLV3_ALERT_CERTIFICATE_EXPIRED', 45)), 'rejected');
  // TLS 1.2 ohne Client-Zertifikat: „handshake failure“ kann auch anderes heißen und bleibt unübersetzt
  assert.equal(clientCertAlert(openssl('ssl/tls alert handshake failure', 40)), undefined);
  assert.equal(clientCertAlert(boringssl('SSLV3_ALERT_HANDSHAKE_FAILURE', 40)), undefined);
  // kein Alarm der Gegenseite: Verbindungsfehler, gescheiterte Prüfung des Serverzertifikats
  for (const other of ['connect ECONNREFUSED 192.0.2.7:443', 'self-signed certificate in certificate chain', 'certificate has expired']) {
    assert.equal(clientCertAlert(other), undefined);
  }
});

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
