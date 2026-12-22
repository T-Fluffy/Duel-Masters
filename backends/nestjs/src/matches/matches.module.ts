import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { DatabaseModule } from '../database/database.module';
import { MatchGateway } from './match.gateway';
import { MatchService } from './match-service';

@Module({
  imports: [AuthModule, DatabaseModule],
  providers: [MatchGateway, MatchService],
  exports: [MatchService],
})
export class MatchesModule {}
