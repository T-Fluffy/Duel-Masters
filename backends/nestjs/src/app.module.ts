import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from './database/database.module';
import { HealthController } from './health.controller';
import { AuthModule } from './auth/auth.module';
import { CardsModule } from './cards/cards.module';
import { DecksModule } from './decks/decks.module';
import { ProfileModule } from './profile/profile.module';
import { RankingModule } from './ranking/ranking.module';
import { CardCatalogSeeder } from './catalog/card-catalog-seeder';
import { MatchesModule } from './matches/matches.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    DatabaseModule,
    AuthModule,
    CardsModule,
    DecksModule,
    ProfileModule,
    RankingModule,
    MatchesModule,
  ],
  controllers: [HealthController],
  providers: [CardCatalogSeeder],
})
export class AppModule {}
