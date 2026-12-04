import { Module } from '@nestjs/common';
import { SyncModule } from '../sync/sync.module';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';

@Module({ imports: [SyncModule], providers: [WebhooksService], controllers: [WebhooksController] })
export class WebhooksModule {}
