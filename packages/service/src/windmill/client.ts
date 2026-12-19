// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import type { WorkflowTemplate } from '@lotus-orch/shared';

export interface WindmillStartPayload {
  customer_guid: string;
  workflow: WorkflowTemplate;
  start_step_index: number;
  orch_callback_url: string;
}

export interface WindmillClient {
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
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(`Windmill startWorkflow failed (${res.status}): ${msg.slice(0, 200)}`);
    }
    const jobId = (await res.text()).replace(/^"|"$/g, '').trim();
    return { jobId };
  }

  async resumeWorkflow(resumeUrl: string, payload: Record<string, unknown>): Promise<void> {
    const target = resumeUrl.startsWith('http')
      ? resumeUrl
      : `${this.baseUrl.replace(/\/$/, '')}${resumeUrl}`;
    const res = await fetch(target, {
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
