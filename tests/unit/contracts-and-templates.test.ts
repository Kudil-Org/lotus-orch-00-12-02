// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  canonicalizeJson,
  fingerprintJson,
  generateToolsFromOpenApiYaml,
  isUuid,
  OrchProblemError,
  uuidv7,
  type FormTemplate,
  type ScriptTemplate,
  type WorkflowTemplate,
} from '@lotus-orch/shared';
import { extractExpectedImagesFromCompose } from '../../packages/cli/dist/commands/bring-up.js';
import { createTestHarness } from '../helpers/in-memory-harness.js';

describe('SOW P01, OpenAPI tools, RFC standards, and template rules (A04-A07)', () => {
  it('generates exactly 14 authenticated tools from orch.openapi.yaml excluding machine callbacks', () => {
    const repoRoot = resolve(import.meta.dirname, '../..');
    const yamlContent = readFileSync(resolve(repoRoot, 'sow/orch.openapi.yaml'), 'utf8');
    const tools = generateToolsFromOpenApiYaml(yamlContent);
    expect(tools).toHaveLength(14);
    const ids = tools.map((t) => t.operationId);
    expect(ids).not.toContain('verify_desktop_token');
    expect(ids).not.toContain('record_step');
    expect(ids).toContain('register_template');
    expect(ids).toContain('answer_step');
    expect(ids).toContain('remove_office');
  });

  it('enforces pinned non-latest images in orch.compose.yaml (A04)', () => {
    const repoRoot = resolve(import.meta.dirname, '../..');
    const images = extractExpectedImagesFromCompose(resolve(repoRoot, 'sow/orch.compose.yaml'));
    expect(images).toEqual([
      'postgres:18.7',
      'ghcr.io/windmill-labs/windmill:1.914.0',
      'clickhouse/clickhouse-server:26.8.68.13',
    ]);
    for (const img of images) {
      expect(img.endsWith(':latest')).toBe(false);
    }
  });

  it('computes RFC 8785 canonical SHA-256 fingerprints and RFC 9562 UUIDv7', () => {
    const a = { b: 2, a: 1, nested: { z: true, a: 'hi' } };
    const b = { nested: { a: 'hi', z: true }, a: 1, b: 2 };
    expect(canonicalizeJson(a)).toBe('{"a":1,"b":2,"nested":{"a":"hi","z":true}}');
    expect(fingerprintJson(a)).toBe(fingerprintJson(b));
    const id = uuidv7();
    expect(isUuid(id)).toBe(true);
    expect(id.charAt(14)).toBe('7');
  });

  it('registers all 8 supplied templates and rejects malformed/secret templates (A05-A06)', async () => {
    const { service, sowDir, seedAllEightTemplates } = createTestHarness();
    const op = { sub: 'op-1', email: 'op@lotus.test', role: 'operator' as const };
    await seedAllEightTemplates(op);
    const listed = await service.listTemplates(op);
    expect(listed.templates).toHaveLength(8);

    // Zero steps -> file-fails-schema
    const badWf = JSON.parse(readFileSync(resolve(sowDir, 'cloud-office.workflow-template.json'), 'utf8')) as WorkflowTemplate;
    badWf.steps = [];
    await expect(
      service.registerTemplate(op, { kind: 'workflow', template: badWf }),
    ).rejects.toMatchObject({ type: 'file-fails-schema', status: 422 });

    // 13 questions -> file-fails-schema
    const badForm = JSON.parse(readFileSync(resolve(sowDir, 'own-gmail.form-template.json'), 'utf8')) as FormTemplate;
    badForm.fields = Array.from({ length: 13 }, (_, i) => ({
      id: `q-${i}`,
      label: `Question ${i}`,
      kind: 'text' as const,
      required: false,
      help: null,
      pattern: null,
      choices: null,
    }));
    await expect(
      service.registerTemplate(op, { kind: 'form', template: badForm }),
    ).rejects.toMatchObject({ type: 'file-fails-schema', status: 422 });

    // Absent commands -> file-fails-schema
    const badScript = JSON.parse(readFileSync(resolve(sowDir, 'check-office.script-template.json'), 'utf8')) as ScriptTemplate;
    badScript.commands = '';
    await expect(
      service.registerTemplate(op, { kind: 'script', template: badScript }),
    ).rejects.toMatchObject({ type: 'file-fails-schema', status: 422 });

    // Key-like synthetic test marker -> secret-found
    const secretScript = JSON.parse(readFileSync(resolve(sowDir, 'check-office.script-template.json'), 'utf8')) as ScriptTemplate;
    secretScript.commands = '#!/bin/bash\necho AKIAIOSFODNN7EXAMPLE\necho status=done\n';
    await expect(
      service.registerTemplate(op, { kind: 'script', template: secretScript }),
    ).rejects.toMatchObject({ type: 'secret-found', status: 422 });

    // Password-seeking form -> secret-asked (A06)
    const pwdForm = JSON.parse(readFileSync(resolve(sowDir, 'own-gmail.form-template.json'), 'utf8')) as FormTemplate;
    pwdForm.fields.push({
      id: 'account-password',
      label: 'Enter your AWS password',
      kind: 'text',
      required: true,
      help: null,
      pattern: null,
      choices: null,
    });
    await expect(
      service.registerTemplate(op, { kind: 'form', template: pwdForm }),
    ).rejects.toMatchObject({ type: 'secret-asked', status: 422 });

    // Workflow referring to unregistered form -> template-not-found (A06)
    const missingRefWf = JSON.parse(readFileSync(resolve(sowDir, 'cloud-office.workflow-template.json'), 'utf8')) as WorkflowTemplate;
    missingRefWf.steps[1]!.form = 'nonexistent-form';
    await expect(
      service.registerTemplate(op, { kind: 'workflow', template: missingRefWf }),
    ).rejects.toMatchObject({ type: 'template-not-found', status: 422 });
  });

  it('versions changed templates immutably without altering active runs (A07)', async () => {
    const { service, sowDir, seedAllEightTemplates } = createTestHarness();
    const op = { sub: 'op-1', email: 'op@lotus.test', role: 'operator' as const };
    await seedAllEightTemplates(op);

    const c1 = await service.createCustomer(op, 'idemp-a07-001', {
      name: 'Customer One',
      email: 'c1@example.com',
      workflow: 'cloud-office',
    });
    // Customer signs in -> pins version 1
    await service.listCustomers({ sub: 'sub-c1', email: 'c1@example.com', role: 'customer' });

    const v1 = (await service.listTemplates(op)).templates.find(
      (t) => t.kind === 'form' && t.id === 'own-gmail',
    )!;
    const editedForm = JSON.parse(readFileSync(resolve(sowDir, 'own-gmail.form-template.json'), 'utf8')) as FormTemplate;
    editedForm.title = 'Your personal Gmail address';
    const v2 = await service.registerTemplate(op, { kind: 'form', template: editedForm });

    expect(v2.version).toBe(2);
    expect(v2.template_guid).not.toBe(v1.template_guid);
    expect(v2.fingerprint).not.toBe(v1.fingerprint);

    const v1Read = await service.getTemplate(op, v1.template_guid);
    expect((v1Read.template as unknown as FormTemplate).title).toBe('Your own Gmail');

    const run = await service.getRun({ sub: 'sub-c1', email: 'c1@example.com', role: 'customer' }, c1.body.customer_guid);
    expect(run.waiting_for?.form?.title).toBe('Your own Gmail');
  });
});
