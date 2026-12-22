// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { isUuid, OrchProblemError } from '@lotus-orch/shared';
import type {
  AnswerRequest,
  CreateCustomerRequest,
  DesktopTokenQuestion,
  OfficeJobRequest,
  Problem,
  RegisterTemplateRequest,
  StepReport,
} from '@lotus-orch/shared';
import type { AuthVerifier } from '../auth/cognito.js';
import type { OrchService } from '../core/orch-service.js';

export interface HttpRequestContext {
  method: string;
  path: string;
  query: Record<string, string | undefined>;
  headers: Record<string, string | undefined>;
  rawBody: string;
  preVerifiedClaims?: Record<string, unknown>;
  teardownFrozen?: boolean;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

function jsonRes(status: number, data: unknown): HttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    body: JSON.stringify(data),
  };
}

function problemRes(problem: Problem): HttpResponse {
  return {
    status: problem.status,
    headers: { 'content-type': 'application/problem+json', 'cache-control': 'no-store' },
    body: JSON.stringify(problem),
  };
}

function parseJsonBody(rawBody: string): Record<string, unknown> {
  if (!rawBody.trim()) {
    throw new OrchProblemError('invalid-request', 400, 'Request body must be valid JSON.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new OrchProblemError('invalid-request', 400, 'Request body must be valid JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new OrchProblemError('invalid-request', 400, 'Request body must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

function requireExactKeys(obj: Record<string, unknown>, required: string[], allowed: string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new OrchProblemError('invalid-request', 400, 'Unexpected request field.');
    }
  }
  for (const key of required) {
    if (!(key in obj)) {
      throw new OrchProblemError('invalid-request', 400, `Missing required field "${key}".`);
    }
  }
}

function assertUuidParam(value: string | undefined, name: string): string {
  if (!value || !isUuid(value)) {
    throw new OrchProblemError('invalid-request', 400, `Invalid UUID for "${name}".`);
  }
  return value;
}

function getHeader(headers: Record<string, string | undefined>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}

export class OrchRouter {
  constructor(
    private readonly service: OrchService,
    private readonly auth: AuthVerifier,
  ) {}

  async handle(req: HttpRequestContext): Promise<HttpResponse> {
    try {
      const method = req.method.toUpperCase();
      const path = req.path.replace(/\/+$/, '') || '/';

      if (req.teardownFrozen && method !== 'GET') {
        throw new OrchProblemError('part-not-answering', 503, 'Provider teardown is in progress.');
      }

      // Machine callbacks (no Cognito bearer token)
      if (method === 'POST' && path === '/office/orch/desktop-tokens') {
        const params = new URLSearchParams(req.rawBody);
        const sessionId = params.get('sessionId');
        const authenticationToken = params.get('authenticationToken');
        const clientAddress = params.get('clientAddress');
        if (
          !sessionId ||
          !authenticationToken ||
          !clientAddress ||
          sessionId.length > 128 ||
          authenticationToken.length > 256 ||
          clientAddress.length > 64
        ) {
          throw new OrchProblemError(
            'invalid-request',
            400,
            'Desktop token question requires sessionId, authenticationToken and clientAddress.',
          );
        }
        const question: DesktopTokenQuestion = {
          sessionId,
          authenticationToken,
          clientAddress,
        };
        const expectedCustomer = req.query.customer;
        if (expectedCustomer && !isUuid(expectedCustomer)) {
          throw new OrchProblemError('invalid-request', 400, 'Invalid customer query parameter.');
        }
        const xml = await this.service.verifyDesktopToken(question, expectedCustomer, req.query.proof);
        return {
          status: 200,
          headers: { 'content-type': 'text/xml; charset=utf-8', 'cache-control': 'no-store' },
          body: xml,
        };
      }

      if (method === 'POST' && path === '/office/orch/step-results') {
        const body = parseJsonBody(req.rawBody);
        requireExactKeys(
          body,
          ['customer_guid', 'step', 'status', 'reports', 'failure'],
          ['customer_guid', 'step', 'status', 'reports', 'failure'],
        );
        if (
          typeof body.customer_guid !== 'string' ||
          !isUuid(body.customer_guid) ||
          typeof body.step !== 'string' ||
          body.step.length > 63 ||
          !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(body.step) ||
          (body.status !== 'working' &&
            body.status !== 'waiting' &&
            body.status !== 'done' &&
            body.status !== 'failed') ||
          typeof body.reports !== 'object' ||
          body.reports === null ||
          Array.isArray(body.reports) ||
          (body.failure !== null && typeof body.failure !== 'string')
        ) {
          throw new OrchProblemError('invalid-request', 400, 'Invalid StepReport payload.');
        }
        for (const val of Object.values(body.reports as Record<string, unknown>)) {
          if (typeof val !== 'string' || val.length > 200) {
            throw new OrchProblemError(
              'invalid-request',
              400,
              'StepReport reports values must be short strings.',
            );
          }
        }
        if (typeof body.failure === 'string' && body.failure.length > 400) {
          throw new OrchProblemError('invalid-request', 400, 'StepReport failure is too long.');
        }

        const sig = getHeader(req.headers, 'x-orch-signature');
        let outcome: string | undefined;
        const received = await this.service.recordStep(req.rawBody, sig, body as unknown as StepReport,
          receipt => { outcome = receipt ? receipt.outcome + ':' + receipt.failures : 'stale'; });
        const response = jsonRes(200, received);
        // Preserve the supplied Received schema; this machine-only header carries a
        // durable work outcome, never customer input or credentials.
        if (outcome) response.headers['x-orch-work-outcome'] = outcome;
        return response;
      }

      // All remaining 14 operations require Cognito Bearer authentication
      const caller = await this.auth.authenticateBearer(
        getHeader(req.headers, 'authorization'),
        req.preVerifiedClaims,
      );
      if (
        req.teardownFrozen &&
        !(
          caller.role === 'operator' &&
          method === 'GET' &&
          (path === '/office/orch/templates' || path === '/office/orch/customers')
        )
      ) {
        throw new OrchProblemError('part-not-answering', 503, 'Provider teardown is in progress.');
      }
      const idempKey = getHeader(req.headers, 'idempotency-key');

      // /office/orch/templates
      if (path === '/office/orch/templates') {
        if (method === 'POST') {
          const body = parseJsonBody(req.rawBody);
          requireExactKeys(body, ['kind', 'template'], ['kind', 'template']);
          if (
            (body.kind !== 'workflow' && body.kind !== 'form' && body.kind !== 'script') ||
            typeof body.template !== 'object' ||
            body.template === null ||
            Array.isArray(body.template)
          ) {
            throw new OrchProblemError('invalid-request', 400, 'Invalid RegisterTemplateRequest.');
          }
          const created = await this.service.registerTemplate(
            caller,
            body as unknown as RegisterTemplateRequest,
          );
          return jsonRes(201, created);
        }
        if (method === 'GET') {
          return jsonRes(200, await this.service.listTemplates(caller));
        }
      }

      // /office/orch/templates/{template_guid}
      const tmplMatch = path.match(/^\/office\/orch\/templates\/([^/]+)$/);
      if (tmplMatch && method === 'GET') {
        const guid = assertUuidParam(tmplMatch[1], 'template_guid');
        return jsonRes(200, await this.service.getTemplate(caller, guid));
      }

      // /office/orch/customers
      if (path === '/office/orch/customers') {
        if (method === 'POST') {
          const body = parseJsonBody(req.rawBody);
          requireExactKeys(body, ['name', 'email', 'workflow'], ['name', 'email', 'workflow']);
          if (
            typeof body.name !== 'string' ||
            body.name.length < 1 ||
            body.name.length > 80 ||
            typeof body.email !== 'string' ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(body.email) ||
            body.email.length > 254 ||
            typeof body.workflow !== 'string' ||
            !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(body.workflow) ||
            body.workflow.length > 63
          ) {
            throw new OrchProblemError('invalid-request', 400, 'Invalid CreateCustomerRequest.');
          }
          const res = await this.service.createCustomer(
            caller,
            idempKey,
            body as unknown as CreateCustomerRequest,
          );
          return jsonRes(res.status, res.body);
        }
        if (method === 'GET') {
          return jsonRes(200, await this.service.listCustomers(caller));
        }
      }

      // /office/orch/customers/{customer_guid}
      const custMatch = path.match(/^\/office\/orch\/customers\/([^/]+)$/);
      if (custMatch && method === 'GET') {
        const guid = assertUuidParam(custMatch[1], 'customer_guid');
        return jsonRes(200, await this.service.getCustomer(caller, guid));
      }

      // /office/orch/customers/{customer_guid}/run
      const runMatch = path.match(/^\/office\/orch\/customers\/([^/]+)\/run$/);
      if (runMatch && method === 'GET') {
        const guid = assertUuidParam(runMatch[1], 'customer_guid');
        return jsonRes(200, await this.service.getRun(caller, guid));
      }

      // /office/orch/customers/{customer_guid}/run/answers
      const ansMatch = path.match(/^\/office\/orch\/customers\/([^/]+)\/run\/answers$/);
      if (ansMatch && method === 'POST') {
        const guid = assertUuidParam(ansMatch[1], 'customer_guid');
        const body = parseJsonBody(req.rawBody);
        requireExactKeys(body, ['step', 'answers', 'yes'], ['step', 'answers', 'yes']);
        if (
          typeof body.step !== 'string' ||
          !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(body.step) ||
          body.step.length > 63
        ) {
          throw new OrchProblemError('invalid-request', 400, 'Invalid step identifier.');
        }
        if (body.yes !== null && typeof body.yes !== 'boolean') {
          throw new OrchProblemError('invalid-request', 400, 'Field "yes" must be boolean or null.');
        }
        if (body.answers !== null) {
          if (typeof body.answers !== 'object' || Array.isArray(body.answers)) {
            throw new OrchProblemError('invalid-request', 400, 'Field "answers" must be an object or null.');
          }
          const entries = Object.entries(body.answers as Record<string, unknown>);
          if (entries.length > 12) {
            throw new OrchProblemError('invalid-request', 400, 'Too many form answer fields.');
          }
          for (const [, val] of entries) {
            if (typeof val !== 'string' && typeof val !== 'boolean') {
              throw new OrchProblemError(
                'invalid-request',
                400,
                'Answer values must be strings or booleans.',
              );
            }
            if (typeof val === 'string' && val.length > 254) {
              throw new OrchProblemError('invalid-request', 400, 'Answer string exceeds 254 characters.');
            }
          }
        }
        const res = await this.service.answerStep(caller, guid, idempKey, body as unknown as AnswerRequest);
        return jsonRes(res.status, res.body);
      }

      // /office/orch/customers/{customer_guid}/run/continuation
      const contMatch = path.match(/^\/office\/orch\/customers\/([^/]+)\/run\/continuation$/);
      if (contMatch && method === 'POST') {
        const guid = assertUuidParam(contMatch[1], 'customer_guid');
        const res = await this.service.continueRun(caller, guid, idempKey);
        return jsonRes(res.status, res.body);
      }

      // /office/orch/customers/{customer_guid}/desktop
      const deskMatch = path.match(/^\/office\/orch\/customers\/([^/]+)\/desktop$/);
      if (deskMatch && method === 'GET') {
        const guid = assertUuidParam(deskMatch[1], 'customer_guid');
        return jsonRes(200, await this.service.getDesktop(caller, guid));
      }

      // /office/orch/customers/{customer_guid}/report
      const repMatch = path.match(/^\/office\/orch\/customers\/([^/]+)\/report$/);
      if (repMatch && method === 'GET') {
        const guid = assertUuidParam(repMatch[1], 'customer_guid');
        return jsonRes(200, await this.service.getOfficeReport(caller, guid));
      }

      // /office/orch/customers/{customer_guid}/jobs
      const jobsMatch = path.match(/^\/office\/orch\/customers\/([^/]+)\/jobs$/);
      if (jobsMatch && method === 'POST') {
        const guid = assertUuidParam(jobsMatch[1], 'customer_guid');
        const body = parseJsonBody(req.rawBody);
        requireExactKeys(body, ['job'], ['job']);
        if (body.job !== 'check' && body.job !== 'update' && body.job !== 'restart') {
          throw new OrchProblemError('invalid-request', 400, 'Job must be check, update or restart.');
        }
        const res = await this.service.startOfficeJob(
          caller,
          guid,
          idempKey,
          body as unknown as OfficeJobRequest,
        );
        return jsonRes(res.status, res.body);
      }

      // /office/orch/customers/{customer_guid}/jobs/{job_guid}
      const jobMatch = path.match(/^\/office\/orch\/customers\/([^/]+)\/jobs\/([^/]+)$/);
      if (jobMatch && method === 'GET') {
        const custGuid = assertUuidParam(jobMatch[1], 'customer_guid');
        const jobGuid = assertUuidParam(jobMatch[2], 'job_guid');
        return jsonRes(200, await this.service.getOfficeJob(caller, custGuid, jobGuid));
      }

      // /office/orch/customers/{customer_guid}/removal
      const remMatch = path.match(/^\/office\/orch\/customers\/([^/]+)\/removal$/);
      if (remMatch && method === 'POST') {
        const guid = assertUuidParam(remMatch[1], 'customer_guid');
        const body = parseJsonBody(req.rawBody);
        requireExactKeys(body, ['yes'], ['yes']);
        if (body.yes !== true) {
          throw new OrchProblemError('invalid-request', 400, 'Removal requires yes=true.');
        }
        const res = await this.service.removeOffice(caller, guid, idempKey, { yes: true });
        return jsonRes(res.status, res.body);
      }

      return problemRes({
        type: 'not-found',
        title: 'Operation not found.',
        status: 404,
      });
    } catch (err) {
      if (err instanceof OrchProblemError) {
        return problemRes({
          type: err.type,
          title: err.message,
          status: err.status,
        });
      }

      if (
        err instanceof Error &&
        [
          'ECONNREFUSED',
          'ETIMEDOUT',
          'ECONNRESET',
          'ENOTFOUND',
          'EAI_AGAIN',
          '57P01',
          '55P03',
          '08006',
        ].includes((err as NodeJS.ErrnoException).code ?? '')
      ) {
        return problemRes({
          type: 'part-not-answering',
          title: 'A backend dependency is unavailable. Please retry.',
          status: 503,
        });
      }
      return problemRes({
        type: 'internal',
        title: 'An unexpected error occurred inside the Service.',
        status: 500,
      });
    }
  }
}
