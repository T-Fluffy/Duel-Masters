import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { RankingController } from './ranking.controller';

@Module({
  imports: [AuthModule],
  controllers: [RankingController],
})
export class RankingModule {}
