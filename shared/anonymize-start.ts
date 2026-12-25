import type { DumpRequest } from './api-types';

/** Anonymisieren im Dialog: wann gestartet werden darf, was noch vorzuschlagen ist – ohne Oberfläche, damit es sich prüfen lässt */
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

export const tableKey = (t: { schema: string; name: string }): string => `${t.schema}\u0000${t.name}`;

/**
 * Tabellen, für die noch nie vorgeschlagen wurde (done: tableKey). Wer schon dran war, bleibt außen vor – sonst kämen
 * gelöschte Regeln von selbst wieder.
 */
export function tablesWithoutSuggestion<T extends { schema: string; name: string }>(tables: T[], done: ReadonlySet<string>): T[] {
  return tables.filter((t) => !done.has(tableKey(t)));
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
