import { Module, OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { EnvironmentService } from '../environment/environment.service';
import { PageModule } from '../../core/page/page.module';
import { McpAuthService } from './mcp-auth.service';
import { DocmostApiClient } from './docmost-api.client';
import { McpToolsService } from './mcp-tools.service';
import { McpController } from './mcp.controller';
import { McpOAuthController } from './oauth/mcp-oauth.controller';
import { McpOAuthStore } from './oauth/mcp-oauth.store';

/**
 * Self-built MCP server for this fork (not Docmost's enterprise MCP).
 * Auth: OAuth (oauth/) for Claude apps, MCP_TOKENS for Claude Code.
 */
@Module({
  imports: [
    PageModule,
    JwtModule.registerAsync({
      useFactory: (environmentService: EnvironmentService) => ({
        secret: environmentService.getAppSecret(),
        signOptions: { issuer: 'Docmost' },
      }),
      inject: [EnvironmentService],
    }),
  ],
  controllers: [McpController, McpOAuthController],
  providers: [McpAuthService, DocmostApiClient, McpToolsService, McpOAuthStore],
})
export class ClaudeMcpModule implements OnModuleInit {
  constructor(private readonly adapterHost: HttpAdapterHost) {}

  /** OAuth token and consent requests are form-encoded; Fastify has no parser for that by default. */
  onModuleInit() {
    const fastify = this.adapterHost.httpAdapter.getInstance();
    const type = 'application/x-www-form-urlencoded';
    if (fastify.hasContentTypeParser(type)) return;
    fastify.addContentTypeParser(type, { parseAs: 'string', bodyLimit: 65536 }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body as string)));
    });
  }
}
