// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import type { OfficeReport, SchemaRegistry, StepResult, WorkflowTemplate } from '@lotus-orch/shared';
import type { AwsFreshOfficeInspection } from '../aws/gateway.js';
import type { StoredCustomer, StoredOffice, StoredRun } from '../store/types.js';
import type { OfficeJob } from '@lotus-orch/shared';

export function parseNameValueLines(stdout: string, allowedKeys: string[]): Record<string, string> {
  const allowed = new Set(allowedKeys);
  const result: Record<string, string> = {};
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (allowed.has(key)) {
      result[key] = val.slice(0, 200);
    }
  }
  return result;
}

export function renderScriptCommands(
  commands: string,
  uses: string[],
  vars: { desktop_name?: string; verifier_address?: string; page_address?: string },
): string {
  let rendered = commands;
  for (const key of uses) {
    const value =
      key === 'desktop_name'
        ? (vars.desktop_name ?? '')
        : key === 'verifier_address'
          ? (vars.verifier_address ?? '')
          : key === 'page_address'
            ? (vars.page_address ?? '')
            : '';
    // Only allow safe non-shell-breaking values (hostnames / https URLs)
    if (/['"\n\r`$\\]/.test(value)) {
      throw new Error(`Unsafe substitution character in "${key}"`);
    }
    rendered = rendered.replaceAll(`{{${key}}}`, value);
  }
  return rendered;
}

export function buildOfficeReport(params: {
  customer: StoredCustomer;
  run: StoredRun | null;
  steps: StepResult[];
  office: StoredOffice | null;
  freshAws: AwsFreshOfficeInspection | null;
  latestCheck: OfficeJob | null;
  registry: SchemaRegistry;
  workflow: WorkflowTemplate;
  accessVerified?: boolean;
}): OfficeReport {
  const { customer, run, steps, office, freshAws, latestCheck, registry } = params;
  const now = new Date().toISOString();

  const accessState: OfficeReport['access']['state'] = freshAws
    ? freshAws.accessState
    : customer.aws_account_id
      ? params.accessVerified
        ? 'given'
        : 'gone'
      : 'none';

  const machineState: OfficeReport['machine']['state'] = freshAws
    ? freshAws.accessState === 'gone'
      ? (office?.state ?? 'none')
      : freshAws.machineState === 'ready' && (office?.state !== 'ready' || !office.installed)
        ? (office?.state === 'installing' ? 'installing' : 'making')
        : freshAws.machineState
    : (office?.state ?? 'none');

  const report: OfficeReport = {
    schema_version: '1.0.0',
    customer_guid: customer.customer_guid,
    status: customer.status,
    time: now,
    workflow: {
      id: run?.workflow_id ?? customer.workflow_id,
      version: run?.workflow_version ?? customer.workflow_version,
    },
    steps:
      steps.length > 0
        ? steps.map((s) => ({
            id: s.id,
            kind: s.kind,
            status: s.status,
            finished_at: s.finished_at,
          }))
        : params.workflow.steps.map((s) => ({
            id: s.id,
            kind: s.kind,
            status: 'pending',
            finished_at: null,
          })),
    access: {
      state: accessState,
      checked_at: freshAws || customer.aws_account_id ? now : null,
    },
    machine: {
      state: machineState,
      size: freshAws?.size ?? office?.size ?? null,
      region: office?.region ?? null,
      disk_gb: freshAws?.diskGb ?? office?.disk_gb ?? null,
      made_at: freshAws?.madeAt ?? office?.made_at ?? null,
    },
    installed: office?.installed ?? null,
    desktop: {
      name: office?.desktop_name ?? null,
      certificate_until: office?.certificate_until ?? null,
      last_opened_at: office?.last_opened_at ?? null,
    },
    backup: {
      every_hours: freshAws?.backupEveryHours ?? null,
      kept: freshAws?.backupKept ?? null,
      state: freshAws?.backupState ?? 'none',
    },
    last_check: latestCheck
      ? {
          at: latestCheck.finished_at ?? latestCheck.started_at,
          status: latestCheck.status === 'failed' ? 'failed' : 'done',
          reports: latestCheck.reports,
        }
      : null,
    failure:
      freshAws?.failure ??
      office?.failure ??
      steps.find((s) => s.status === 'failed')?.failure ??
      (params.accessVerified === false ? 'AWS access could not be verified.' : null),
  };

  if (!registry.validateReport(report)) {
    throw new Error(`Assembled report failed office-report.schema.json: ${registry.getReportErrors()}`);
  }
  return report;
}
