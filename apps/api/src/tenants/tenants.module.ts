import { Module } from '@nestjs/common';
import { IntegrationsModule } from '../integrations/integrations.module';
import { MappingController } from '../mapping/mapping.controller';
import { SyncModule } from '../sync/sync.module';
import { UsersController } from '../users/users.controller';
import { TenantsController } from './tenants.controller';

@Module({ imports: [IntegrationsModule, SyncModule], controllers: [TenantsController, MappingController, UsersController] })
export class TenantsModule {}
