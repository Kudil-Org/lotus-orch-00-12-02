// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { readFileSync } from 'node:fs';
import type { OfficeJob, OfficeJobKind, TemplateKind } from '@lotus-orch/shared';
import { OrchCliError, OrchHttpClient } from '../http-client.js';

export function getEnvClient(): OrchHttpClient {
  const endpoint = process.env.ORCH_ENDPOINT?.trim();
  const token = process.env.ORCH_OPERATOR_TOKEN?.trim();
  if (!endpoint || !token) {
    throw new OrchCliError('ORCH_ENDPOINT and ORCH_OPERATOR_TOKEN environment variables are required.');
  }
  return new OrchHttpClient(endpoint, token);
}

export async function cmdRegister(kind: string, file: string): Promise<void> {
  if (kind !== 'workflow' && kind !== 'form' && kind !== 'script') {
    throw new OrchCliError('--kind must be workflow, form, or script.');
  }
  const client = getEnvClient();
  const template = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  const record = await client.registerTemplate(kind as TemplateKind, template);
  console.log(JSON.stringify(record, null, 2));
}

export async function cmdInvite(name: string, email: string, workflow: string): Promise<void> {
  const client = getEnvClient();
  const record = await client.inviteCustomer(name, email, workflow);
  console.log(JSON.stringify(record, null, 2));
}

export async function cmdCustomers(): Promise<void> {
  const client = getEnvClient();
  const list = await client.listCustomers();
  console.log(JSON.stringify(list, null, 2));
}

async function runAndWaitJob(customerGuid: string, jobKind: OfficeJobKind): Promise<OfficeJob> {
  const client = getEnvClient();
  let job = await client.startJob(customerGuid, jobKind);
  const maxPolls = 180;
  for (let i = 0; i < maxPolls && job.status === 'working'; i++) {
    await new Promise((r) => setTimeout(r, 10000));
    job = await client.getJob(customerGuid, job.job_guid);
  }
  console.log(JSON.stringify(job, null, 2));
  if (job.status !== 'done') {
    throw new OrchCliError(job.failure ?? `Job ${jobKind} ended with status ${job.status}.`);
  }
  return job;
}

export async function cmdCheck(customerGuid: string): Promise<void> {
  await runAndWaitJob(customerGuid, 'check');
}

export async function cmdUpdate(customerGuid: string): Promise<void> {
  await runAndWaitJob(customerGuid, 'update');
}

export async function cmdRestart(customerGuid: string): Promise<void> {
  await runAndWaitJob(customerGuid, 'restart');
}

export async function cmdReport(customerGuid: string): Promise<void> {
  const client = getEnvClient();
  const report = await client.getReport(customerGuid);
  console.log(JSON.stringify(report, null, 2));
}
