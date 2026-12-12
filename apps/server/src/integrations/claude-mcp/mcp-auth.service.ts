import { Injectable, Logger } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'crypto';
import { UserRepo } from '@docmost/db/repos/user/user.repo';
import { WorkspaceRepo } from '@docmost/db/repos/workspace/workspace.repo';
import { User } from '@docmost/db/types/entity.types';
import { isUserDisabled } from '../../common/helpers';

/**
 * Personal MCP tokens, configured with the MCP_TOKENS environment variable:
 *
 *   MCP_TOKENS=alice@example.com:<token>,bob@example.com:<token>
 *
 * Each token acts as that Docmost user, with exactly that user's permissions.
 * Generate tokens with `openssl rand -hex 32`. Tokens must be 32+ characters.
 */
@Injectable()
export class McpAuthService {
  private readonly logger = new Logger(McpAuthService.name);
  private readonly tokens: { email: string; digest: Buffer }[];

  constructor(
    private readonly userRepo: UserRepo,
    private readonly workspaceRepo: WorkspaceRepo,
  ) {
    this.tokens = (process.env.MCP_TOKENS ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .flatMap((entry) => {
        const sep = entry.lastIndexOf(':');
        const email = entry.slice(0, sep).trim().toLowerCase();
        const token = entry.slice(sep + 1).trim();
        if (sep < 1 || token.length < 32) {
          this.logger.warn('Ignoring a malformed MCP_TOKENS entry');
          return [];
        }
        return [{ email, digest: digest(token) }];
      });
    this.logger.log(`MCP enabled for ${this.tokens.length} token(s)`);
  }

  get enabled(): boolean {
    return this.tokens.length > 0;
  }

  /** Resolve the user for an `Authorization: Bearer <token>` header, or null. */
  async authenticate(header: string | undefined): Promise<User | null> {
    const match = /^Bearer\s+(.+)$/i.exec(header ?? '');
    if (!match) return null;
    const presented = digest(match[1].trim());
    const entry = this.tokens.find((t) => timingSafeEqual(t.digest, presented));
    if (!entry) return null;

    // Self-hosted Docmost has a single workspace.
    const workspace = await this.workspaceRepo.findFirst();
    if (!workspace) return null;
    const user = await this.userRepo.findByEmail(entry.email, workspace.id);
    if (!user || isUserDisabled(user)) return null;
    return user;
  }
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}
