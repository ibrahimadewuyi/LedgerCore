import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Config } from './config.ts';
import { type Logger, NestLogger } from './logging/logger.ts';
import { requestContext } from './request-context.ts';

/** Shared by main.ts and the tests, which add their own controllers to the root module. */
export async function createApp(
  rootModule: Parameters<typeof NestFactory.create>[0], config: Pick<Config, 'environment' | 'trustedProxies'>, logger: Logger,
): Promise<NestExpressApplication> {
  // Without abortOnError: false, NestJS would end the process itself, before the reason is logged.
  const app = await NestFactory.create<NestExpressApplication>(rootModule, { logger: new NestLogger(logger), abortOnError: false });
  app.set('trust proxy', config.trustedProxies); // an empty list trusts nobody
  app.use(requestContext(logger));
  if (config.environment === 'development') {
    // Not a static import: production does not install Swagger.
    const { addApiDocs } = await import('./api-docs/api-docs.ts');
    addApiDocs(app);
  }
  return app;
}
