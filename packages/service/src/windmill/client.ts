// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import type { WorkflowTemplate } from '@lotus-orch/shared';

export interface WindmillStartPayload {
  wake: string;
  purpose: 'step' | 'job' | 'removal';
  wait: boolean;
  delay: number;
  customer_guid: string;
  workflow: WorkflowTemplate;
  start_step_index: number;
  orch_callback_url: string;
}

export interface WindmillClient {
  readonly inline?: boolean;
  startWorkflow(payload: WindmillStartPayload): Promise<{ jobId: string }>;
  resumeWorkflow(resumeUrl: string, payload: Record<string, unknown>): Promise<void>;
}

export class HttpWindmillClient implements WindmillClient {
  constructor(
    private readonly baseUrl: string,
    private readonly workspace: string,
    private readonly flowPath: string,
    private readonly apiToken: string,
  ) {}

  async startWorkflow(payload: WindmillStartPayload): Promise<{ jobId: string }> {
    const url = `${this.baseUrl.replace(/\/$/, '')}/api/w/${encodeURIComponent(this.workspace)}/jobs/run/f/${this.flowPath}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(`Windmill startWorkflow failed (${res.status}): ${msg.slice(0, 200)}`);
    }
    const jobId = (await res.text()).replace(/^"|"$/g, '').trim();
    if (!jobId || !/^[a-zA-Z0-9_-]{1,128}$/.test(jobId)) throw new Error('Windmill did not return a job reference.');
    return { jobId };
  }

  async resumeWorkflow(resumeUrl: string, payload: Record<string, unknown>): Promise<void> {
    const target = new URL(resumeUrl, this.baseUrl);
    if (
      target.origin !== new URL(this.baseUrl).origin ||
      !target.pathname.startsWith('/api/') ||
      !target.pathname.includes('resume')
    )
      throw new Error('Invalid resume location.');
    const res = await fetch(target, {
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(`Windmill resumeWorkflow failed (${res.status}): ${msg.slice(0, 200)}`);
    }
  }
}
