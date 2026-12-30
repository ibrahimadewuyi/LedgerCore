// S9, and the errors that never reach the database.
import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { requestIdFrom } from '../src/request-context.ts';
import { type RunningApi, startApi } from './support/api.ts';
import { PROBE } from './support/probe.ts';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

describe('request ids and HTTP errors', () => {
  let api: RunningApi;
  // Port 1: these requests need no database, and an unreachable one does not stop the API.
  beforeAll(async () => {
    api = await startApi('postgresql://ledgercore_api:unused@127.0.0.1:1/ledgercore', PROBE);
  });
  afterAll(() => api.close());

  test.each([
    ['a valid id', 'Order-1_a.b', true],
    ['64 characters', 'a'.repeat(64), true],
    ['65 characters', 'a'.repeat(65), false],
    ['a space', 'a b', false],
    ['an empty id', '', false],
  ])('S9: %s', async (_, sent, kept) => {
    const { requestId } = await api.request('/health/live', { requestId: sent });
    if (kept) expect(requestId).toBe(sent);
    else expect(requestId).toMatch(UUID);
  });

  test('S9: a missing id is created, and differs for each request', async () => {
    const [first, second] = [await api.request('/health/live'), await api.request('/health/live')];
    expect(first.requestId).toMatch(UUID);
    expect(second.requestId).toMatch(UUID);
    expect(second.requestId).not.toBe(first.requestId);
  });

  test.each(['abc\n', 'abc\r\nSet-Cookie: x=1', '\nabc'])('S9: the line break in %j is not kept', (value) => {
    expect(requestIdFrom(value)).toMatch(UUID);
  });

  test('S9: two ids in one request are not kept', async () => {
    const socket = connect(Number(new URL(api.url).port), '127.0.0.1');
    let answer = '';
    socket.on('data', (chunk) => (answer += String(chunk)));
    socket.end('GET /health/live HTTP/1.1\r\nHost: x\r\nConnection: close\r\nX-Request-Id: one\r\nX-Request-Id: two\r\n\r\n');
    await new Promise((resolve) => socket.on('close', resolve));
    expect(/^x-request-id: (.*)$/im.exec(answer)?.[1].trim()).toMatch(UUID);
  });

  test.each([
    ['an unknown route', '/nothing-here?secret=1', undefined, 404, 'NOT_FOUND'],
    ['a malformed body', '/probe/transfers', '{"secret":', 400, 'BAD_REQUEST'],
    ['a body that is too large', '/probe/transfers', JSON.stringify({ secret: 'x'.repeat(200_000) }), 413, 'PAYLOAD_TOO_LARGE'],
  ])('%s keeps its status and repeats nothing the caller sent', async (_, path, raw, status, code) => {
    const requestId = randomUUID();
    const reply = await api.request(path, { raw, requestId });
    expect(reply.status).toBe(status);
    expect(reply.body).toEqual({ code, message: expect.any(String) as unknown, requestId });
    expect(reply.text).not.toContain('secret');
  });

  test('an unreachable database gives 503', async () => {
    expect(await api.request('/probe/read')).toMatchObject({ status: 503, body: { code: 'SERVICE_UNAVAILABLE' } });
  });
});
