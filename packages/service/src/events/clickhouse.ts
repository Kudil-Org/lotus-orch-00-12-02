// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import type { PostgresOrchStore } from '../store/postgres-store.js';
import type { OrchEvent, OrchEventName, SchemaRegistry } from '@lotus-orch/shared';
import { uuidv7 } from '@lotus-orch/shared';

export interface EventSink {
  emit(event: Omit<OrchEvent, 'event_guid' | 'time' | 'service'>): Promise<void>;
}

const ALLOWED_DATA_KEYS: Record<OrchEventName, Set<string>> = {
  'customer.invited': new Set(['reason']),
  'run.started': new Set(['workflow', 'version']),
  'step.done': new Set(['step', 'kind', 'ms']),
  'step.waiting': new Set(['step', 'wants']),
  'step.failed': new Set(['step', 'attempt', 'then']),
  'run.finished': new Set(['steps']),
  'job.done': new Set(['job', 'ms']),
  'desktop.opened': new Set([]),
  'office.removed': new Set([]),
};

function sanitizeEventData(
  name: OrchEventName,
  outcome: OrchEvent['outcome'],
  data: Record<string, string | number | boolean | null>,
): Record<string, string | number | boolean | null> {
  const allowed = ALLOWED_DATA_KEYS[name];
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(data)) {
    if (!allowed.has(k)) {
      continue;
    }
    if (name === 'customer.invited' && k === 'reason' && outcome !== 'refused') {
      continue;
    }
    if (typeof v === 'string' && v.length > 100) {
      out[k] = v.slice(0, 100);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export class ClickHouseEventSink implements EventSink {
  constructor(
    private readonly baseUrl: string,
    private readonly user: string,
    private readonly password: string,
    private readonly registry: SchemaRegistry,
    private readonly store?: PostgresOrchStore,
  ) {}

  async emit(input: Omit<OrchEvent, 'event_guid' | 'time' | 'service'>): Promise<void> {
    const event: OrchEvent = {
      event_guid: uuidv7(),
      time: new Date().toISOString(),
      service: 'orch',
      name: input.name,
      outcome: input.outcome,
      template_guid: input.template_guid,
      instance_guid: input.instance_guid,
      actor_guid: input.actor_guid,
      trace_id: input.trace_id,
      data: sanitizeEventData(input.name, input.outcome, input.data),
    };

    if (!this.registry.validateEvent(event)) {
      throw new Error(`Event failed event.schema.json: ${this.registry.getEventErrors()}`);
    }

    const row = {
      event_guid: event.event_guid,
      time: event.time.replace('T', ' ').replace('Z', ''),
      service: event.service,
      name: event.name,
      outcome: event.outcome,
      template_guid: event.template_guid,
      instance_guid: event.instance_guid,
      actor_guid: event.actor_guid,
      trace_id: event.trace_id,
      data: JSON.stringify(event.data),
    };

    if (this.store) await this.store.enqueue(event.event_guid, row);
    else await this.send(row);
  }
  async flush() {
    return this.store?.flush(async (row) => {
      // Reconcile an insert whose response may have been lost on the single
      // provider ClickHouse server. The outbox serializes delivery.
      const url = new URL(this.baseUrl);
      url.searchParams.set(
        'query',
        'SELECT count() FROM orch.events WHERE event_guid={id:UUID} FORMAT TabSeparated',
      );
      url.searchParams.set('param_id', String(row.event_guid));
      const auth = Buffer.from(`${this.user}:${this.password}`, 'utf8').toString('base64');
      const response = await fetch(url, {
        headers: { Authorization: `Basic ${auth}` },
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) throw new Error('ClickHouse event reconciliation failed.');
      const count = (await response.text()).trim();
      if (!/^\d+$/.test(count)) throw new Error('ClickHouse event count was invalid.');
      if (count === '0') await this.send(row);
    });
  }
  private async send(row: Record<string, unknown>) {
    const url = new URL(this.baseUrl);
    url.searchParams.set('query', 'INSERT INTO orch.events FORMAT JSONEachRow');
    const auth = Buffer.from(`${this.user}:${this.password}`, 'utf8').toString('base64');
    const res = await fetch(url.toString(), {
      method: 'POST',
      signal: AbortSignal.timeout(3000),
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/json',
      },
      body: `${JSON.stringify(row)}\n`,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`ClickHouse insert failed (${res.status}): ${body.slice(0, 200)}`);
    }
  }
}
