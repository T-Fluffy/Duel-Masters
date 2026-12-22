import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { AuthRateLimitGuard } from './auth-rate-limit.guard';
import { JwtAuthGuard } from './jwt-auth.guard';

@Module({
  imports: [
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const secret = config.get<string>('JWT_KEY');
        if (!secret || Buffer.byteLength(secret, 'utf8') < 32) {
          throw new Error('JWT_KEY must contain at least 32 bytes.');
        }

        return {
          secret,
          signOptions: {
            algorithm: 'HS256' as const,
            issuer: config.get<string>('JWT_ISSUER', 'duel-masters'),
            audience: config.get<string>('JWT_AUDIENCE', 'duel-masters-client'),
            expiresIn: 7 * 24 * 60 * 60,
          },
          verifyOptions: {
            algorithms: ['HS256'] as const,
            issuer: config.get<string>('JWT_ISSUER', 'duel-masters'),
            audience: config.get<string>('JWT_AUDIENCE', 'duel-masters-client'),
          },
        };
      },
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, AuthRateLimitGuard, JwtAuthGuard],
  exports: [JwtAuthGuard, JwtModule],
})
export class AuthModule {}
