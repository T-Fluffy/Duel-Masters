import 'reflect-metadata';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { CardCatalogSeeder } from './catalog/card-catalog-seeder';
import { DatabaseService } from './database/database.service';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  try {
    const origins = (process.env.CORS_ORIGINS ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean);

    app.enableCors({ origin: origins.length > 0 ? origins : false });
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
    await app.get(DatabaseService).acquireMatchInstanceLease();
    await app.get(CardCatalogSeeder).seed();
    await app.listen(Number(process.env.PORT ?? 3000), '0.0.0.0');
  } catch (error) {
    await app.close();
    throw error;
  }
}

void bootstrap().catch((error: unknown) => {
  const logger = new Logger('Bootstrap');
  logger.error('NestJS backend failed to start.', error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
