import type { Dialect } from '../../shared/api-types';

const CERT_FAILURE = new RegExp(
  [
    'self[- ]signed certificate',
    'unable to verify the first certificate',
    'unable to get (?:local )?issuer certificate',
    'certificate not trusted',
    "does not match certificate's altnames",
    'certificate has expired',
    'certificate is not yet valid',
  ].join('|'),
  'i',
);

/**
 * Meldung zu einem an der Prüfung des Serverzertifikats gescheiterten Verbindungsaufbau: was war, und was zu tun ist.
 * Erkannt wird der Text von OpenSSL bzw. Node – den Code ersetzen mysql2 und tedious durch eigene. undefined = etwas anderes.
 * tunnel: der TLS-Tunnel wurde geprüft (dort gibt es SNI-Name und „Serverzertifikat“, auch bei SQL Server).
 */
export function certMessage(e: unknown, dialect: Dialect, tunnel: boolean): string | undefined {
  const text = e instanceof Error ? e.message : String(e);
  // SQL Server selbst: kein „Serverzertifikat“-Häkchen, sondern „Serverzertifikat vertrauen“
  const trust = dialect === 'mssql' && !tunnel;
  const off = trust ? '„Serverzertifikat vertrauen“ einschalten' : 'die Prüfung des Serverzertifikats ausschalten';
  const cause = CERT_FAILURE.exec(text);
  if (!cause) return undefined;
  const detail = text.slice(cause.index);
  if (/altnames/.test(cause[0])) {
    const name = tunnel || dialect === 'elasticsearch' ? 'SNI-Name angeben' : 'den Server so angeben, wie er im Zertifikat steht,';
    const skip = trust ? off : 'die Prüfung des Hostnamens ausschalten';
    return `Das Serverzertifikat passt nicht zum Servernamen – ${name} oder ${skip}. (${detail})`;
  }
  if (/expired|not yet valid/i.test(cause[0])) {
    const what = /expired/i.test(cause[0]) ? 'ist abgelaufen' : 'ist noch nicht gültig';
    return `Das Serverzertifikat ${what} – Zertifikat erneuern lassen oder ${off}.`;
  }
  return `Serverzertifikat nicht vertrauenswürdig – CA-Datei angeben oder ${off}. (${detail})`;
}

/** wie certMessage, als Fehler; alles andere unverändert */
export function certError(e: unknown, dialect: Dialect, tunnel: boolean): unknown {
  const m = certMessage(e, dialect, tunnel);
  return m ? new Error(m) : e;
}

/**
 * TLS-Alarm, mit dem die Gegenseite das Client-Zertifikat beanstandet: 'required' = sie verlangt eins und hat keins
 * bekommen, 'rejected' = sie nimmt das gesendete nicht an (fremde CA, abgelaufen …); undefined = etwas anderes.
 * Den Namen des Alarms schreibt OpenSSL (Node) mit Leerzeichen („tlsv13 alert certificate required“), BoringSSL
 * (Electron, also die App) mit Unterstrichen („TLSV1_ALERT_CERTIFICATE_REQUIRED“).
 */
export function clientCertAlert(text: string): 'required' | 'rejected' | undefined {
  if (/certificate[ _]required/i.test(text)) return 'required';
  if (/alert.*(certificate|unknown[ _]ca)/i.test(text)) return 'rejected';
  return undefined;
}
