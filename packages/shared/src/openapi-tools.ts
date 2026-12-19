// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { readFileSync } from 'node:fs';
import * as yaml from 'js-yaml';

export interface GeneratedOpenApiTool {
  operationId: string;
  method: 'GET' | 'POST';
  path: string;
  summary: string;
  description: string;
  requiresIdempotencyKey: boolean;
  pathParameters: Array<{
    name: string;
    description: string;
    schema: Record<string, unknown>;
  }>;
  requestBodySchema: Record<string, unknown> | null;
  parametersJsonSchema: Record<string, unknown>;
}

interface OpenApiParam {
  name?: string;
  in?: string;
  required?: boolean;
  description?: string;
  schema?: Record<string, unknown>;
  $ref?: string;
}

interface OpenApiOperation {
  operationId?: string;
  summary?: string;
  description?: string;
  security?: unknown[];
  parameters?: OpenApiParam[];
  requestBody?: {
    required?: boolean;
    content?: {
      'application/json'?: {
        schema?: Record<string, unknown>;
      };
    };
  };
}

interface OpenApiDoc {
  openapi: string;
  paths: Record<string, Record<string, OpenApiOperation>>;
  components?: {
    schemas?: Record<string, Record<string, unknown>>;
    parameters?: Record<string, OpenApiParam>;
  };
}

function resolveRef(
  doc: OpenApiDoc,
  node: unknown,
  seen: Set<string> = new Set(),
): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => resolveRef(doc, item, seen));
  }
  if (typeof node !== 'object' || node === null) {
    return node;
  }
  const obj = node as Record<string, unknown>;
  if (typeof obj.$ref === 'string') {
    const ref = obj.$ref;
    if (ref.startsWith('#/components/schemas/') && !seen.has(ref)) {
      const key = ref.slice('#/components/schemas/'.length);
      const target = doc.components?.schemas?.[key];
      if (target) {
        const nextSeen = new Set(seen);
        nextSeen.add(ref);
        return resolveRef(doc, target, nextSeen);
      }
    }
    return obj;
  }
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    result[k] = resolveRef(doc, v, seen);
  }
  return result;
}

/**
 * Generates the exact 14 authenticated conversation tools from orch.openapi.yaml.
 * Operations with `security: []` (verify_desktop_token, record_step) are excluded per SOW W19 & pp. 26, 38.
 */
export function generateToolsFromOpenApiYaml(openApiYamlContent: string): GeneratedOpenApiTool[] {
  const doc = yaml.load(openApiYamlContent) as OpenApiDoc;
  const tools: GeneratedOpenApiTool[] = [];

  for (const [pathKey, pathItem] of Object.entries(doc.paths)) {
    for (const [methodLower, op] of Object.entries(pathItem)) {
      const method = methodLower.toUpperCase();
      if (method !== 'GET' && method !== 'POST') {
        continue;
      }
      // Exclude unauthenticated machine callbacks (verify_desktop_token, record_step)
      if (Array.isArray(op.security) && op.security.length === 0) {
        continue;
      }
      if (!op.operationId) {
        continue;
      }

      const pathParams: GeneratedOpenApiTool['pathParameters'] = [];
      let requiresIdempotencyKey = false;

      for (const rawParam of op.parameters ?? []) {
        const param =
          rawParam.$ref && rawParam.$ref.startsWith('#/components/parameters/')
            ? doc.components?.parameters?.[rawParam.$ref.slice('#/components/parameters/'.length)] ?? rawParam
            : rawParam;
        if (param.in === 'header' && param.name === 'Idempotency-Key') {
          requiresIdempotencyKey = true;
        } else if (param.in === 'path' && param.name) {
          pathParams.push({
            name: param.name,
            description: param.description ?? '',
            schema: (resolveRef(doc, param.schema ?? { type: 'string' }) as Record<string, unknown>),
          });
        }
      }

      const rawBodySchema = op.requestBody?.content?.['application/json']?.schema ?? null;
      const bodySchema = rawBodySchema
        ? (resolveRef(doc, rawBodySchema) as Record<string, unknown>)
        : null;

      const properties: Record<string, unknown> = {};
      const required: string[] = [];

      for (const p of pathParams) {
        properties[p.name] = p.schema;
        required.push(p.name);
      }
      if (bodySchema) {
        properties.body = bodySchema;
        required.push('body');
      }

      tools.push({
        operationId: op.operationId,
        method,
        path: pathKey,
        summary: op.summary ?? op.operationId,
        description: op.description ?? '',
        requiresIdempotencyKey,
        pathParameters: pathParams,
        requestBodySchema: bodySchema,
        parametersJsonSchema: {
          type: 'object',
          additionalProperties: false,
          properties,
          required,
        },
      });
    }
  }

  return tools;
}

export function generateToolsFromOpenApiFile(openApiYamlPath: string): GeneratedOpenApiTool[] {
  return generateToolsFromOpenApiYaml(readFileSync(openApiYamlPath, 'utf8'));
}
