import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CardsController } from './cards.controller';

@Module({
  imports: [AuthModule],
  controllers: [CardsController],
})
export class CardsModule {}
