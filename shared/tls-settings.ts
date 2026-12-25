import type { ConnectionOptions, Dialect } from './api-types';

/** Elasticsearch kennt den TLS-Tunnel nur vor SSH (ohne SSH übernimmt HTTPS den TLS-Weg) */
function usesTunnel(dialect: Dialect, o: ConnectionOptions): boolean {
  return !!o.tunnel && (dialect !== 'elasticsearch' || !!o.ssh);
}

/**
 * Ergeben die Einstellungen eine verschlüsselte Verbindung, bei der das Serverzertifikat nicht geprüft wird? So, wie die
 * Treiber verbinden: Der TLS-Tunnel richtet sich nach verifyServer, ohne SSH gehört auch das innere TLS zu ihm. Mit SSH
 * ist der Tunnel nur der Weg zum SSH-Server; TLS zur Datenbank kommt dazu (auch über eine SSH-Weiterleitung allein).
 */
export function unverifiedTls(dialect: Dialect, o: ConnectionOptions = {}): boolean {
  const tunnel = usesTunnel(dialect, o);
  if (tunnel && !o.verifyServer) return true;
  if (tunnel && !o.ssh) return false;
  if (dialect !== 'mssql') return !!o.ssl && !o.verifyServer;
  // SQL Server: ohne gespeicherten Wert verschlüsselt; mit eigener CA prüft der Treiber trotz „vertrauen“ – außer über SSH
  if (!(o.encrypt ?? true) || !o.trustServerCertificate) return false;
  return !(o.encrypt && o.caFile?.trim() && !o.ssh);
}
