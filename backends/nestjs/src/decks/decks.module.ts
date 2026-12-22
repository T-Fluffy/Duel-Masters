import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { DecksController } from './decks.controller';

@Module({
  imports: [AuthModule],
  controllers: [DecksController],
})
export class DecksModule {}
