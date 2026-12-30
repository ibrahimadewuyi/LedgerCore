import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { type Logger, NestLogger } from './logging/logger.ts';
import { requestContext } from './request-context.ts';

/** Shared by main.ts and the tests, which add their own controllers to the root module. */
export async function createApp(rootModule: Parameters<typeof NestFactory.create>[0], logger: Logger): Promise<INestApplication> {
  // Without abortOnError: false, NestJS would end the process itself, before the reason is logged.
  const app = await NestFactory.create(rootModule, { logger: new NestLogger(logger), abortOnError: false });
  app.use(requestContext);
  return app;
}
