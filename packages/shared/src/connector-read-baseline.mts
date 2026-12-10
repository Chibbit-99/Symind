import { parseConnectorReadReceipt, parseConnectorReadScope } from './connector-read.ts';
import type { ConnectorReadKind, ConnectorReadScope, ConnectorSourceReference } from './connector-read.ts';

/** Ephemeral comparison state. This is not a permission, schedule, or persistence format. */
export type ConnectorDayBaseline = Readonly<{
  scope: ConnectorReadScope;
  observedAt: number;
  days: readonly Readonly<{ itemId: string; day: string }>[];
}>;
type DayChange = Readonly<{
  key: string;
  read: ConnectorReadKind;
  sourceRevision: number;
  source: ConnectorSourceReference;
  fromDay: string;
  toDay: string;
}>;
type Result = { kind: 'advanced'; baseline: ConnectorDayBaseline; changes: readonly DayChange[] } |
  { kind: 'rejected' | 'unchanged'; baseline: ConnectorDayBaseline | null; changes: readonly [] };

// Keep one lane per independently authorized scope. The previous baseline is
// only an in-memory result from this function, not imported or trusted data.
export function advanceConnectorDayBaseline(scopeInput: unknown, previous: ConnectorDayBaseline | null,
  receiptInput: unknown): Result {
  const scope = parseConnectorReadScope(scopeInput);
  if (!scope || (previous && (scope.sourceId !== previous.scope.sourceId ||
    scope.sourceRevision !== previous.scope.sourceRevision || scope.read !== previous.scope.read ||
    scope.startDay !== previous.scope.startDay || scope.endDay !== previous.scope.endDay ||
    scope.referenceOrigin !== previous.scope.referenceOrigin))) {
    return { kind: 'rejected', baseline: previous, changes: [] };
  }
  const receipt = parseConnectorReadReceipt(receiptInput, scope);
  if (!receipt) return { kind: 'rejected', baseline: previous, changes: [] };
  const observedAt = receipt.lastSuccess;
  if (receipt.outcome !== 'available' || observedAt === null || (previous && observedAt <= previous.observedAt)) {
    return { kind: 'unchanged', baseline: previous, changes: [] };
  }
  const byItem = new Map(previous?.days.map(({ itemId, day }) => [itemId, day]));
  const days: ConnectorDayBaseline['days'][number][] = [];
  const changes: DayChange[] = [];
  for (const record of receipt.records) {
    const { itemId } = record.source;
    const fromDay = byItem.get(itemId);
    days.push(Object.freeze({ itemId, day: record.day }));
    if (fromDay === undefined || fromDay === record.day) continue;
    // All identity parts except the separators have a validated delimiter-free shape.
    // This key is stable for a replay of the same observation, not an exactly-once guarantee.
    changes.push(Object.freeze({
      key: `${scope.sourceId}/${scope.sourceRevision}/${scope.read}/${itemId}/${observedAt}`,
      read: scope.read, sourceRevision: scope.sourceRevision, source: Object.freeze(record.source), fromDay, toDay: record.day,
    }));
  }
  return {
    kind: 'advanced',
    baseline: Object.freeze({ scope, observedAt, days: Object.freeze(days) }),
    changes: Object.freeze(changes),
  };
}
