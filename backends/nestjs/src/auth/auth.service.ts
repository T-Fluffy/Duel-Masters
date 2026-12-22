import {
  BadRequestException,
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { pbkdf2, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { DatabaseService } from '../database/database.service';
import { LoginDto, RegisterDto } from './auth.dto';

const deriveKey = promisify(pbkdf2);
const iterations = 100_000;
const saltLength = 16;
const keyLength = 32;

interface UserRow {
  id: string;
  username: string;
  email: string;
  passwordHash: string;
}

interface UniqueViolation extends Error {
  code: string;
  constraint: string;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly database: DatabaseService,
    private readonly jwt: JwtService,
  ) {}

  async register(request: RegisterDto): Promise<{ id: string; username: string; token: string }> {
    if (!request.username.trim() || !request.password) {
      throw new BadRequestException({ error: 'Username and password are required.' });
    }

    const nickname = (request.nickname ?? '').trim();
    if (!nickname) {
      throw new BadRequestException({ error: 'Nickname is required.' });
    }
    if (nickname.length > 64) {
      throw new BadRequestException({ error: 'Nickname must be at most 64 characters.' });
    }

    const email = request.email ?? '';
    const usernameExists = await this.database.query<{ exists: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM users WHERE username = $1) AS exists',
      [request.username],
    );
    if (usernameExists[0]?.exists) {
      throw new ConflictException({ error: 'Username already taken.' });
    }
    if (email.trim()) {
      const emailExists = await this.database.query<{ exists: boolean }>(
        'SELECT EXISTS (SELECT 1 FROM users WHERE email = $1) AS exists',
        [email],
      );
      if (emailExists[0]?.exists) {
        throw new ConflictException({ error: 'That email is already registered.' });
      }
    }
    const nicknameExists = await this.database.query<{ exists: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM player_profiles WHERE nickname = $1) AS exists',
      [nickname],
    );
    if (nicknameExists[0]?.exists) {
      throw new ConflictException({ error: 'That nickname is already taken.' });
    }

    const id = randomUUID();
    const passwordHash = await AuthService.hashPassword(request.password);
    try {
      await this.database.transaction(async (client) => {
        await client.query(
          'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
          [id, request.username, email, passwordHash],
        );
        await client.query(
          'INSERT INTO player_profiles (user_id, nickname) VALUES ($1, $2)',
          [id, nickname],
        );
      });
    } catch (error) {
      if (AuthService.isUniqueViolation(error)) {
        const messages: Record<string, string> = {
          users_username_key: 'Username already taken.',
          users_email_key: 'That email is already registered.',
          player_profiles_nickname_key: 'That nickname is already taken.',
        };
        const message = messages[error.constraint];
        if (message) {
          throw new ConflictException({ error: message });
        }
      }
      throw error;
    }

    return { id, username: request.username, token: await this.createToken(id, request.username) };
  }

  async login(request: LoginDto): Promise<{ id: string; username: string; token: string }> {
    const rows = await this.database.query<UserRow>(
      `SELECT id, username, email, password_hash AS "passwordHash"
       FROM users WHERE username = $1`,
      [request.username],
    );
    const user = rows[0];
    if (!user) {
      await AuthService.hashPassword(request.password);
      throw new UnauthorizedException({ error: 'Invalid username or password.' });
    }
    if (!(await AuthService.verifyPassword(request.password, user.passwordHash))) {
      throw new UnauthorizedException({ error: 'Invalid username or password.' });
    }

    return { id: user.id, username: user.username, token: await this.createToken(user.id, user.username) };
  }

  private async createToken(id: string, username: string): Promise<string> {
    return this.jwt.signAsync(
      { unique_name: username, jti: randomUUID() },
      { subject: id },
    );
  }

  static async hashPassword(password: string): Promise<string> {
    const salt = randomBytes(saltLength);
    const key = await deriveKey(password, salt, iterations, keyLength, 'sha256');
    return `${salt.toString('base64')}.${key.toString('base64')}`;
  }

  static async verifyPassword(password: string, stored: string): Promise<boolean> {
    const parts = stored.split('.');
    if (parts.length !== 2) {
      return false;
    }

    const [saltPart, keyPart] = parts;
    const salt = Buffer.from(saltPart, 'base64');
    const expected = Buffer.from(keyPart, 'base64');
    if (
      salt.toString('base64') !== saltPart
      || expected.toString('base64') !== keyPart
      || salt.length !== saltLength
      || expected.length !== keyLength
    ) {
      return false;
    }

    const actual = await deriveKey(password, salt, iterations, keyLength, 'sha256');
    return timingSafeEqual(actual, expected);
  }

  private static isUniqueViolation(error: unknown): error is UniqueViolation {
    return error instanceof Error
      && 'code' in error
      && error.code === '23505'
      && 'constraint' in error
      && typeof error.constraint === 'string';
  }
}
