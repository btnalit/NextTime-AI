import type { Operation } from '@nexttime/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  GateOwnedParamRefusedError,
  OperationRefusedError,
  ParamsSchemaInvalidError,
  ParamsValidationError,
  TransportInvokeError,
  TransportOutcomeUnknownError,
} from '../errors.js';
import { assertParamsValid } from '../params-validation.js';
import { mapGatekeeperError } from '../server.js';
import {
  HttpTransport,
  type OpenApiDocumentLike,
  encodePathSegment,
  gateOwnedParamsOf,
  importOpenApi,
  isGateOwnedHeader,
  isGateOwnedQueryParam,
  resolveBindingUrl,
} from './http.js';

describe('importOpenApi', () => {
  const document = {
    paths: {
      '/stock': {
        get: {
          operationId: 'stock_list',
          summary: 'List stock items',
          parameters: [{ name: 'sku', in: 'query' as const }],
        },
        post: { operationId: 'stock_adjust' },
      },
      '/stock/{id}': {
        delete: {},
      },
    },
  };

  it('imports GET as observe and POST as execute with default blast radii by verb', () => {
    const operations = importOpenApi(document);
    const get = operations.find((op) => op.name === 'stock_list');
    const post = operations.find((op) => op.name === 'stock_adjust');
    const del = operations.find(
      (op) => op.binding.kind === 'http' && op.binding.method === 'DELETE',
    );

    expect(get?.mode).toBe('observe');
    expect(get?.blast_radius).toBe('low');
    expect(get?.auto_approvable).toBe(true);

    expect(post?.mode).toBe('execute');
    expect(post?.blast_radius).toBe('medium');
    expect(post?.auto_approvable).toBe(false);
    expect(post?.await_decision).toBe(true);

    expect(del?.mode).toBe('execute');
    expect(del?.blast_radius).toBe('high');
  });

  it('keeps each parameter\'s own "in" on its params_schema property (review lane 5, P2-4)', () => {
    const operations = importOpenApi(document);
    const get = operations.find((op) => op.name === 'stock_list');
    const schema = get?.params_schema as { properties?: Record<string, { 'x-in'?: string }> };
    expect(schema.properties?.sku?.['x-in']).toBe('query');
  });

  it('S8 W2-K1 (CO1/B3): description prefers summary, then description, then a synthesized fallback — never blank', () => {
    const operations = importOpenApi(document);
    const get = operations.find((op) => op.name === 'stock_list');
    const post = operations.find((op) => op.name === 'stock_adjust');
    const del = operations.find(
      (op) => op.binding.kind === 'http' && op.binding.method === 'DELETE',
    );
    expect(get?.description).toBe('List stock items');
    expect(post?.description).toBe('POST /stock');
    expect(del?.description).toBe('DELETE /stock/{id}');
  });
});

describe('importOpenApi — what the gate owns is never a param (review of #532)', () => {
  it('leaves out cookies, gate-owned headers and credential query params, and their required', () => {
    const [operation] = importOpenApi({
      paths: {
        '/logs': {
          get: {
            operationId: 'logs_query',
            parameters: [
              { name: 'q', in: 'query', required: true },
              { name: 'page_token', in: 'query' },
              { name: 'api_key', in: 'query', required: true },
              { name: 'Authorization', in: 'header', required: true },
              { name: 'X-Scope-OrgID', in: 'header' },
              { name: 'X-Page-Token', in: 'header' },
              { name: '$skipToken', in: 'query' },
              { name: 'session', in: 'cookie' },
            ],
          },
        },
      },
    });
    const schema = operation?.params_schema as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(Object.keys(schema.properties ?? {})).toEqual([
      'q',
      'page_token',
      'X-Page-Token',
      '$skipToken',
    ]);
    expect(schema.required).toEqual(['q']);
  });
});

/**
 * Legacy 197 (#532 review N): `importOpenApi` read neither a path item's own `parameters` nor any
 * `$ref`, so a `$ref` request body added nothing and an Operation with no other parameter got
 * `params_schema: {}`, which accepts anything.
 */
describe('importOpenApi — path item parameters and $ref (legacy 197)', () => {
  type Schema = {
    type?: string;
    properties?: Record<string, Record<string, unknown>>;
    required?: string[];
  };
  const schemaOf = (operations: Operation[], name: string): Schema =>
    operations.find((op) => op.name === name)?.params_schema as Schema;

  const components = {
    parameters: {
      Limit: { name: 'limit', in: 'query', schema: { $ref: '#/components/schemas/Limit' } },
      LimitAgain: { $ref: '#/components/parameters/Limit' },
    },
    requestBodies: {
      NewPet: {
        content: { 'application/json': { schema: { $ref: '#/components/schemas/NewPet' } } },
      },
    },
    schemas: {
      Limit: { type: 'integer', minimum: 1, maximum: 100 },
      Tag: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] },
      NewPet: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          tags: { type: 'array', items: { $ref: '#/components/schemas/Tag' } },
          // A property may be called `default`: it is a schema, written out like any other.
          default: { $ref: '#/components/schemas/Tag' },
        },
        required: ['name'],
        example: { tags: [{ $ref: '#/components/schemas/Tag' }] },
      },
      'a/b~c': { type: 'string', maxLength: 3 },
    },
  };

  it("takes the path item's parameters on every method; an Operation's own one of the same name and place replaces it", () => {
    const operations = importOpenApi({
      paths: {
        '/pets/{petId}': {
          parameters: [
            { name: 'petId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'X-Request-Id', in: 'header', required: true, schema: { type: 'string' } },
            { name: 'verbose', in: 'query', schema: { type: 'boolean' } },
          ],
          get: {
            operationId: 'pet_get',
            parameters: [
              // Replaces the path item's: its own schema, and no longer required.
              { name: 'X-Request-Id', in: 'header', schema: { format: 'uuid' } },
              { name: 'fields', in: 'query' },
            ],
          },
          delete: { operationId: 'pet_delete' },
        },
      },
    });
    expect(schemaOf(operations, 'pet_get')).toEqual({
      type: 'object',
      properties: {
        petId: { type: 'string', 'x-in': 'path' },
        verbose: { type: 'boolean', 'x-in': 'query' },
        'X-Request-Id': { format: 'uuid', 'x-in': 'header' },
        fields: { 'x-in': 'query' },
      },
      required: ['petId'],
    });
    expect(schemaOf(operations, 'pet_delete')).toEqual({
      type: 'object',
      properties: {
        petId: { type: 'string', 'x-in': 'path' },
        'X-Request-Id': { type: 'string', 'x-in': 'header' },
        verbose: { type: 'boolean', 'x-in': 'query' },
      },
      required: ['petId', 'X-Request-Id'],
    });
  });

  it("leaves a path item's gate-owned parameters out, as an Operation's own", () => {
    const [operation] = importOpenApi({
      paths: {
        '/logs': {
          parameters: [
            { name: 'Authorization', in: 'header', required: true },
            { name: 'api_key', in: 'query', required: true },
            { name: 'session', in: 'cookie' },
            { name: 'q', in: 'query' },
          ],
          get: { operationId: 'logs_query' },
        },
      },
    });
    expect(operation?.params_schema).toEqual({
      type: 'object',
      properties: { q: { 'x-in': 'query' } },
    });
  });

  it('follows $ref to parameters, request bodies and schemas in the same document', () => {
    const operations = importOpenApi({
      components,
      paths: {
        '/pets': {
          get: {
            operationId: 'pets_list',
            parameters: [{ $ref: '#/components/parameters/LimitAgain' }],
          },
          post: {
            operationId: 'pet_create',
            requestBody: { $ref: '#/components/requestBodies/NewPet' },
          },
        },
      },
    });
    expect(schemaOf(operations, 'pets_list')).toEqual({
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 100, 'x-in': 'query' } },
    });
    const tag = { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] };
    expect(schemaOf(operations, 'pet_create')).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string' },
        tags: { type: 'array', items: tag },
        default: tag,
      },
      required: ['name'],
    });
    // The gate's own validator has no document to resolve a `$ref` against: what it gets compiles
    // and holds the call to the document's schema.
    const create = operations.find((op) => op.name === 'pet_create');
    const schema = create?.params_schema ?? {};
    expect(() =>
      assertParamsValid('pet_create', schema, { name: 'rex', tags: [{ label: 'a' }] }),
    ).not.toThrow();
    expect(() => assertParamsValid('pet_create', schema, { name: 'rex', tags: [{}] })).toThrow(
      ParamsValidationError,
    );
    expect(() => assertParamsValid('pet_create', schema, { name: 'rex', owner: 'x' })).toThrow(
      ParamsValidationError,
    );
    expect(() =>
      assertParamsValid('pets_list', schemaOf(operations, 'pets_list'), { limit: 0 }),
    ).toThrow(ParamsValidationError);
  });

  it("copies a value that is data as it is: an example's `$ref` is not followed", () => {
    const [operation] = importOpenApi({
      components,
      paths: {
        '/pets': {
          post: {
            operationId: 'pet_create',
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: { nick: { $ref: '#/components/schemas/NewPet' } },
                  },
                },
              },
            },
          },
        },
      },
    });
    const nick = (operation?.params_schema as Schema).properties?.nick;
    expect(nick?.example).toEqual({ tags: [{ $ref: '#/components/schemas/Tag' }] });
  });

  it('reads RFC 6901 escapes in a pointer, and only names the document has', () => {
    const operations = importOpenApi({
      components,
      paths: {
        '/a': {
          get: {
            operationId: 'escaped',
            parameters: [
              { name: 'v', in: 'query', schema: { $ref: '#/components/schemas/a~1b~0c' } },
            ],
          },
          post: {
            operationId: 'inherited',
            parameters: [{ $ref: '#/components/parameters/constructor' }],
          },
        },
      },
    });
    expect(schemaOf(operations, 'escaped').properties?.v).toEqual({
      type: 'string',
      maxLength: 3,
      'x-in': 'query',
    });
    // `constructor` is on every object's prototype, not a parameter the document declares.
    expect(schemaOf(operations, 'inherited')).toEqual({ type: 'object', properties: {} });
  });

  it('a parameter or property called `__proto__` stays a property, not the prototype', () => {
    const [operation] = importOpenApi(
      JSON.parse(`{
        "paths": { "/odd": { "post": {
          "operationId": "odd",
          "parameters": [{ "name": "__proto__", "in": "query", "schema": { "type": "string" } }],
          "requestBody": { "content": { "application/json": { "schema": {
            "type": "object",
            "properties": { "nested": { "type": "object", "properties": {
              "__proto__": { "type": "integer" } } } }
          } } } }
        } } }
      }`) as OpenApiDocumentLike,
    );
    const properties = (operation?.params_schema as Schema).properties ?? {};
    expect(Object.getPrototypeOf(properties)).toBe(Object.prototype);
    expect(Object.keys(properties)).toEqual(['__proto__', 'nested']);
    const nested = properties.nested?.properties as Record<string, unknown>;
    expect(Object.getPrototypeOf(nested)).toBe(Object.prototype);
    expect(Object.keys(nested)).toEqual(['__proto__']);
  });

  it('writes a schema that contains itself out once along each path, `{}` where it recurs', () => {
    const [operation] = importOpenApi({
      components: {
        schemas: {
          Node: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              children: { type: 'array', items: { $ref: '#/components/schemas/Node' } },
            },
          },
        },
      },
      paths: {
        '/tree': {
          put: {
            operationId: 'tree_put',
            requestBody: {
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } },
            },
          },
        },
      },
    });
    expect(operation?.params_schema).toEqual({
      type: 'object',
      properties: {
        label: { type: 'string' },
        children: { type: 'array', items: {} },
      },
    });
  });

  it('a parameter or body it cannot read leaves a schema that takes only what it could read, never `{}`', () => {
    const operations = importOpenApi({
      components,
      paths: {
        '/elsewhere': {
          post: {
            operationId: 'body_in_another_document',
            requestBody: {
              content: { 'application/json': { schema: { $ref: 'pets.yaml#/Pet' } } },
            },
          },
          put: {
            operationId: 'request_body_missing',
            parameters: [{ name: 'dryRun', in: 'query', schema: { type: 'boolean' } }],
            requestBody: { $ref: '#/components/requestBodies/Gone' },
          },
          patch: {
            operationId: 'only_request_body_missing',
            requestBody: { $ref: '#/components/requestBodies/Gone' },
          },
          get: {
            operationId: 'parameter_missing',
            parameters: [{ $ref: '#/components/parameters/Gone' }],
          },
        },
      },
    });
    expect(schemaOf(operations, 'body_in_another_document')).toEqual({
      type: 'object',
      properties: {},
    });
    expect(schemaOf(operations, 'request_body_missing')).toEqual({
      type: 'object',
      properties: { dryRun: { type: 'boolean', 'x-in': 'query' } },
    });
    expect(schemaOf(operations, 'only_request_body_missing')).toEqual({
      type: 'object',
      properties: {},
    });
    expect(schemaOf(operations, 'parameter_missing')).toEqual({ type: 'object', properties: {} });
    for (const op of operations) {
      expect(() => assertParamsValid(op.name, op.params_schema, { anything: 1 })).toThrow(
        ParamsValidationError,
      );
      expect(() => assertParamsValid(op.name, op.params_schema, {})).not.toThrow();
    }
  });

  it('references that fan out stop being written out past a bound: the schema does not compile, so calls are refused', () => {
    // L0 uses L1 twice, L1 uses L2 twice, … — written out in full this is 2^40 objects.
    const schemas: Record<string, unknown> = { L40: { type: 'string' } };
    for (let level = 0; level < 40; level += 1) {
      const next = { $ref: `#/components/schemas/L${level + 1}` };
      schemas[`L${level}`] = { type: 'object', properties: { a: next, b: next } };
    }
    const started = Date.now();
    const [operation] = importOpenApi({
      components: { schemas },
      paths: {
        '/fan': {
          post: {
            operationId: 'fan_out',
            requestBody: {
              content: { 'application/json': { schema: { $ref: '#/components/schemas/L0' } } },
            },
          },
        },
      },
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    const schema = operation?.params_schema ?? {};
    expect(JSON.stringify(schema)).toContain('"$ref"');
    expect(() => assertParamsValid('fan_out', schema, { a: {} })).toThrow(ParamsSchemaInvalidError);
  });

  // Review #501 on #1354 (P2): what references copy is bounded per Operation and per document.
  const INLINE_LIMIT = { $ref: '#/x-nexttime-inline-limit' };
  const bodyRef = (ref: string) => ({
    content: { 'application/json': { schema: { $ref: ref } } },
  });

  it('a document whose Operations all use one schema stops writing it out once the document has spent its share', () => {
    const properties: Record<string, unknown> = {};
    for (let i = 0; i < 60; i += 1) properties[`p${i}`] = { type: 'string', description: 'text' };
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 1000; i += 1) {
      paths[`/r${i}`] = {
        post: { operationId: `op${i}`, requestBody: bodyRef('#/components/schemas/Wide') },
      };
    }
    const started = Date.now();
    const operations = importOpenApi({
      components: { schemas: { Wide: { type: 'object', properties } } },
      paths,
    } as OpenApiDocumentLike);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(operations).toHaveLength(1000);
    expect(Object.keys(schemaOf(operations, 'op0').properties ?? {})).toHaveLength(60);
    expect(schemaOf(operations, 'op999')).toEqual(INLINE_LIMIT);
    const limited = operations.filter((op) => '$ref' in op.params_schema);
    expect(limited.length).toBeGreaterThan(100);
    expect(limited.length).toBeLessThan(900);
    expect(JSON.stringify(operations).length).toBeLessThan(5_000_000);
    expect(() => assertParamsValid('op999', schemaOf(operations, 'op999'), {})).toThrow(
      ParamsSchemaInvalidError,
    );
  });

  it('a large schema used by reference — as a schema, a parameter or a request body — is not copied into every Operation', () => {
    const properties: Record<string, unknown> = {};
    for (let i = 0; i < 30_000; i += 1) properties[`p${i}`] = { type: 'string' };
    const big = { type: 'object', properties };
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 100; i += 1) {
      paths[`/r${i}`] = {
        post: { operationId: `schema${i}`, requestBody: bodyRef('#/components/schemas/Big') },
        put: {
          operationId: `body${i}`,
          requestBody: { $ref: '#/components/requestBodies/Big' },
        },
        get: { operationId: `param${i}`, parameters: [{ $ref: '#/components/parameters/Big' }] },
      };
    }
    const started = Date.now();
    const operations = importOpenApi({
      components: {
        schemas: { Big: big },
        requestBodies: { Big: { content: { 'application/json': { schema: big } } } },
        parameters: { Big: { name: 'filter', in: 'query', schema: big } },
      },
      paths,
    } as OpenApiDocumentLike);
    expect(Date.now() - started).toBeLessThan(3_000);
    for (const op of operations) expect(op.params_schema).toEqual(INLINE_LIMIT);
    expect(JSON.stringify(operations).length).toBeLessThan(200_000);
  });

  it('what an Operation writes in place is copied once, whatever its size — only what references copy counts', () => {
    const properties: Record<string, unknown> = {};
    for (let i = 0; i < 30_000; i += 1) properties[`p${i}`] = { type: 'string' };
    const codes = Array.from({ length: 100_000 }, (_, i) => `code-${i}`);
    const operations = importOpenApi({
      components: { schemas: { Codes: { type: 'string', enum: codes } } },
      paths: {
        '/wide': {
          post: {
            operationId: 'wide_in_place',
            parameters: [{ name: 'code', in: 'query', schema: { type: 'string', enum: codes } }],
            requestBody: {
              content: { 'application/json': { schema: { type: 'object', properties } } },
            },
          },
          get: {
            operationId: 'codes_by_reference',
            parameters: [
              { name: 'code', in: 'query', schema: { $ref: '#/components/schemas/Codes' } },
            ],
          },
        },
      },
    } as OpenApiDocumentLike);
    const inPlace = schemaOf(operations, 'wide_in_place');
    expect(Object.keys(inPlace.properties ?? {})).toHaveLength(30_001);
    expect(inPlace.properties?.code?.enum).toHaveLength(100_000);
    // An `enum` copied out of a reference counts by its size.
    expect(schemaOf(operations, 'codes_by_reference')).toEqual(INLINE_LIMIT);
  });

  it('following a reference costs too: many entries following one long chain, a loop or a long pointer stay bounded', () => {
    const longName = 'n'.repeat(1024);
    const parameters: Record<string, unknown> = {
      [`P63${longName}`]: { name: 'p', in: 'query', schema: { type: 'string' } },
      LoopA: { $ref: '#/components/parameters/LoopB' },
      LoopB: { $ref: '#/components/parameters/LoopA' },
    };
    for (let hop = 62; hop >= 0; hop -= 1) {
      parameters[`P${hop}${longName}`] = { $ref: `#/components/parameters/P${hop + 1}${longName}` };
    }
    const chain = Array.from({ length: 4_000 }, () => ({
      $ref: `#/components/parameters/P0${longName}`,
    }));
    const loop = Array.from({ length: 4_000 }, () => ({ $ref: '#/components/parameters/LoopA' }));
    const paths: Record<string, unknown> = {};
    for (const [prefix, entries] of [
      ['chain', chain],
      ['loop', loop],
    ] as const) {
      const item: Record<string, unknown> = { parameters: entries };
      for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
        item[method] = { operationId: `${prefix}_${method}` };
      }
      paths[`/${prefix}`] = item;
    }
    const started = Date.now();
    const operations = importOpenApi({ components: { parameters }, paths } as OpenApiDocumentLike);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(operations).toHaveLength(10);
    for (const op of operations)
      expect([op.name, op.params_schema]).toEqual([op.name, INLINE_LIMIT]);
  });

  it('a schema reached through a long pointer pays for the pointer each time it is followed', () => {
    const longName = 'n'.repeat(64 * 1024);
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 1000; i += 1) {
      paths[`/r${i}`] = {
        post: { operationId: `op${i}`, requestBody: bodyRef('#/components/schemas/Short') },
      };
    }
    const started = Date.now();
    const operations = importOpenApi({
      components: {
        schemas: {
          Short: { $ref: `#/components/schemas/${longName}` },
          [longName]: { type: 'object', properties: { id: { type: 'string' } } },
        },
      },
      paths,
    } as OpenApiDocumentLike);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(schemaOf(operations, 'op0')).toEqual({
      type: 'object',
      properties: { id: { type: 'string' } },
    });
    expect(operations.filter((op) => '$ref' in op.params_schema).length).toBeGreaterThan(800);
  });

  it('a schema nested past the depth limit is refused the same way', () => {
    let deep: Record<string, unknown> = { type: 'string' };
    for (let i = 0; i < 600; i += 1) deep = { type: 'array', items: deep };
    const [operation] = importOpenApi({
      paths: {
        '/deep': {
          get: { operationId: 'deep', parameters: [{ name: 'q', in: 'query', schema: deep }] },
        },
      },
    });
    expect(operation?.params_schema).toEqual(INLINE_LIMIT);
  });

  // Review #501 on #1354 (P3): a `$ref`'s sibling never loosens what it points at.
  it("a `$ref`'s sibling that restates the target's own constraint keeps both; annotations and new constraints sit beside it", () => {
    const operations = importOpenApi({
      components: {
        schemas: {
          Code: { type: 'string', maxLength: 3, description: 'A code.' },
          Pet: { type: 'object', properties: { name: { type: 'string' } } },
        },
      },
      paths: {
        '/codes': {
          get: {
            operationId: 'codes_get',
            parameters: [
              {
                name: 'clash',
                in: 'query',
                schema: { $ref: '#/components/schemas/Code', maxLength: 100 },
              },
              {
                name: 'annotated',
                in: 'query',
                schema: { $ref: '#/components/schemas/Code', description: 'Another code.' },
              },
              {
                name: 'narrowed',
                in: 'query',
                schema: { $ref: '#/components/schemas/Code', pattern: '^[A-Z]+$' },
              },
            ],
          },
          put: {
            operationId: 'codes_put',
            requestBody: {
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/Pet', type: 'object' },
                },
              },
            },
          },
          post: {
            operationId: 'codes_post',
            requestBody: {
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/Code', type: 'object' },
                },
              },
            },
          },
        },
      },
    });
    const get = schemaOf(operations, 'codes_get');
    expect(get.properties?.clash).toEqual({
      allOf: [{ type: 'string', maxLength: 3, description: 'A code.' }, { maxLength: 100 }],
      'x-in': 'query',
    });
    expect(get.properties?.annotated).toEqual({
      type: 'string',
      maxLength: 3,
      description: 'Another code.',
      'x-in': 'query',
    });
    expect(get.properties?.narrowed).toEqual({
      type: 'string',
      maxLength: 3,
      description: 'A code.',
      pattern: '^[A-Z]+$',
      'x-in': 'query',
    });
    expect(() => assertParamsValid('codes_get', get, { clash: 'abcdef' })).toThrow(
      ParamsValidationError,
    );
    expect(() => assertParamsValid('codes_get', get, { clash: 'abc' })).not.toThrow();
    expect(() => assertParamsValid('codes_get', get, { narrowed: 'abc' })).toThrow(
      ParamsValidationError,
    );
    // A sibling that says what the target already says is no clash.
    expect(schemaOf(operations, 'codes_put')).toEqual({
      type: 'object',
      properties: { name: { type: 'string' } },
    });
    // A request body that comes out as `allOf` is not read: the schema takes nothing else.
    expect(schemaOf(operations, 'codes_post')).toEqual({ type: 'object', properties: {} });
  });

  // Legacy 799: a sibling that changes what one of the target's keywords means is no more written
  // into it than one that replaces it.
  it("a `$ref`'s sibling of a keyword family the target already uses, or beside `unevaluated*`, is kept under `allOf`", () => {
    const meta = (sibling: Record<string, unknown>) => ({
      type: 'object',
      properties: { meta: { $ref: '#/components/schemas/Closed', ...sibling } },
    });
    const body = (schema: Record<string, unknown>) => ({
      content: { 'application/json': { schema } },
    });
    const operations = importOpenApi({
      components: {
        schemas: {
          Closed: { type: 'object', additionalProperties: false },
          Strict: { type: 'object', unevaluatedProperties: false },
        },
      },
      paths: {
        '/meta': {
          post: {
            operationId: 'meta_post',
            requestBody: body(meta({ properties: { extra: { type: 'string' } } })),
          },
          put: { operationId: 'meta_put', requestBody: body(meta({ required: ['extra'] })) },
          patch: {
            operationId: 'meta_patch',
            requestBody: body({
              type: 'object',
              properties: {
                meta: { $ref: '#/components/schemas/Strict', maxProperties: 2 },
                tagged: { $ref: '#/components/schemas/Closed', 'x-origin': 'billing' },
              },
            }),
          },
        },
      },
    });
    const post = schemaOf(operations, 'meta_post');
    expect(post.properties?.meta).toEqual({
      allOf: [
        { type: 'object', additionalProperties: false },
        { properties: { extra: { type: 'string' } } },
      ],
    });
    // Written in, `properties` would let through what `additionalProperties: false` refuses.
    expect(() => assertParamsValid('meta_post', post, { meta: { extra: 'x' } })).toThrow(
      ParamsValidationError,
    );
    expect(() => assertParamsValid('meta_post', post, { meta: {} })).not.toThrow();
    // A keyword that holds on its own is still written in.
    expect(schemaOf(operations, 'meta_put').properties?.meta).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['extra'],
    });
    const patch = schemaOf(operations, 'meta_patch');
    expect(patch.properties?.meta).toEqual({
      allOf: [{ type: 'object', unevaluatedProperties: false }, { maxProperties: 2 }],
    });
    // An extension no validator reads is an annotation.
    expect(patch.properties?.tagged).toEqual({
      type: 'object',
      additionalProperties: false,
      'x-origin': 'billing',
    });
  });

  it('each keyword family, a keyword not named, and a reference that recurs keep their siblings under `allOf`; a sibling `unevaluatedProperties` is written in', () => {
    const families: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      [
        'props',
        { type: 'object', properties: { a: { type: 'string' } } },
        { additionalProperties: false },
      ],
      ['tuple', { type: 'array', prefixItems: [{ type: 'string' }] }, { items: false }],
      ['contains', { type: 'array', contains: { type: 'string' } }, { minContains: 2 }],
      ['cond', { type: 'string', if: { minLength: 3 } }, { else: { pattern: '^a' } }],
      ['named', { type: 'object' }, { $id: 'https://example.invalid/other' }],
    ];
    const schemas: Record<string, unknown> = {
      Self: { $ref: '#/components/schemas/Self' },
      Pet: { type: 'object', properties: { name: { type: 'string' } } },
    };
    const properties: Record<string, unknown> = {};
    for (const [name, target, sibling] of families) {
      schemas[name] = target;
      properties[name] = { $ref: `#/components/schemas/${name}`, ...sibling };
    }
    const body = (schema: Record<string, unknown>) => ({
      content: { 'application/json': { schema } },
    });
    const operations = importOpenApi({
      components: { schemas },
      paths: {
        '/f': {
          post: { operationId: 'families', requestBody: body({ type: 'object', properties }) },
          put: {
            operationId: 'closed_pet',
            requestBody: body({ $ref: '#/components/schemas/Pet', unevaluatedProperties: false }),
          },
          patch: {
            operationId: 'tagged_pet',
            requestBody: body({
              $ref: '#/components/schemas/Pet',
              discriminator: { propertyName: 'name' },
            }),
          },
          delete: {
            operationId: 'self_body',
            requestBody: body({ $ref: '#/components/schemas/Self', maxProperties: 2 }),
          },
        },
      },
    });
    const read = schemaOf(operations, 'families').properties ?? {};
    for (const [name, target, sibling] of families) {
      expect([name, read[name]]).toEqual([name, { allOf: [target, sibling] }]);
    }
    // OpenAPI 3.1's way to close what a `$ref` points at: the body is read, closed as before.
    expect(schemaOf(operations, 'closed_pet')).toEqual({
      type: 'object',
      properties: { name: { type: 'string' } },
    });
    expect(schemaOf(operations, 'tagged_pet')).toEqual({
      type: 'object',
      properties: { name: { type: 'string' } },
    });
    // A reference that comes back to itself stays a body that is not read.
    expect(schemaOf(operations, 'self_body')).toEqual({ type: 'object', properties: {} });
  });

  it("OpenAPI 3.0's `nullable` beside a `$ref` stays with the target — beside a sibling kept under `allOf` too — and is left out where the target has no `type`", () => {
    const operations = importOpenApi({
      components: {
        schemas: {
          Code: { type: 'string', maxLength: 3 },
          Colour: { enum: ['red', 'green'] },
        },
      },
      paths: {
        '/codes': {
          post: {
            operationId: 'codes_nullable',
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      plain: { $ref: '#/components/schemas/Code', nullable: true },
                      clash: { $ref: '#/components/schemas/Code', nullable: true, maxLength: 100 },
                      untyped: { $ref: '#/components/schemas/Colour', nullable: true },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    const schema = schemaOf(operations, 'codes_nullable');
    expect(schema.properties).toEqual({
      plain: { type: 'string', maxLength: 3, nullable: true },
      clash: { allOf: [{ type: 'string', maxLength: 3, nullable: true }, { maxLength: 100 }] },
      untyped: { enum: ['red', 'green'] },
    });
    // Each compiles — ajv refuses `nullable` without `type` beside it.
    expect(() =>
      assertParamsValid('codes_nullable', schema, { plain: null, clash: null }),
    ).not.toThrow();
    expect(() => assertParamsValid('codes_nullable', schema, { clash: 'abcd' })).toThrow(
      ParamsValidationError,
    );
    expect(() => assertParamsValid('codes_nullable', schema, { untyped: null })).toThrow(
      ParamsValidationError,
    );
    expect(() => assertParamsValid('codes_nullable', schema, { untyped: 'red' })).not.toThrow();
  });

  it('a request body that is nothing but a reference to itself, or combines schemas at its top, takes nothing', () => {
    const operations = importOpenApi({
      components: {
        schemas: {
          Loop: { $ref: '#/components/schemas/Loop' },
          LoopAll: { allOf: [{ $ref: '#/components/schemas/LoopAll' }] },
          Pet: { type: 'object', properties: { name: { type: 'string' } } },
        },
      },
      paths: {
        '/loop': {
          post: { operationId: 'loop', requestBody: bodyRef('#/components/schemas/Loop') },
          put: { operationId: 'loop_all', requestBody: bodyRef('#/components/schemas/LoopAll') },
          patch: {
            operationId: 'one_of',
            requestBody: {
              content: {
                'application/json': {
                  schema: { oneOf: [{ $ref: '#/components/schemas/Pet' }, { type: 'object' }] },
                },
              },
            },
          },
        },
      },
    });
    for (const name of ['loop', 'loop_all', 'one_of']) {
      expect([name, schemaOf(operations, name)]).toEqual([
        name,
        { type: 'object', properties: {} },
      ]);
    }
  });

  // Legacy 798: the call sends what is left of its params as one JSON object, so a body that is
  // not one is not read — the Operation takes its parameters and nothing else, never `{}`.
  it('a request body that cannot be a JSON object — another media type, an array, a string — takes nothing', () => {
    const json = (schema?: Record<string, unknown>) => ({
      content: { 'application/json': schema === undefined ? {} : { schema } },
    });
    const operations = importOpenApi({
      paths: {
        '/files/{id}': {
          put: {
            operationId: 'upload',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            requestBody: {
              content: {
                'multipart/form-data': {
                  schema: { type: 'object', properties: { file: { type: 'string' } } },
                },
              },
            },
          },
        },
        '/batch': {
          post: {
            operationId: 'batch',
            requestBody: json({ type: 'array', items: { type: 'object' } }),
          },
          put: { operationId: 'note', requestBody: json({ type: 'string' }) },
          patch: { operationId: 'unspecified', requestBody: json() },
          delete: {
            operationId: 'merge_patch',
            requestBody: {
              content: {
                'application/merge-patch+json': {
                  schema: { type: 'object', properties: { name: { type: 'string' } } },
                },
              },
            },
          },
        },
        '/pets': {
          post: {
            operationId: 'pets_charset',
            requestBody: {
              content: {
                'application/json; charset=utf-8': {
                  schema: {
                    type: ['object', 'null'],
                    properties: { name: { type: 'string' } },
                    required: ['name'],
                  },
                },
              },
            },
          },
          put: { operationId: 'free_form', requestBody: json({ type: 'object' }) },
          patch: {
            operationId: 'untyped',
            requestBody: json({ properties: { name: { type: 'string' } } }),
          },
        },
      },
    });
    const upload = schemaOf(operations, 'upload');
    expect(upload).toEqual({
      type: 'object',
      properties: { id: { type: 'string', 'x-in': 'path' } },
      required: ['id'],
    });
    expect(() => assertParamsValid('upload', upload, { id: 'a', file: 'x' })).toThrow(
      ParamsValidationError,
    );
    for (const name of ['batch', 'note', 'merge_patch']) {
      expect([name, schemaOf(operations, name)]).toEqual([
        name,
        { type: 'object', properties: {} },
      ]);
    }
    // JSON written with a parameter is still JSON.
    expect(schemaOf(operations, 'pets_charset')).toEqual({
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
    });
    // A body that declares no `type` is read as before.
    expect(schemaOf(operations, 'untyped')).toEqual({
      type: 'object',
      properties: { name: { type: 'string' } },
    });
    // An object body that names no properties takes any object, as it did; so does JSON with no
    // schema, which may be anything.
    expect(schemaOf(operations, 'free_form')).toEqual({});
    expect(schemaOf(operations, 'unspecified')).toEqual({});
  });

  it('a document with no path item parameters and no $ref imports exactly as before', () => {
    const [operation] = importOpenApi({
      paths: {
        '/stock/{id}': {
          patch: {
            operationId: 'stock_patch',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
              { name: 'note', in: 'header' },
            ],
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: { qty: { type: 'integer', default: 0 } },
                    required: ['qty'],
                  },
                },
              },
            },
          },
        },
      },
    });
    expect(operation?.params_schema).toEqual({
      type: 'object',
      properties: {
        id: { type: 'string', 'x-in': 'path' },
        note: { 'x-in': 'header' },
        qty: { type: 'integer', default: 0 },
      },
      required: ['id', 'qty'],
    });
  });
});

describe('HttpTransport', () => {
  const observeOperation: Operation = {
    name: 'stock.get',
    binding: { kind: 'http', method: 'GET', path: '/stock/{id}' },
    params_schema: {},
    mode: 'observe',
    blast_radius: 'low',
    reversibility: false,
    auto_approvable: true,
    await_decision: false,
    reads: [],
    writes: [],
  };

  it('substitutes path params and puts the rest on the query string for GET', async () => {
    const fetchImpl = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify({ qty: 3 }), { status: 200 }),
    );
    const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });

    const result = await transport.invoke(observeOperation, { id: 'X1', verbose: 'true' }, {});

    expect(result.data).toEqual({ qty: 3 });
    const call = fetchImpl.mock.calls[0];
    expect(call).toBeDefined();
    const [url] = call as NonNullable<typeof call>;
    expect(url.toString()).toBe('https://example.test/stock/X1?verbose=true');
  });

  it('throws TransportInvokeError on a non-2xx response', async () => {
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 500 }));
    const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
    await expect(transport.invoke(observeOperation, { id: 'X1' }, {})).rejects.toThrow(
      /responded 500/,
    );
  });

  it('simulate describes the resolved request without calling fetch', async () => {
    const fetchImpl = vi.fn();
    const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
    const result = await transport.simulate?.(observeOperation, { id: 'X1' }, {});
    expect(result?.description).toContain('GET');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('never lets fetch follow a redirect, so credential headers never follow one (review lane 5, P2-2)', async () => {
    const fetchImpl = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify({ qty: 1 }), { status: 200 }),
    );
    const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
    await transport.invoke(observeOperation, { id: 'X1' }, {});
    const call = fetchImpl.mock.calls[0];
    expect(call).toBeDefined();
    const [, init] = call as NonNullable<typeof call>;
    expect(init?.redirect).toBe('manual');
  });

  it('fails a redirect with its status and target path, not "request failed" (review of #532, item 4)', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response('', { status: 301, headers: { location: '/v2/stock/X1?sig=s3cr3t' } }),
    );
    const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
    const thrown = await transport
      .invoke(observeOperation, { id: 'X1' }, { credential: { token: 'configured-on-the-gate' } })
      .catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(TransportInvokeError);
    expect((thrown as Error).message).toContain('responded 301, a redirect to "/v2/stock/X1"');
    expect((thrown as Error).message).not.toContain('s3cr3t');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('treats 304 as a response, not a redirect', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 304 }));
    const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
    const thrown = await transport
      .invoke(observeOperation, { id: 'X1' }, {})
      .catch((err: unknown) => err);
    expect((thrown as Error).message).toContain('responded 304');
    expect((thrown as Error).message).not.toContain('redirect');
  });

  // Legacy 961: a target that echoes the request (an echo endpoint, a debug body, `whoami`) never
  // hands the agent the credential this gate put on it. FAKE values only.
  describe("the answer leaves without this gate's own credential (legacy 961)", () => {
    const TOKEN = 'FAKE-gate-token-0123/abc+def=';
    const answering = (body: string, init?: ResponseInit) =>
      vi.fn(
        async (_input: string | URL | Request, _init?: RequestInit) => new Response(body, init),
      );
    // Legacy 1135: a body that records whether anything read it. `highWaterMark: 0` keeps the stream
    // from pulling on its own, so `pulled` is true only if the transport read the answer.
    const unreadBody = (text: string) => {
      const seen = { pulled: false, cancelled: false };
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            seen.pulled = true;
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
          },
          cancel() {
            seen.cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return { stream, seen };
    };

    it('masks the echoed header, the token alone, its percent-encoding and a key named by it; logs only the count', async () => {
      const log = vi.fn();
      const fetchImpl = answering(
        JSON.stringify({
          headers: { Authorization: `Bearer ${TOKEN}` },
          url: `https://example.test/stock/X1?access_token=${encodeURIComponent(TOKEN)}`,
          [TOKEN]: 'as a key',
          qty: 3,
        }),
      );
      const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl, log });
      const result = await transport.invoke(
        observeOperation,
        { id: 'X1' },
        { credential: { token: TOKEN } },
      );
      const [, init] = fetchImpl.mock.calls[0] as NonNullable<(typeof fetchImpl.mock.calls)[0]>;
      expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
      expect(result.data).toEqual({
        headers: { Authorization: '[redacted]' },
        url: 'https://example.test/stock/X1?access_token=[redacted]',
        '[redacted]': 'as a key',
        qty: 3,
      });
      expect(JSON.stringify(result.data)).not.toContain('FAKE-gate-token');
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]?.[0]).toBe(
        "http transport: GET /stock/X1: the target's answer held this gate's own credential 3 times; masked before the answer left the gate (legacy 961)",
      );
    });

    it('masks it after JSON escapes are undone, and in an answer that is not JSON', async () => {
      const escaped = JSON.stringify({ echo: TOKEN }).replace('/', '\\/');
      expect(escaped).toContain('\\/');
      for (const [body, expected] of [
        [escaped, { echo: '[redacted]' }],
        [`plain text: x-api-key=${TOKEN}`, 'plain text: x-api-key=[redacted]'],
      ] as const) {
        const transport = new HttpTransport({
          baseUrl: 'https://example.test',
          fetchImpl: answering(body),
          log: () => {},
        });
        const result = await transport.invoke(
          observeOperation,
          { id: 'X1' },
          { credential: { apiKey: TOKEN } },
        );
        expect(result.data).toEqual(expected);
      }
    });

    it('masks each value of a header credential', async () => {
      const transport = new HttpTransport({
        baseUrl: 'https://example.test',
        fetchImpl: answering(JSON.stringify({ seen: 'FAKE-signature-value', other: 'kept' })),
        log: () => {},
      });
      const result = await transport.invoke(
        observeOperation,
        { id: 'X1' },
        { credential: { headers: { 'X-Tenant-Signature': 'FAKE-signature-value' } } },
      );
      expect(result.data).toEqual({ seen: '[redacted]', other: 'kept' });
    });

    it('masks it where a redirect pointed, before the shown target is cut', async () => {
      const fetchImpl = answering('', {
        status: 302,
        headers: { location: `/login/${encodeURIComponent(TOKEN)}/next?sig=s3cr3t` },
      });
      const log = vi.fn();
      const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl, log });
      const thrown = await transport
        .invoke(observeOperation, { id: 'X1' }, { credential: { token: TOKEN } })
        .catch((err: unknown) => err);
      expect(thrown).toBeInstanceOf(TransportInvokeError);
      expect((thrown as Error).message).toContain('a redirect to "/login/[redacted]/next"');
      expect((thrown as Error).message).not.toContain('FAKE-gate-token');
      expect(log).toHaveBeenCalledTimes(1);
    });

    // Legacy 1135 (#1824): a non-2xx answer is never read, so nothing the target echoes in it, this
    // gate's own token included, can reach the failure. Its body is released unread.
    it('never reads a non-2xx answer: what it echoes is not in the failure', async () => {
      const body = unreadBody(JSON.stringify({ error: 'unauthorized', echo: `Bearer ${TOKEN}` }));
      const transport = new HttpTransport({
        baseUrl: 'https://example.test',
        fetchImpl: vi.fn(
          async (_input: string | URL | Request, _init?: RequestInit) =>
            new Response(body.stream, { status: 401 }),
        ),
        log: () => {},
      });
      const thrown = await transport
        .invoke(observeOperation, { id: 'X1' }, { credential: { token: TOKEN } })
        .catch((err: unknown) => err);
      expect(thrown).toBeInstanceOf(TransportInvokeError);
      expect((thrown as Error).message).toMatch(/responded 401/);
      expect(`${(thrown as Error).message} ${JSON.stringify(thrown)}`).not.toContain(
        'FAKE-gate-token',
      );
      expect(body.seen).toEqual({ pulled: false, cancelled: true });
    });

    it('leaves an answer as it was when the call carried no credential, or one too short to mask', async () => {
      const body = JSON.stringify({ echo: `Bearer ${TOKEN}`, short: 'abc' });
      for (const ctx of [{}, { credential: { token: 'abc' } }]) {
        const log = vi.fn();
        const transport = new HttpTransport({
          baseUrl: 'https://example.test',
          fetchImpl: answering(body),
          log,
        });
        const result = await transport.invoke(observeOperation, { id: 'X1' }, ctx);
        expect(result.data).toEqual({ echo: `Bearer ${TOKEN}`, short: 'abc' });
        expect(log).not.toHaveBeenCalled();
      }
    });

    it('refuses an answer nested past what the mask can walk rather than hand it back unread', async () => {
      const depth = 200_000;
      const body = `${'['.repeat(depth)}"${TOKEN}"${']'.repeat(depth)}`;
      const transport = new HttpTransport({
        baseUrl: 'https://example.test',
        fetchImpl: answering(body),
        log: () => {},
      });
      const thrown = await transport
        .invoke(observeOperation, { id: 'X1' }, { credential: { token: TOKEN } })
        .catch((err: unknown) => err);
      expect(thrown).toBeInstanceOf(TransportOutcomeUnknownError);
      expect((thrown as Error).message).toContain(
        "its answer is nested too deep to check for this gate's credential",
      );
    });
  });

  // R-22 (review 2026-10-02): a path parameter can never climb out of its template.
  describe('path parameters stay one segment (R-22)', () => {
    const documentsOperation: Operation = {
      ...observeOperation,
      name: 'kb.documents',
      binding: { kind: 'http', method: 'GET', path: '/api/v1/datasets/{dataset_id}/documents' },
    };
    const parseOperation: Operation = {
      ...observeOperation,
      name: 'document.parse',
      mode: 'execute',
      binding: { kind: 'http', method: 'POST', path: '/api/v1/datasets/{dataset_id}/chunks' },
    };

    it.each([
      ['..'],
      ['.'],
      [''],
      ['%2e%2e'],
      ['%2E%2E'],
      ['.%2e'],
      ['%252e%252e'],
      ['a/../b'],
      ['a%2F..%2Fb'],
      ['a%252Fb'],
      ['..\\windows'],
      ['%5c'],
    ])('refuses %j before any request is made', async (value) => {
      const fetchImpl = vi.fn();
      const transport = new HttpTransport({ baseUrl: 'https://ragflow.test', fetchImpl });
      await expect(
        transport.invoke(documentsOperation, { dataset_id: value }, {}),
      ).rejects.toBeInstanceOf(TransportInvokeError);
      await expect(
        transport.invoke(parseOperation, { dataset_id: value, document_ids: ['d1'] }, {}),
      ).rejects.toThrow(/single path segment|is required/);
      await expect(
        transport.simulate?.(documentsOperation, { dataset_id: value }, {}),
      ).rejects.toThrow(/path parameter "dataset_id"/);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('refuses a missing path parameter instead of rendering an empty segment', async () => {
      const fetchImpl = vi.fn();
      const transport = new HttpTransport({ baseUrl: 'https://ragflow.test', fetchImpl });
      await expect(transport.invoke(documentsOperation, {}, {})).rejects.toThrow(/is required/);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('still encodes an ordinary value as one segment (dots inside a name are fine)', async () => {
      const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
      const transport = new HttpTransport({ baseUrl: 'https://ragflow.test', fetchImpl });
      await transport.invoke(documentsOperation, { dataset_id: 'kb v1.2...final' }, {});
      const [url] = fetchImpl.mock.calls[0] as unknown as [URL];
      expect(url.toString()).toBe(
        'https://ragflow.test/api/v1/datasets/kb%20v1.2...final/documents',
      );
    });

    it('keeps the base URL path prefix for an absolute binding path', async () => {
      const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
      const transport = new HttpTransport({ baseUrl: 'https://host.test/ragflow/', fetchImpl });
      await transport.invoke(documentsOperation, { dataset_id: 'ds1' }, {});
      const [url] = fetchImpl.mock.calls[0] as unknown as [URL];
      expect(url.toString()).toBe('https://host.test/ragflow/api/v1/datasets/ds1/documents');
    });

    it('a leading empty segment can never change the host', async () => {
      const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
      const transport = new HttpTransport({ baseUrl: 'https://host.test', fetchImpl });
      const tenantOperation: Operation = {
        ...observeOperation,
        binding: { kind: 'http', method: 'GET', path: '/{tenant}/items' },
      };
      await expect(transport.invoke(tenantOperation, { tenant: '' }, {})).rejects.toThrow(
        TransportInvokeError,
      );
      // A template that itself starts with "//" stays on the configured host.
      const odd: Operation = {
        ...observeOperation,
        binding: { kind: 'http', method: 'GET', path: '//elsewhere.test/items' },
      };
      await transport.invoke(odd, {}, {});
      const [url] = fetchImpl.mock.calls[0] as unknown as [URL];
      expect(url.host).toBe('host.test');
    });
  });

  describe('encodePathSegment / resolveBindingUrl', () => {
    it('encodePathSegment encodes a plain value and refuses dot segments in any encoding', () => {
      expect(encodePathSegment('id', 'a b')).toBe('a%20b');
      expect(encodePathSegment('id', 42)).toBe('42');
      expect(() => encodePathSegment('id', '..')).toThrow(TransportInvokeError);
      expect(() => encodePathSegment('id', '%2e%2e')).toThrow(TransportInvokeError);
      expect(() => encodePathSegment('id', 'a/../b')).toThrow(TransportInvokeError);
      expect(() => encodePathSegment('id', undefined)).toThrow(/is required/);
    });

    it('resolveBindingUrl joins base path and binding path and keeps a query in the binding', () => {
      expect(resolveBindingUrl('https://h.test', '/a/b').toString()).toBe('https://h.test/a/b');
      expect(resolveBindingUrl('https://h.test/base', '/a').toString()).toBe(
        'https://h.test/base/a',
      );
      expect(resolveBindingUrl('https://h.test/base/', 'a?type=local').toString()).toBe(
        'https://h.test/base/a?type=local',
      );
      expect(resolveBindingUrl('https://h.test/base///', '/a').toString()).toBe(
        'https://h.test/base/a',
      );
    });

    it('a binding path or base URL shaped to backtrack is handled in linear time', async () => {
      const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
      const transport = new HttpTransport({
        baseUrl: `https://host.test/${'/'.repeat(200_000)}x`,
        fetchImpl,
      });
      const braces: Operation = {
        ...observeOperation,
        binding: { kind: 'http', method: 'GET', path: `/${'{'.repeat(200_000)}` },
      };
      const started = performance.now();
      await transport.invoke(braces, {}, {});
      expect(performance.now() - started).toBeLessThan(1_000);
    });
  });

  describe('param "in" routing (review lane 5, P2-4)', () => {
    const postOperation: Operation = {
      name: 'stock.adjust',
      binding: { kind: 'http', method: 'POST', path: '/stock' },
      params_schema: {
        type: 'object',
        properties: {
          qty: { type: 'integer' },
          filter: { type: 'string', 'x-in': 'query' },
          'x-trace-id': { type: 'string', 'x-in': 'header' },
        },
      },
      mode: 'execute',
      blast_radius: 'medium',
      reversibility: false,
      auto_approvable: false,
      await_decision: true,
      reads: [],
      writes: [],
    };

    it('routes an x-in:"query" param to the query string even on a POST', async () => {
      const fetchImpl = vi.fn(
        async (_input: string | URL | Request, _init?: RequestInit) =>
          new Response('{}', { status: 200 }),
      );
      const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
      await transport.invoke(postOperation, { qty: 5, filter: 'active', 'x-trace-id': 't1' }, {});

      const call = fetchImpl.mock.calls[0];
      expect(call).toBeDefined();
      const [url, init] = call as NonNullable<typeof call>;
      expect((url as URL).searchParams.get('filter')).toBe('active');
      expect(JSON.parse((init?.body ?? '{}') as string)).toEqual({ qty: 5 });
      expect((init?.headers as Record<string, string>)['x-trace-id']).toBe('t1');
    });

    it('simulate exposes headerParams without executing', async () => {
      const fetchImpl = vi.fn();
      const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
      const result = await transport.simulate?.(
        postOperation,
        { qty: 5, filter: 'active', 'x-trace-id': 't1' },
        {},
      );
      expect(result?.detail).toMatchObject({ headerParams: { 'x-trace-id': 't1' } });
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  /**
   * Legacy 175 follow-up (review of #532): an OpenAPI import marks a header parameter `x-in:
   * "header"`, and the transport sends it as a real request header. A caller-supplied param must
   * never become a header that says who is calling: refused before anything is sent, whatever
   * the value, on observe (no approval) and apply alike, and in simulate.
   */
  describe('auth headers are never caller params', () => {
    /** Synthetic — spelled out from the alphabet. */
    const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';

    function withHeaderParam(header: string): Operation {
      return {
        name: 'logs.query',
        binding: { kind: 'http', method: 'GET', path: '/logs' },
        params_schema: {
          type: 'object',
          properties: {
            q: { type: 'string', 'x-in': 'query' },
            [header]: { type: 'string', 'x-in': 'header' },
          },
        },
        mode: 'observe',
        blast_radius: 'low',
        reversibility: false,
        auto_approvable: true,
        await_decision: false,
        reads: [],
        writes: [],
      };
    }

    it.each([
      'Authorization',
      'authorization',
      'AUTHORIZATION',
      'Proxy-Authorization',
      'Cookie',
      'X-API-Key',
      'x-api-key',
      'Api-Key',
      'apikey',
      'X-Auth-Token',
      'X-Auth-Email',
      'X-Access-Token',
      'PRIVATE-TOKEN',
      'X-Amz-Security-Token',
      'Ocp-Apim-Subscription-Key',
      'X-Client-Secret',
      'X-Forwarded-User',
      'X-Remote-User',
      'X-WEBAUTH-USER',
      'Impersonate-User',
      'Impersonate-Group',
      'Sudo',
      'DD-APPLICATION-KEY',
      // On whose account, under the gate's credential.
      'X-Scope-OrgID',
      'OpenAI-Organization',
      'X-Goog-User-Project',
      'X-Tenant-Id',
      'X-MS-CLIENT-PRINCIPAL-ID',
      // Where and how the call goes.
      'Host',
      'Forwarded',
      'X-Forwarded-Host',
      'X-Forwarded-For',
      'X-Original-URL',
      'X-HTTP-Method-Override',
      // Review of #532, item 5.
      'es-security-runas-user',
      'X-Run-As',
      'run_as_user',
      'X-Hasura-Role',
      'X-Hasura-User-Id',
      'x-functions-key',
      'x-jwt-assertion',
      'X-Goog-IAP-JWT-Assertion',
      'X-Forwarded-Email',
      'X-Forwarded-Groups',
    ])('refuses a %s header param before any request, on invoke and simulate', async (header) => {
      const fetchImpl = vi.fn();
      const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
      const operation = withHeaderParam(header);
      const params = { q: 'level=error', [header]: `Basic ${FAKE}` };
      for (const call of [
        () => transport.invoke(operation, params, {}),
        () => transport.simulate(operation, params, {}),
      ]) {
        const thrown = await call().catch((err: unknown) => err);
        expect(thrown).toBeInstanceOf(GateOwnedParamRefusedError);
        expect(thrown).toBeInstanceOf(OperationRefusedError);
        expect((thrown as Error).message).toContain(`"${header}"`);
        expect((thrown as Error).message).not.toContain(FAKE);
        expect(mapGatekeeperError(thrown)).toMatchObject({
          status: 403,
          code: 'operation_refused',
        });
      }
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("refuses the header the gate's own credential injection sets, whatever its name", async () => {
      const fetchImpl = vi.fn();
      const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
      const credential = { headers: { 'X-Tenant-Signature': 'configured-on-the-gate' } };
      const thrown = await transport
        .invoke(
          withHeaderParam('x-tenant-signature'),
          { 'x-tenant-signature': 'v' },
          { credential },
        )
        .catch((err: unknown) => err);
      expect(thrown).toBeInstanceOf(GateOwnedParamRefusedError);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it.each([
      'X-Page-Token',
      'X-Next-Page-Token',
      'X-Continuation-Token',
      'Idempotency-Key',
      'X-Request-Id',
      'x-trace-id',
      'Accept-Language',
    ])('sends a %s header param as before', async (header) => {
      const fetchImpl = vi.fn(
        async (_input: string | URL | Request, _init?: RequestInit) =>
          new Response('{}', { status: 200 }),
      );
      const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
      await transport.invoke(withHeaderParam(header), { q: 'x', [header]: 'cursor-2' }, {});
      const init = fetchImpl.mock.calls[0]?.[1];
      expect((init?.headers as Record<string, string>)[header]).toBe('cursor-2');
    });

    function withQueryParams(declared: Record<string, unknown>): Operation {
      return { ...withHeaderParam('x-trace-id'), params_schema: declared };
    }

    it.each([
      ['access_token', { type: 'object', properties: { access_token: { 'x-in': 'query' } } }],
      ['api_key', { type: 'object', properties: { api_key: { 'x-in': 'query' } } }],
      ['apikey', { type: 'object', properties: { apikey: { type: 'string' } } }],
      ['client_secret', { type: 'object', properties: { client_secret: { type: 'string' } } }],
      ['sudo', { type: 'object', properties: { sudo: { type: 'string' } } }],
      // An empty params_schema accepts any param, and a GET puts it on the query string.
      ['access_token', {}],
      ['X-Amz-Security-Token', {}],
    ])('refuses a %s query param before any request', async (name, schema) => {
      const fetchImpl = vi.fn();
      const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
      const thrown = await transport
        .invoke(withQueryParams(schema), { [name]: FAKE }, {})
        .catch((err: unknown) => err);
      expect(thrown).toBeInstanceOf(GateOwnedParamRefusedError);
      expect((thrown as GateOwnedParamRefusedError).location).toBe('query');
      expect((thrown as Error).message).not.toContain(FAKE);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    /** Pagination cursors and retry keys whose names end in `token` (review of #532, round 3). */
    const PAGINATION_TOKENS = [
      'page_token',
      'pageToken',
      'startPageToken',
      'prevPageToken',
      'next_token',
      'NextToken',
      'PaginationToken',
      'pagination_token',
      'continuation-token',
      'continuationToken',
      'x-ms-continuationtoken',
      'syncToken',
      '$skipToken',
      '$skiptoken',
      'skipToken',
      '$deltatoken',
      'starting_token',
      'resumeToken',
      'resume_token',
      'after_token',
      'before_token',
      'nextForwardToken',
      'scroll_token',
      'x-nextpagetoken',
      'Idempotency-Token',
    ];

    it.each([...PAGINATION_TOKENS, 'cursor', 'key', 'q', 'limit'])(
      'sends a %s query param as before',
      async (name) => {
        const fetchImpl = vi.fn(
          async (_input: string | URL | Request, _init?: RequestInit) =>
            new Response('{}', { status: 200 }),
        );
        const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
        await transport.invoke(withQueryParams({}), { [name]: 'cursor-2' }, {});
        const url = fetchImpl.mock.calls[0]?.[0] as URL;
        expect(url.searchParams.get(name)).toBe('cursor-2');
      },
    );

    it('refuses a cookie param and a param that would replace the binding’s own query', async () => {
      const fetchImpl = vi.fn();
      const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
      const cookie: Operation = {
        ...withHeaderParam('x-trace-id'),
        params_schema: { type: 'object', properties: { session_id: { 'x-in': 'cookie' } } },
      };
      const fixed: Operation = {
        ...withHeaderParam('x-trace-id'),
        binding: { kind: 'http', method: 'GET', path: '/search?index=public' },
        params_schema: {},
      };
      for (const [operation, params, location] of [
        [cookie, { session_id: 's1' }, 'cookie'],
        [fixed, { index: 'private' }, 'binding'],
      ] as const) {
        const thrown = await transport.invoke(operation, params, {}).catch((err: unknown) => err);
        expect(thrown).toBeInstanceOf(GateOwnedParamRefusedError);
        expect((thrown as GateOwnedParamRefusedError).location).toBe(location);
      }
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('is case-insensitive and needs no credential to refuse the injection names', () => {
      expect(isGateOwnedHeader(' Authorization ')).toBe(true);
      expect(isGateOwnedHeader('X-Custom', new Set(['x-custom']))).toBe(true);
      expect(isGateOwnedHeader('x-page-token')).toBe(false);
      expect(isGateOwnedHeader('x-csrf-token')).toBe(true);
    });

    it('tells a pagination token from a credential by the word before `token`', () => {
      for (const name of PAGINATION_TOKENS) {
        expect(isGateOwnedQueryParam(name), name).toBe(false);
        expect(isGateOwnedHeader(name), name).toBe(false);
      }
      for (const name of [
        'access_token',
        'refreshToken',
        'id_token',
        'auth_token',
        'sessionToken',
        'X-Session-Token',
        'pageAccessToken',
        'nextAuthToken',
        'x-pagesessiontoken',
      ]) {
        expect(isGateOwnedQueryParam(name), name).toBe(true);
        expect(isGateOwnedHeader(name), name).toBe(true);
      }
    });

    it('routes a hand-written `x-in` without case, so `Header` meets the header guard', async () => {
      const fetchImpl = vi.fn();
      const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
      const operation: Operation = {
        ...withHeaderParam('x-trace-id'),
        params_schema: {
          type: 'object',
          properties: { Authorization: { type: 'string', 'x-in': 'Header' } },
        },
      };
      const thrown = await transport
        .invoke(operation, { Authorization: `Basic ${FAKE}` }, {})
        .catch((err: unknown) => err);
      expect(thrown).toBeInstanceOf(GateOwnedParamRefusedError);
      expect((thrown as GateOwnedParamRefusedError).location).toBe('header');
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it.each([
      'X-Scope-OrgID',
      'x-scope-orgid',
      'Authorization',
      'OpenAI-Organization',
      'X-Tenant-Id',
      'Impersonate-User',
      'X-Forwarded-User',
      'X-Hasura-Role',
      'run_as',
      'jwt',
      'sudo',
    ])(
      'refuses an undeclared GET param named like the %s identity header (review of #532, item 3)',
      async (name) => {
        const fetchImpl = vi.fn();
        const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
        const undeclared: Operation = { ...withHeaderParam('x-trace-id'), params_schema: {} };
        const thrown = await transport
          .invoke(undeclared, { [name]: 'tenant-a' }, {})
          .catch((err: unknown) => err);
        expect(thrown).toBeInstanceOf(GateOwnedParamRefusedError);
        expect((thrown as GateOwnedParamRefusedError).location).toBe('query');
        expect(fetchImpl).not.toHaveBeenCalled();
      },
    );

    it.each(['host', 'Host', 'forwarded', 'X-Forwarded-For', 'x-forwarded-host', 'tenant_id'])(
      'sends an undeclared GET param named %s to the query string: routing names are filters there',
      async (name) => {
        const fetchImpl = vi.fn(
          async (_input: string | URL | Request, _init?: RequestInit) =>
            new Response('{}', { status: 200 }),
        );
        const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
        const undeclared: Operation = { ...withHeaderParam('x-trace-id'), params_schema: {} };
        await transport.invoke(undeclared, { [name]: 'web-1' }, {});
        const url = new URL(String(fetchImpl.mock.calls[0]?.[0]));
        expect(url.searchParams.get(name)).toBe('web-1');
      },
    );

    it('compares a binding’s own query without case', async () => {
      const fetchImpl = vi.fn();
      const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
      const fixed: Operation = {
        ...withHeaderParam('x-trace-id'),
        binding: { kind: 'http', method: 'GET', path: '/items?api-version=1' },
        params_schema: {},
      };
      const thrown = await transport
        .invoke(fixed, { 'API-Version': '2' }, {})
        .catch((err: unknown) => err);
      expect(thrown).toBeInstanceOf(GateOwnedParamRefusedError);
      expect((thrown as GateOwnedParamRefusedError).location).toBe('binding');
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });
});

describe('gateOwnedParamsOf (legacy J)', () => {
  function op(
    method: string,
    path: string,
    properties: Record<string, Record<string, unknown>>,
  ): Operation {
    return {
      name: 'items.call',
      binding: { kind: 'http', method, path },
      params_schema: { type: 'object', properties },
      mode: method === 'GET' ? 'observe' : 'execute',
      blast_radius: 'low',
      reversibility: false,
      auto_approvable: true,
      await_decision: false,
      reads: [],
      writes: [],
    };
  }

  const GET_ITEMS = op('GET', '/items/{token}?api-version=2024-01-01', {
    token: { type: 'string', 'x-in': 'path' },
    Authorization: { type: 'string', 'x-in': 'Header' },
    'X-Request-Id': { type: 'string', 'x-in': 'header' },
    access_token: { type: 'string', 'x-in': 'query' },
    page_token: { type: 'string', 'x-in': 'query' },
    session: { type: 'string', 'x-in': 'cookie' },
    'API-Version': { type: 'string', 'x-in': 'query' },
    api_key: { type: 'string' },
    q: { type: 'string' },
  });
  const POST_ITEMS = op('POST', '/items', {
    password: { type: 'string' },
    'X-Tenant-Id': { type: 'string', 'x-in': 'header' },
    pageToken: { type: 'string', 'x-in': 'query' },
    sig: { type: 'string', 'x-in': 'query' },
  });

  it('names every declared param the transport refuses, and where', () => {
    // Sorted by name (code point order), whatever the declaration order.
    expect(gateOwnedParamsOf(GET_ITEMS)).toEqual([
      { param: 'API-Version', location: 'binding' },
      { param: 'Authorization', location: 'header' },
      { param: 'access_token', location: 'query' },
      // Undeclared location on a GET: the query string.
      { param: 'api_key', location: 'query' },
      { param: 'session', location: 'cookie' },
    ]);
    // A POST's unlocated param is body, not query: `password` there is the target's own field.
    expect(gateOwnedParamsOf(POST_ITEMS)).toEqual([
      { param: 'X-Tenant-Id', location: 'header' },
      { param: 'sig', location: 'query' },
    ]);
  });

  it('agrees with the call: a declared param is reported exactly when invoke refuses it', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
    const transport = new HttpTransport({ baseUrl: 'https://example.test', fetchImpl });
    for (const operation of [GET_ITEMS, POST_ITEMS]) {
      const reported = new Set(gateOwnedParamsOf(operation).map((entry) => entry.param));
      const properties = (operation.params_schema as { properties: Record<string, unknown> })
        .properties;
      for (const name of Object.keys(properties)) {
        const params = { token: 't1', [name]: 'v' };
        const thrown = await transport.invoke(operation, params, {}).catch((err: unknown) => err);
        expect([name, thrown instanceof GateOwnedParamRefusedError]).toEqual([
          name,
          reported.has(name),
        ]);
      }
    }
  });

  it('is empty for another binding kind, and for a definition without properties', () => {
    expect(
      gateOwnedParamsOf({
        ...GET_ITEMS,
        binding: { kind: 'mcp', tool_name: 'items' },
      }),
    ).toEqual([]);
    expect(gateOwnedParamsOf({ ...GET_ITEMS, params_schema: {} })).toEqual([]);
    expect(gateOwnedParamsOf(null)).toEqual([]);
    expect(gateOwnedParamsOf({ binding: { kind: 'http' } })).toEqual([]);
  });
});
