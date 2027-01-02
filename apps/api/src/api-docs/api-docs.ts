import { STATUS_CODES } from 'node:http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, type OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { z } from 'zod';
import { AccountStatus } from '../../../../generated/prisma/client.ts';
import type { Audience } from '../access-control/route-audience.ts';
import { RouteAudienceCheck } from '../access-control/route-audience-check.ts';
import { OPENING, STATUS_CHANGE } from '../accounts/account-requests.ts';
import type { ChangedAccount } from '../accounts/account-status.service.ts';
import type { AccountView } from '../accounts/account-view.ts';
import type { AuthController } from '../auth/auth.controller.ts';
import { LOGIN, REGISTRATION } from '../auth/credentials.ts';
import type { HealthController } from '../health/health.controller.ts';
import type { Readiness } from '../health/readiness.service.ts';

interface Entry {
  summary: string;
  body?: { schema: z.ZodType; example: object };
  /** The body of each success status, and of a 503 that is not an error body. Null if it has none. */
  replies: Record<number, z.ZodType | null>;
}

/** Compiles only if the schema describes T exactly. Comparing the keys finds an extra field that is optional. */
const replyOf = <T>() =>
  <S extends z.ZodType<T>>(
    schema: S & ([T, keyof z.output<S>] extends [z.output<S>, keyof T] ? unknown : 'this schema has a field or a limit that the type does not have'),
  ) => schema;

/** The example is what the page fills in for a caller. */
const bodyOf = <S extends z.ZodType<object, object>>(schema: S, example: z.input<S>) => ({ schema, example });

// The same in both, so that the page can register and then log in.
const CREDENTIALS = { email: 'ada@example.com', password: 'replace-this-password' };

const USER = replyOf<Awaited<ReturnType<AuthController['register']>>>()(z.strictObject({ id: z.uuid(), email: z.string() }));
const TOKEN = replyOf<Awaited<ReturnType<AuthController['login' | 'refresh']>>>()(z.strictObject({ accessToken: z.string() }));
const ACCOUNT = replyOf<AccountView>()(z.strictObject({
  id: z.uuid(),
  accountNumber: z.string(),
  status: z.enum(AccountStatus),
  currency: z.string(),
  minorUnit: z.int().describe('The number of decimals.'),
  balanceMinor: z.string().describe('In the smallest unit. It can be too large for a JavaScript number.'),
}));
const CHANGED_ACCOUNT = replyOf<ChangedAccount>()(z.strictObject({
  id: z.uuid(), accountNumber: z.string(), status: z.enum(AccountStatus), changed: z.boolean(),
}));
const LIVE = replyOf<ReturnType<HealthController['live']>>()(z.strictObject({ status: z.string() }));
const READY = replyOf<Readiness>()(z.strictObject({
  status: z.enum(['ok', 'unavailable']), database: z.enum(['ok', 'unavailable']), redis: z.enum(['ok', 'degraded']),
}));
const ERROR = z.strictObject({ code: z.string(), message: z.string(), requestId: z.string() });

const ENTRIES: Record<string, Entry> = {
  'POST /auth/register': { summary: 'Create a customer', body: bodyOf(REGISTRATION, CREDENTIALS), replies: { 201: USER } },
  'POST /auth/login': {
    summary: 'Get an access token, and the refresh cookie', body: bodyOf(LOGIN, CREDENTIALS), replies: { 200: TOKEN },
  },
  'POST /auth/refresh': { summary: 'Exchange the refresh cookie for a new one and a new access token', replies: { 200: TOKEN } },
  'POST /auth/logout': { summary: 'End the login of the refresh cookie', replies: { 204: null } },
  'GET /health/live': { summary: 'Whether the process responds', replies: { 200: LIVE } },
  'GET /health/ready': { summary: 'Whether the API can serve requests: 200 if so, otherwise 503', replies: { 200: READY, 503: READY } },
  'POST /accounts': {
    summary: 'Open an account: 201 for a new one, 200 for the one already open in this currency',
    body: bodyOf(OPENING, { currency: 'NGN' }),
    replies: { 200: ACCOUNT, 201: ACCOUNT },
  },
  'GET /accounts': { summary: 'List your accounts, oldest first', replies: { 200: z.array(ACCOUNT) } },
  'GET /accounts/:id': { summary: 'Get one of your accounts', replies: { 200: ACCOUNT } },
  'POST /admin/accounts/:id/freeze': {
    summary: 'Freeze an account',
    body: bodyOf(STATUS_CHANGE, { reason: 'Unusual activity, under review' }),
    replies: { 200: CHANGED_ACCOUNT },
  },
  'POST /admin/accounts/:id/unfreeze': {
    summary: 'Unfreeze an account',
    body: bodyOf(STATUS_CHANGE, { reason: 'Review finished, nothing found' }),
    replies: { 200: CHANGED_ACCOUNT },
  },
  'POST /admin/accounts/:id/close': {
    summary: 'Close an account for good',
    body: bodyOf(STATUS_CHANGE, { reason: 'Closed at the request of the account owner' }),
    replies: { 200: CHANGED_ACCOUNT },
  },
};

const LABELS: Record<Audience, string> = { PUBLIC: 'Public', CUSTOMER: 'Customer', ADMIN: 'Admin' };

/** Adds /docs and /docs-json. Only for development: the guards do not see these routes (ADR-031). */
export function addApiDocs(app: NestExpressApplication): void {
  const config = new DocumentBuilder().setOpenAPIVersion('3.1.0').setTitle('LedgerCore').addBearerAuth();
  for (const label of Object.values(LABELS)) config.addTag(label);
  const document = SwaggerModule.createDocument(app, config.build());
  describeRoutes(document, app.get(RouteAudienceCheck, { strict: false }));
  SwaggerModule.setup('docs', app, document, { raw: ['json'] });
}

function describeRoutes(document: OpenAPIObject, marks: RouteAudienceCheck): void {
  const found = Object.entries(document.paths).flatMap(([path, operations]) =>
    Object.entries(operations as Record<string, object>).map(([verb, operation]) => ({
      route: `${verb.toUpperCase()} ${path.replaceAll(/\{(\w+)\}/g, ':$1')}`, operation,
    })));
  const names = found.map(({ route }) => route);
  const problems = [
    ...names.filter((route) => !(route in ENTRIES)).map((route) => `${route} has no entry`),
    ...Object.keys(ENTRIES).filter((route) => !names.includes(route)).map((route) => `${route} has an entry but no route`),
  ];
  if (problems.length > 0) throw new Error(`api-docs.ts must describe every route: ${problems.join('; ')}`);

  const audiences = new Map(marks.routes().map((marked) => [marked.route, marked.audiences]));
  for (const { route, operation } of found) {
    // A route without exactly one mark stops the start-up later, in RouteAudienceCheck.
    const marked = audiences.get(route) ?? [];
    const { summary, body, replies } = ENTRIES[route];
    Object.assign(operation, {
      summary,
      tags: marked.map((audience) => LABELS[audience]),
      security: marked.includes('PUBLIC') ? [] : [{ bearer: [] }],
      ...(body && { requestBody: { required: true, content: json(body.schema, body.example) } }),
      responses: {
        ...Object.fromEntries(Object.entries(replies).map(([status, schema]) =>
          [status, { description: STATUS_CODES[status], ...(schema && { content: json(schema) }) }])),
        default: { description: 'Error', content: json(ERROR) },
      },
    });
  }
}

function json(schema: z.ZodType, example?: object) {
  const described = z.toJSONSchema(schema, { io: 'input' }); // what the caller sends, before trimming and lowercasing
  delete described.$schema; // the document's own version already says it
  return { 'application/json': { schema: described, ...(example && { example }) } };
}
