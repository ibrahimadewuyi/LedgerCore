import type { ServerResponse } from 'node:http';
import { Controller, Get, Res } from '@nestjs/common';
import { type Readiness, ReadinessService } from './readiness.service.ts';

@Controller('health')
export class HealthController {
  constructor(private readonly readiness: ReadinessService) {}

  /** No dependencies: restarting the process would not repair any of them. */
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  /** Public, so the reason for a failure goes only to the log. */
  @Get('ready')
  async ready(@Res({ passthrough: true }) response: ServerResponse): Promise<Readiness> {
    const readiness = await this.readiness.check();
    response.statusCode = readiness.status === 'ok' ? 200 : 503;
    return readiness;
  }
}
