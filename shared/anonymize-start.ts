import type { DumpRequest } from './api-types';

/** Anonymisieren im Dialog: wann gestartet werden darf, was noch vorzuschlagen ist – ohne Oberfläche, damit es sich prüfen lässt */
export const ANON_NO_RULE =
  'Anonymisieren ist eingeschaltet, aber es gibt keine Regel für die gewählten Tabellen. ' +
  'Regeln vorschlagen lassen, selbst anlegen oder Anonymisieren ausschalten.';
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
  /** Zahl der Regeln für Tabellen des Auftrags */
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

/** die Regeln, die eine dieser Tabellen betreffen – die übrigen (z. B. zu abgewählten Tabellen) gehen nicht mit */
export function anonRulesFor<T extends { schema: string; table: string }>(rules: T[], tables: { schema: string; name: string }[]): T[] {
  const keys = new Set(tables.map(tableKey));
  return rules.filter((r) => keys.has(tableKey({ schema: r.schema, name: r.table })));
}

/** warum (noch) nicht gestartet werden darf; null = startklar */
export function anonStartProblem(s: AnonState): string | null {
  if (!s.data || !s.on) return null;
  if (s.loading) return ANON_LOADING;
  if (s.failed.length) return `Für ${s.failed.join(', ')} ließen sich keine Vorschläge laden – „neu vorschlagen“ versucht es noch einmal.`;
  return s.rules ? null : ANON_NO_RULE;
}

/**
 * Prüfung im Hauptprozess, bevor etwas geschieht: ein vorhandenes anonymize heißt „Personendaten ersetzen“ – dann braucht es
 * eine Regel für eine Tabelle des Auftrags, sonst gingen die Daten still unverändert mit. Kommen per Fremdschlüssel Tabellen
 * dazu, kennt sie erst writeDump und prüft dort noch einmal.
 */
export function anonRequestProblem(req: Pick<DumpRequest, 'data' | 'anonymize' | 'tables' | 'subset' | 'addReferenced'>): string | null {
  if (!req.data || !req.anonymize) return null;
  const mayAdd = !!req.addReferenced && !!req.subset?.some((s) => s.rule.kind !== 'all');
  const usable = mayAdd ? req.anonymize : anonRulesFor(req.anonymize, req.tables);
  return usable.length ? null : ANON_NO_RULE;
}
