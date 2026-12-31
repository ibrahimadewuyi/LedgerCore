import 'reflect-metadata';
import { AppModule } from './app.module.ts';
import { loadConfig } from './config.ts';
import { createApp } from './create-app.ts';
import { describeError } from './logging/describe-error.ts';
import { createLogger } from './logging/logger.ts';

const logger = createLogger();

function stop(error: unknown): never {
  logger.fatal({ error: describeError(error) }, 'the API stopped');
  process.exit(1);
}
// Also receives unhandled rejections. Node would print the whole error, with any row values in it.
process.on('uncaughtException', stop);

try {
  const config = loadConfig(process.env);
  const app = await createApp(AppModule.register(config, logger), config, logger);
  app.enableShutdownHooks(['SIGTERM', 'SIGINT'], { useProcessExit: true });
  await app.listen(config.port, config.host);
  logger.info({ environment: config.environment, host: config.host, port: config.port }, 'the API is listening');
} catch (error) {
  stop(error);
}
