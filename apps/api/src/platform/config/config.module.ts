import { Global, Module } from '@nestjs/common';

import { AppConfig } from '#platform/config/app-config.js';

@Global()
@Module({
  providers: [{ provide: AppConfig, useFactory: (): AppConfig => AppConfig.fromEnvironment() }],
  exports: [AppConfig],
})
export class ConfigModule {}
