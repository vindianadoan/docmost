import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { User } from '@docmost/db/types/entity.types';
import { JwtPayload, JwtType } from '../../core/auth/dto/jwt-payload';

/**
 * Calls Docmost's own HTTP API as a given user.
 *
 * Going through the real controllers means every MCP action gets exactly the
 * same validation and permission checks as the web app, and keeps this module
 * loosely coupled to Docmost internals (easier upstream merges).
 */
@Injectable()
export class DocmostApiClient {
  private readonly baseUrl = `http://127.0.0.1:${process.env.PORT || 3000}/api`;

  constructor(private readonly jwtService: JwtService) {}

  async post<T = any>(user: User, path: string, body: object = {}): Promise<T> {
    // Short-lived access token, never leaves this process.
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      workspaceId: user.workspaceId,
      type: JwtType.ACCESS,
    } as JwtPayload;
    const token = this.jwtService.sign(payload, { expiresIn: '2m' });
    return this.postWithToken(token, path, body);
  }

  /** Call the API with an existing Docmost access token (e.g. a session cookie). */
  async postWithToken<T = any>(token: string, path: string, body: object = {}): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'user-agent': 'docmost-mcp',
      },
      body: JSON.stringify(body),
    });
    const json: any = await res.json().catch(() => null);
    if (!res.ok) {
      const message = Array.isArray(json?.message)
        ? json.message.join('; ')
        : json?.message || res.statusText;
      throw new ApiError(res.status, message);
    }
    return (json && 'data' in json ? json.data : json) as T;
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(`${message} (HTTP ${status})`);
  }
}
