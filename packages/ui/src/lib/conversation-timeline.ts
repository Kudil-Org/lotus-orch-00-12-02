// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { useCallback, useRef, useState } from 'react';
import type { UiCustomerRecord, UiRunRecord } from './orch-client';

export type TimelineEntry = { id: string; text?: string };
export type TimelineRecord<T> = TimelineEntry & { value: T };

/** Cards have stable message identities. Their private data stays outside the model. */
export function useTimeline<T>(prefix: string) {
  const [records, setRecords] = useState<TimelineRecord<T>[]>([]);
  const sequence = useRef(0);
  const append = useCallback((value: T, text?: string) => {
    const id = `${prefix}-${++sequence.current}`;
    setRecords(previous => [...previous, { id, value, ...(text ? { text } : {}) }]);
    return id;
  }, [prefix]);
  const update = useCallback((id: string, value: T) => {
    setRecords(previous => previous.map(record => record.id === id ? { ...record, value } : record));
  }, []);
  return { records, append, update };
}

/** A ready owner alone is not enough: the entire workflow and desktop step must finish. */
export function officeIsReady(owner: UiCustomerRecord | undefined, run: UiRunRecord | null): boolean {
  return owner?.status === 'ready' && owner.office.state === 'ready' && owner.run_status === 'finished' &&
    run?.status === 'finished' && run.customer_guid === owner.customer_guid && run.waiting_for === null && run.steps.every(step => step.status === 'done') &&
    run.steps.some(step => step.kind === 'desktop' && step.status === 'done');
}
