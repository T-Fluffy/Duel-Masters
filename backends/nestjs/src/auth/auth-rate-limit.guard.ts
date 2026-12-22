import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { Request } from 'express';

interface RateLimitWindow {
  count: number;
  resetsAt: number;
}

@Injectable()
export class AuthRateLimitGuard implements CanActivate {
  private readonly windows = new Map<string, RateLimitWindow>();
  private readonly limit = 10;
  private readonly windowMs = 60_000;
  private readonly maxTrackedIps = 10_000;

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const ip = request.ip || request.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const current = this.windows.get(ip);

    if (current && current.resetsAt > now) {
      if (current.count >= this.limit) {
        throw new HttpException('Too many requests.', HttpStatus.TOO_MANY_REQUESTS);
      }
      current.count += 1;
      return true;
    }

    if (this.windows.size >= this.maxTrackedIps) {
      for (const [trackedIp, window] of this.windows) {
        if (window.resetsAt <= now) {
          this.windows.delete(trackedIp);
        }
      }
      if (this.windows.size >= this.maxTrackedIps) {
        throw new HttpException('Too many requests.', HttpStatus.TOO_MANY_REQUESTS);
      }
    }

    this.windows.set(ip, { count: 1, resetsAt: now + this.windowMs });
    return true;
  }
}
