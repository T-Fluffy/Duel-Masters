import {
  BadRequestException,
  HttpException,
  Logger,
} from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { JwtService } from '@nestjs/jwt';
import type { Server, Socket } from 'socket.io';
import {
  MatchActionInput,
  MatchInfo,
  MatchPrivateActionResult,
  MatchService,
} from './match-service';

const origins = (process.env.CORS_ORIGINS ?? '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

interface SocketIdentity {
  userId: string | null;
  username: string;
}

interface JwtPayload {
  sub?: unknown;
  unique_name?: unknown;
}

@WebSocketGateway({
  namespace: '/duel',
  cors: { origin: origins.length > 0 ? origins : false },
})
export class MatchGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(MatchGateway.name);

  @WebSocketServer()
  private server!: Server;

  constructor(
    private readonly matches: MatchService,
    private readonly jwt: JwtService,
  ) {}

  afterInit(server: Server): void {
    server.use((client, next) => {
      void this.authenticate(client).then((identity) => {
        client.data.userId = identity.userId;
        client.data.username = identity.username;
        next();
      }).catch((error: unknown) => {
        this.logger.warn(
          `Rejected Socket.IO connection ${client.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
        next(new Error('The authentication token is invalid.'));
      });
    });
  }

  handleConnection(client: Socket): void {
    this.matches.markConnected(client.id);
  }

  handleDisconnect(client: Socket): void {
    this.matches.disconnect(client.id);
  }

  @SubscribeMessage('HostMatch')
  async hostMatch(
    @ConnectedSocket() client: Socket,
    @MessageBody() input: unknown,
  ): Promise<MatchInfo | null> {
    return this.run(client, async () => {
      const payload = this.asObject(input);
      const info = await this.matches.hostMatch(
        client.id,
        this.userId(client),
        {
          yourName: payload.yourName ?? client.data.username,
          deckId: payload.deckId,
          vsAi: payload.vsAi,
        },
      );
      await client.join(this.roomName(info.matchCode));
      client.emit('MatchJoined', info);
      if (payload.vsAi === true) {
        const rejoined = await this.matches.rejoinMatch(
          client.id,
          this.userId(client),
          { matchCode: info.matchCode, yourSide: 'Player1' },
        );
        this.broadcast(rejoined.deliveries);
      }
      return info;
    });
  }

  @SubscribeMessage('JoinMatch')
  async joinMatch(
    @ConnectedSocket() client: Socket,
    @MessageBody() input: unknown,
  ): Promise<MatchInfo | null> {
    return this.run(client, async () => {
      const payload = this.asObject(input);
      const result = await this.matches.joinMatch(
        client.id,
        this.userId(client),
        {
          matchCode: payload.matchCode,
          yourName: payload.yourName ?? client.data.username,
          deckId: payload.deckId,
        },
      );
      await client.join(this.roomName(result.info.matchCode));
      client.emit('MatchJoined', result.info);
      this.broadcast(result.deliveries);
      return result.info;
    });
  }

  @SubscribeMessage('RejoinMatch')
  async rejoinMatch(
    @ConnectedSocket() client: Socket,
    @MessageBody() input: unknown,
  ): Promise<MatchInfo | null> {
    return this.run(client, async () => {
      const payload = this.asObject(input);
      const result = await this.matches.rejoinMatch(
        client.id,
        this.userId(client),
        { matchCode: payload.matchCode, yourSide: payload.yourSide },
      );
      await client.join(this.roomName(result.info.matchCode));
      client.emit('MatchJoined', result.info);
      this.broadcast(result.deliveries);
      return result.info;
    });
  }

  @SubscribeMessage('RequestRematch')
  async requestRematch(
    @ConnectedSocket() client: Socket,
  ): Promise<boolean | null> {
    return this.run(client, async () => {
      const result = await this.matches.requestRematch(client.id);
      this.broadcast(result.deliveries);
      return result.restarted;
    });
  }

  @SubscribeMessage('Action')
  async action(
    @ConnectedSocket() client: Socket,
    @MessageBody() input: unknown,
  ): Promise<
    | { ok: true; privateResult?: MatchPrivateActionResult }
    | { ok: false; error: string }
  > {
    try {
      const payload = this.asObject(input);
      const result = await this.matches.performActionWithResult(
        client.id,
        payload as MatchActionInput,
      );
      this.broadcast(result.deliveries);
      return {
        ok: true,
        ...(result.privateResult === undefined ? {} : { privateResult: result.privateResult }),
      };
    } catch (error) {
      // Socket.IO does not acknowledge a handler that returns null/undefined.
      // Return an error envelope as well as emitting the legacy error event so
      // clients finish their action request instead of retrying until timeout.
      return { ok: false, error: this.reportError(client, error) };
    }
  }

  private async authenticate(client: Socket): Promise<SocketIdentity> {
    const authToken = client.handshake.auth?.token;
    const header = client.handshake.headers.authorization;
    let token: string | undefined;
    if (authToken !== undefined && authToken !== null) {
      if (typeof authToken !== 'string' || authToken.trim() === '') {
        throw new Error('Socket authentication token must be a non-empty string.');
      }
      token = authToken;
    } else if (header !== undefined) {
      if (typeof header !== 'string' || !/^Bearer [^\s]+$/i.test(header)) {
        throw new Error('Socket authorization header is invalid.');
      }
      token = header.replace(/^Bearer /i, '');
    }
    if (token === undefined) {
      return { userId: null, username: '' };
    }
    const payload = await this.jwt.verifyAsync<JwtPayload>(token, { algorithms: ['HS256'] });
    if (
      typeof payload.sub !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payload.sub)
    ) {
      throw new Error('Socket token has an invalid subject.');
    }
    return {
      userId: payload.sub,
      username: typeof payload.unique_name === 'string' ? payload.unique_name : '',
    };
  }

  private userId(client: Socket): string | null {
    return typeof client.data.userId === 'string' ? client.data.userId : null;
  }

  private asObject(value: unknown): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new BadRequestException('Socket event payload must be an object.');
    }
    return value as Record<string, unknown>;
  }

  private broadcast(deliveries: ReadonlyArray<{ connectionId: string; state: unknown }>): void {
    for (const delivery of deliveries) {
      this.server.to(delivery.connectionId).emit('ReceiveGameState', delivery.state);
    }
  }

  private async run<T>(
    client: Socket,
    operation: () => Promise<T>,
  ): Promise<T | null> {
    try {
      return await operation();
    } catch (error) {
      this.reportError(client, error);
      return null;
    }
  }

  private reportError(client: Socket, error: unknown): string {
    const message = this.errorMessage(error);
    if (!(error instanceof HttpException)) {
      this.logger.error(
        `Socket request failed for ${client.id}.`,
        error instanceof Error ? error.stack : String(error),
      );
    }
    client.emit('ReceiveActionError', message);
    return message;
  }

  private errorMessage(error: unknown): string {
    if (error instanceof HttpException) {
      const response = error.getResponse();
      if (typeof response === 'string') {
        return response;
      }
      if (typeof response === 'object' && response !== null && 'message' in response) {
        const message = response.message;
        if (typeof message === 'string') {
          return message;
        }
        if (Array.isArray(message) && message.every((item) => typeof item === 'string')) {
          return message.join(' ');
        }
      }
      return error.message;
    }
    return 'The match request could not be completed.';
  }

  private roomName(code: string): string {
    return `duel:${code}`;
  }
}
