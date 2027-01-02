// Reads the OpenAPI document that the API publishes. It knows only what our document uses, and throws on anything
// else, so nothing in the document is left unchecked.

export interface Schema {
  type: string;
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: Schema;
  enum?: string[];
  pattern?: string;
  format?: string;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
}

interface Content {
  content?: { 'application/json': { schema: Schema; example?: object } };
}

export interface Operation {
  operationId: string;
  summary: string;
  tags: string[];
  security: Record<string, string[]>[];
  parameters: { name: string; in: string; required: boolean; schema: Schema }[];
  requestBody?: Content & { required: boolean };
  responses: Record<string, Content & { description: string }>;
}

export interface OpenApi {
  openapi: string;
  info: { title: string; version: string; description?: string; contact?: object };
  tags: { name: string; description?: string }[];
  servers: object[];
  components: { securitySchemes: Record<string, object>; schemas?: object };
  paths: Record<string, Record<string, Operation>>;
}

export const schemaOf = (part: Content | undefined): Schema | undefined => part?.content?.['application/json'].schema;
export const exampleOf = (part: Content | undefined): object | undefined => part?.content?.['application/json'].example;

/** Each operation under its route as NestJS writes it, such as `GET /accounts/:id`. */
export const operationsOf = ({ paths }: OpenApi): Map<string, Operation> =>
  new Map(Object.entries(paths).flatMap(([path, operations]) => Object.entries(operations).map(([verb, operation]) =>
    [`${verb.toUpperCase()} ${path.replaceAll('{', ':').replaceAll('}', '')}`, operation] as const)));

const typeOf = (value: unknown) => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);

/** Why this JSON value does not match the schema. Empty if it does. */
export function mismatches(schema: Schema, value: unknown, at = 'body'): string[] {
  const type = Number.isInteger(value) && schema.type === 'integer' ? 'integer' : typeOf(value);
  if (type !== schema.type) return [`${at} is ${type}, not ${schema.type}`];
  if (type === 'array') return (value as unknown[]).flatMap((item, i) => mismatches(schema.items!, item, `${at}[${i}]`));
  if (type === 'object') {
    const fields = value as Record<string, unknown>;
    return [
      ...schema.required!.filter((name) => !(name in fields)).map((name) => `${at}.${name} is missing`),
      ...Object.entries(fields).flatMap(([name, field]) => {
        const property = schema.properties![name];
        return property ? mismatches(property, field, `${at}.${name}`) : [`${at}.${name} is not described`];
      }),
    ];
  }
  const { enum: allowed, pattern, maxLength = Infinity, minimum = -Infinity, maximum = Infinity } = schema;
  const fits = typeof value === 'string'
    ? (!allowed || allowed.includes(value)) && (!pattern || new RegExp(pattern, 'u').test(value)) && [...value].length <= maxLength
    : typeof value !== 'number' || (value >= minimum && value <= maximum);
  return fits ? [] : [`${at} does not fit ${JSON.stringify(schema)}`];
}

/** What breaks the rules of OpenAPI 3.1 in the document. */
export function invalidParts(document: OpenApi): string[] {
  const problems: string[] = [];
  const check = (at: string, valid: boolean) => void (valid || problems.push(at));
  const keys = (at: string, object: object, required: string[], optional: string[] = []) => {
    for (const name of required) check(`${at} has no ${name}`, name in object);
    for (const name of Object.keys(object)) check(`${at} has an unknown ${name}`, [...required, ...optional].includes(name));
  };

  const checkSchema = (at: string, schema: Schema): void => {
    const shared = ['description'];
    if (schema.type === 'object') {
      keys(at, schema, ['type', 'properties', 'required', 'additionalProperties'], shared);
      check(`${at} allows other properties`, schema.additionalProperties === false);
      check(`${at} requires an unknown property`, schema.required!.every((name) => name in schema.properties!));
      for (const [name, property] of Object.entries(schema.properties!)) checkSchema(`${at}.${name}`, property);
    } else if (schema.type === 'array') {
      keys(at, schema, ['type', 'items'], shared);
      checkSchema(`${at}[]`, schema.items!);
    } else if (schema.type === 'string') {
      keys(at, schema, ['type'], [...shared, 'enum', 'pattern', 'format', 'maxLength']);
      if (schema.pattern !== undefined) new RegExp(schema.pattern, 'u'); // throws if it is not valid
    } else {
      keys(at, schema, ['type'], [...shared, 'minimum', 'maximum']);
      check(`${at} has the unknown type ${schema.type}`, ['integer', 'boolean'].includes(schema.type));
    }
  };
  const checkContent = (at: string, part: Content, optional: string[] = []): void => {
    if (!part.content) return;
    keys(at, part.content, ['application/json']);
    keys(at, part.content['application/json'], ['schema'], optional);
    checkSchema(at, part.content['application/json'].schema);
  };

  keys('the document', document, ['openapi', 'info', 'paths', 'components'], ['tags', 'servers']);
  check('the version is not 3.1', /^3\.1\.\d+$/.test(document.openapi));
  keys('info', document.info, ['title', 'version'], ['description', 'contact']);
  check('two tags have one name', new Set(document.tags.map(({ name }) => name)).size === document.tags.length);
  const operations = [...operationsOf(document)];
  check('two operations have one id', new Set(operations.map(([, { operationId }]) => operationId)).size === operations.length);
  for (const [route, operation] of operations) {
    check(`${route} is not a path`, /^(GET|POST|PUT|PATCH|DELETE) \//.test(route));
    keys(route, operation, ['operationId', 'responses'], ['summary', 'tags', 'security', 'parameters', 'requestBody']);
    for (const parameter of operation.parameters) {
      keys(`${route} parameter`, parameter, ['name', 'in', 'required', 'schema']);
      check(`${route} has a parameter that is not a required path parameter`, parameter.in === 'path' && parameter.required);
      checkSchema(`${route} ${parameter.name}`, parameter.schema);
    }
    const inPath = [...route.matchAll(/:(\w+)/g)].map(([, name]) => name);
    check(`${route} does not describe its parameters`, String(operation.parameters.map(({ name }) => name)) === String(inPath));
    for (const scheme of operation.security.flatMap((requirement) => Object.keys(requirement))) {
      check(`${route} uses the unknown security scheme ${scheme}`, scheme in document.components.securitySchemes);
    }
    if (operation.requestBody) {
      keys(`${route} body`, operation.requestBody, ['content'], ['required']);
      checkContent(`${route} body`, operation.requestBody, ['example']);
    }
    check(`${route} has no reply`, Object.keys(operation.responses).length > 0);
    for (const [status, response] of Object.entries(operation.responses)) {
      check(`${route} has the invalid status ${status}`, /^([1-5]\d\d|default)$/.test(status));
      keys(`${route} ${status}`, response, ['description'], ['content']);
      checkContent(`${route} ${status}`, response);
    }
  }
  return problems;
}
