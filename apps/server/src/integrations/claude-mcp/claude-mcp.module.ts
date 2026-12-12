import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { EnvironmentService } from '../environment/environment.service';
import { PageModule } from '../../core/page/page.module';
import { McpAuthService } from './mcp-auth.service';
import { DocmostApiClient } from './docmost-api.client';
import { McpToolsService } from './mcp-tools.service';
import { McpController } from './mcp.controller';

/**
 * Self-built MCP server for this fork (not Docmost's enterprise MCP).
 * Enable by setting MCP_TOKENS; see mcp-auth.service.ts.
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
  controllers: [McpController],
  providers: [McpAuthService, DocmostApiClient, McpToolsService],
})
export class ClaudeMcpModule {}
