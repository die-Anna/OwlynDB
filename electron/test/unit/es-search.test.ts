/* Reine Logik ohne Datenbank (npm run test:unit): Elasticsearch – Erkennen mehrwertiger Felder */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EsHttpError, multiValueField } from '../../drivers/elasticsearch';

// Review 25.12.2026, #57
test('mehrwertiges Feld wird an der Meldung des Servers erkannt', () => {
  assert.equal(multiValueField(new EsHttpError(400, 'Arrays (returned by [tags]) are not supported')), 'tags');
  assert.equal(multiValueField(new EsHttpError(400, 'Unknown column [tags]')), undefined);
  assert.equal(multiValueField(new Error('Arrays (returned by [tags]) are not supported')), undefined);
});
