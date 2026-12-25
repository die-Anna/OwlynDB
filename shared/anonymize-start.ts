import type { DumpRequest } from './api-types';

/** Anonymisieren: wann ein Dump bzw. Kopieren starten darf – ohne Oberfläche, damit es sich prüfen lässt */
export const ANON_NO_RULE =
  'Anonymisieren ist eingeschaltet, aber es gibt keine Regel. Regeln vorschlagen lassen, selbst anlegen oder Anonymisieren ausschalten.';
export const ANON_LOADING = 'Vorschläge werden geladen …';

export interface AnonState {
  /** es gehen Daten mit (nicht „nur Struktur“) */
  data: boolean;
  /** Häkchen „Personendaten ersetzen“ */
  on: boolean;
  /** Vorschläge werden noch gesucht */
  loading: boolean;
  /** Tabellen, deren Spalten sich für die Vorschläge nicht laden ließen */
  failed: string[];
  /** Zahl der Regeln in der Liste */
  rules: number;
}

/** warum (noch) nicht gestartet werden darf; null = startklar */
export function anonStartProblem(s: AnonState): string | null {
  if (!s.data || !s.on) return null;
  if (s.loading) return ANON_LOADING;
  if (s.failed.length) return `Für ${s.failed.join(', ')} ließen sich keine Vorschläge laden – „neu vorschlagen“ versucht es noch einmal.`;
  return s.rules ? null : ANON_NO_RULE;
}

/**
 * Prüfung im Hauptprozess: ein vorhandenes anonymize heißt „Personendaten ersetzen“ – dann braucht es mindestens eine Regel,
 * sonst gingen die Daten still unverändert mit.
 */
export function anonRequestProblem(req: Pick<DumpRequest, 'data' | 'anonymize'>): string | null {
  return req.data && req.anonymize && !req.anonymize.length ? ANON_NO_RULE : null;
}
