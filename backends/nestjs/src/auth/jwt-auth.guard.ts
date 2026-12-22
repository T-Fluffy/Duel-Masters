import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';

export interface AuthenticatedUser {
  id: string;
  username: string;
}

export type AuthenticatedRequest = Request & { user: AuthenticatedUser };

interface JwtPayload {
  sub?: unknown;
  unique_name?: unknown;
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly jwt: JwtService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const authorization = request.headers.authorization;
    const match = authorization?.match(/^Bearer ([^\s]+)$/i);
    if (!match) {
      throw new UnauthorizedException();
    }

    let payload: JwtPayload;
    try {
      payload = await this.jwt.verifyAsync<JwtPayload>(match[1], {
        algorithms: ['HS256'],
      });
    } catch (error) {
      if (
        error instanceof Error
        && ['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError'].includes(error.name)
      ) {
        throw new UnauthorizedException();
      }
      throw error;
    }

    if (
      typeof payload.sub !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payload.sub)
    ) {
      throw new UnauthorizedException();
    }

    request.user = {
      id: payload.sub,
      username: typeof payload.unique_name === 'string' ? payload.unique_name : '',
    };
    return true;
  }
}
