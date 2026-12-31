// Stands between the API and Redis, so that a test decides which answers are late. The commands always arrive.
import { connect, createServer, type Server, type Socket } from 'node:net';

/** The answer to one count: an array of two integers. */
const COUNT_ANSWER = /\*2\r\n:-?\d+\r\n:-?\d+\r\n/g;

export class RedisProxy {
  /** How many more counts are answered before everything is held back, or undefined to hold back nothing. */
  private allowed: number | undefined;
  private waiting: { client: Socket; data: Buffer }[] = [];
  private refusing = false;
  private readonly sockets = new Set<Socket>();

  private constructor(private readonly server: Server, private readonly redisPort: number) {}

  static async start(redisPort: number): Promise<RedisProxy> {
    const server = createServer().listen(0, '127.0.0.1');
    await new Promise((resolve) => server.on('listening', resolve));
    const proxy = new RedisProxy(server, redisPort);
    server.on('connection', (client) => proxy.accept(client));
    return proxy;
  }

  get port(): number {
    return (this.server.address() as { port: number }).port;
  }

  /** Whether an answer is being held back. */
  get held(): boolean {
    return this.waiting.length > 0;
  }

  holdAfter(counts: number): void {
    this.allowed = counts;
  }

  /** Delivers what was held back, and later answers at once. */
  release(): void {
    this.allowed = undefined;
    for (const { client, data } of this.waiting.splice(0)) client.write(data);
  }

  /** Redis is down for the API, but keeps its counters. */
  disconnect(): void {
    this.refusing = true;
    this.sockets.forEach((socket) => socket.destroy());
  }

  reconnect(): void {
    this.refusing = false;
  }

  close(): void {
    this.disconnect();
    this.server.close();
  }

  private accept(client: Socket): void {
    if (this.refusing) return void client.destroy();
    const redis = connect(this.redisPort, '127.0.0.1');
    for (const [socket, other] of [[client, redis], [redis, client]]) {
      this.sockets.add(socket);
      socket.on('error', () => undefined).on('close', () => {
        this.sockets.delete(socket);
        other.destroy();
      });
    }
    client.on('data', (data) => redis.write(data));
    redis.on('data', (data) => this.answer(client, data));
  }

  private answer(client: Socket, data: Buffer): void {
    let end = data.length;
    if (this.allowed !== undefined) {
      const ends = [...data.toString('latin1').matchAll(COUNT_ANSWER)].map((match) => match.index + match[0].length);
      if (ends.length > this.allowed || this.allowed === 0) end = this.allowed === 0 ? 0 : ends[this.allowed - 1];
      this.allowed = Math.max(0, this.allowed - ends.length);
    }
    if (end > 0) client.write(data.subarray(0, end));
    if (end < data.length) this.waiting.push({ client, data: data.subarray(end) });
  }
}
