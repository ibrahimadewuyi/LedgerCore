import type { ServerResponse } from 'node:http';
import { Controller, Get, Res } from '@nestjs/common';
import { Public } from '../access-control/route-audience.ts';
import { type Readiness, ReadinessService } from './readiness.service.ts';

@Controller('health')
export class HealthController {
  constructor(private readonly readiness: ReadinessService) {}

  /** No dependencies: restarting the process would not repair any of them. */
  @Public()
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  /** Public, so the reason for a failure goes only to the log. */
  @Public()
  @Get('ready')
  async ready(@Res({ passthrough: true }) response: ServerResponse): Promise<Readiness> {
    const readiness = await this.readiness.check();
    response.statusCode = readiness.status === 'ok' ? 200 : 503;
    return readiness;
  }
}
