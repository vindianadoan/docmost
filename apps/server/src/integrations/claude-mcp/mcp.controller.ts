import { All, Controller, Logger, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createMcpHandler, McpHttpHandler } from '@modelcontextprotocol/server';
import { User } from '@docmost/db/types/entity.types';
import { McpAuthService } from './mcp-auth.service';
import { McpToolsService } from './mcp-tools.service';

/**
 * Streamable HTTP MCP endpoint at /mcp (excluded from the /api prefix).
 * Auth: `Authorization: Bearer <personal token>` (see McpAuthService).
 */
@Controller('mcp')
export class McpController {
  private readonly logger = new Logger(McpController.name);
  private readonly handler: McpHttpHandler;

  constructor(
    private readonly auth: McpAuthService,
    private readonly tools: McpToolsService,
  ) {
    this.handler = createMcpHandler(
      (ctx) => this.tools.buildServer(ctx.authInfo?.extra?.user as User),
      {
        legacy: 'stateless',
        responseMode: 'json',
        onerror: (err) => this.logger.warn(`MCP: ${err.message}`),
      },
    );
  }

  @All()
  async handle(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    if (!this.auth.enabled) {
      return reply.status(404).send({ message: 'MCP is not enabled' });
    }
    const user = await this.auth.authenticate(req.headers.authorization);
    if (!user) {
      return reply
        .status(401)
        .header('WWW-Authenticate', 'Bearer')
        .send({ message: 'Invalid or missing MCP token' });
    }

    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      headers.set(key, Array.isArray(value) ? value.join(', ') : String(value));
    }
    const request = new Request(`http://localhost${req.url}`, {
      method: req.method,
      headers,
    });

    const response = await this.handler.fetch(request, {
      parsedBody: req.body,
      authInfo: {
        token: 'redacted',
        clientId: user.id,
        scopes: ['read', 'write'],
        extra: { user },
      },
    });

    reply.status(response.status);
    response.headers.forEach((value, key) => reply.header(key, value));
    return reply.send(await response.text());
  }
}
