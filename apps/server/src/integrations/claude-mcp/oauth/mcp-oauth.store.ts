import { Injectable } from '@nestjs/common';
import { RedisService } from '@nestjs-labs/nestjs-ioredis';
import { createHash, randomBytes } from 'crypto';
import type Redis from 'ioredis';

/**
 * Redis-backed storage for the MCP OAuth server. Only hashes of codes and
 * tokens are stored. No database migrations: easy to merge with upstream.
 */
const P = 'mcpoauth:';
export const TTL = {
  client: 60 * 60 * 24 * 90, // unused registrations expire after 90 days
  request: 60 * 15,
  code: 60 * 5,
  access: 60 * 60,
  refresh: 60 * 60 * 24 * 60,
};

export type OAuthClient = {
  clientId: string;
  clientName?: string;
  redirectUris: string[];
  createdAt: number;
};

export type AuthRequest = {
  clientId: string;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  scope: string;
  resource?: string;
};

export type Grant = {
  grantId: string;
  userId: string;
  workspaceId: string;
  clientId: string;
  clientLabel: string;
  scope: string;
  resource?: string;
  createdAt: number;
};

export type CodeRecord = Grant & { redirectUri: string; codeChallenge: string };

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

@Injectable()
export class McpOAuthStore {
  private readonly redis: Redis;

  constructor(redisService: RedisService) {
    this.redis = redisService.getOrThrow();
  }

  private async getJson<T>(key: string): Promise<T | null> {
    const raw = await this.redis.get(P + key);
    return raw ? (JSON.parse(raw) as T) : null;
  }

  private async takeJson<T>(key: string): Promise<T | null> {
    const raw = await this.redis.getdel(P + key);
    return raw ? (JSON.parse(raw) as T) : null;
  }

  private setJson(key: string, value: unknown, ttl: number) {
    return this.redis.set(P + key, JSON.stringify(value), 'EX', ttl);
  }

  // clients (dynamic client registration)
  async saveClient(client: OAuthClient) {
    await this.setJson(`client:${client.clientId}`, client, TTL.client);
  }
  async getClient(clientId: string) {
    const client = await this.getJson<OAuthClient>(`client:${clientId}`);
    if (client) await this.redis.expire(P + `client:${clientId}`, TTL.client);
    return client;
  }

  // pending authorization requests (between /authorize and consent)
  async saveRequest(req: AuthRequest): Promise<string> {
    const id = randomToken(18);
    await this.setJson(`req:${id}`, req, TTL.request);
    return id;
  }
  getRequest(id: string) {
    return this.getJson<AuthRequest>(`req:${id}`);
  }
  async deleteRequest(id: string) {
    await this.redis.del(P + `req:${id}`);
  }

  // authorization codes (one-time)
  async saveCode(record: CodeRecord): Promise<string> {
    const code = randomToken();
    await this.setJson(`code:${sha256(code)}`, record, TTL.code);
    return code;
  }
  takeCode(code: string) {
    return this.takeJson<CodeRecord>(`code:${sha256(code)}`);
  }

  // grants: one per approved connection, so they can be revoked
  async saveGrant(grant: Grant) {
    await this.setJson(`grant:${grant.grantId}`, grant, TTL.refresh);
    await this.redis.sadd(P + `user-grants:${grant.userId}`, grant.grantId);
  }
  getGrant(grantId: string) {
    return this.getJson<Grant>(`grant:${grantId}`);
  }
  async touchGrant(grantId: string) {
    await this.redis.expire(P + `grant:${grantId}`, TTL.refresh);
  }
  async listGrants(userId: string): Promise<Grant[]> {
    const ids = await this.redis.smembers(P + `user-grants:${userId}`);
    const grants = await Promise.all(ids.map((id) => this.getGrant(id)));
    const live = grants.filter(Boolean) as Grant[];
    const dead = ids.filter((id) => !live.some((g) => g.grantId === id));
    if (dead.length) await this.redis.srem(P + `user-grants:${userId}`, ...dead);
    return live;
  }
  async revokeGrant(userId: string, grantId: string) {
    await this.redis.del(P + `grant:${grantId}`);
    await this.redis.srem(P + `user-grants:${userId}`, grantId);
  }

  // tokens (access tokens and rotating refresh tokens, bound to a grant)
  async issueTokens(grantId: string) {
    const accessToken = `dma_${randomToken()}`;
    const refreshToken = `dmr_${randomToken()}`;
    await this.setJson(`at:${sha256(accessToken)}`, { grantId }, TTL.access);
    await this.setJson(`rt:${sha256(refreshToken)}`, { grantId }, TTL.refresh);
    await this.touchGrant(grantId);
    return { accessToken, refreshToken, expiresIn: TTL.access };
  }
  async grantForAccessToken(token: string): Promise<Grant | null> {
    const at = await this.getJson<{ grantId: string }>(`at:${sha256(token)}`);
    return at ? this.getGrant(at.grantId) : null;
  }
  async takeRefreshToken(token: string): Promise<Grant | null> {
    const rt = await this.takeJson<{ grantId: string }>(`rt:${sha256(token)}`);
    return rt ? this.getGrant(rt.grantId) : null;
  }
}
