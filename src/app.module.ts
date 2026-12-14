import { Module } from '@nestjs/common';
import { CanonicalModule } from './canonical/canonical.module';
import { AppConfigModule } from './config/app-config.module';
import { FlexcubeModule } from './flexcube/flexcube.module';
import { FlexcubeSyncModule } from './flexcube-sync/flexcube-sync.module';
import { HealthModule } from './health/health.module';
import { MappingModule } from './mapping/mapping.module';
import { ObdxAuthModule } from './obdx-auth/obdx-auth.module';
import { ObdxNotifyModule } from './obdx-notify/obdx-notify.module';
import { PersistenceModule } from './persistence/persistence.module';
import { ReisModule } from './reis/reis.module';
import { WebhookModule } from './webhook/webhook.module';

@Module({
  imports: [
    AppConfigModule,
    CanonicalModule,
    FlexcubeModule,
    ReisModule,
    MappingModule,
    PersistenceModule,
    WebhookModule,
    FlexcubeSyncModule,
    ObdxAuthModule,
    ObdxNotifyModule,
    HealthModule,
  ],
})
export class AppModule {}
