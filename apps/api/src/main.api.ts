import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';

import { AppModule } from './app.module.js';
import { configureHttpApp } from './app.setup.js';
import { AppConfig } from '#platform/config/app-config.js';

async function bootstrap(): Promise<void> {
  const app = configureHttpApp(
    await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true }),
  );
  await app.listen(app.get(AppConfig).port);
}

await bootstrap();
