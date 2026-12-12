import { Body, Controller, Get, Logger, Post, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { EnvironmentService } from '../../environment/environment.service';
import { DocmostApiClient } from '../docmost-api.client';
import { McpOAuthStore, randomToken } from './mcp-oauth.store';
import { consentPage, errorPage, loginPage } from './mcp-oauth.pages';

const SCOPE = 'docmost';

/** OAuth 2.1 authorization server for this fork's MCP endpoint (public clients + PKCE). */
@Controller()
export class McpOAuthController {
  private readonly logger = new Logger(McpOAuthController.name);

  constructor(
    private readonly store: McpOAuthStore,
    private readonly api: DocmostApiClient,
    private readonly environmentService: EnvironmentService,
  ) {}

  private get issuer(): string {
    return this.environmentService.getAppUrl().replace(/\/+$/, '');
  }

  /** The MCP resource URL, canonical form (RFC 8707). */
  get resource(): string {
    return canonicalUrl(`${this.issuer}/mcp`);
  }

  // ---------- discovery ----------

  @Get('.well-known/oauth-protected-resource')
  protectedResource(@Res() reply: FastifyReply) {
    return this.json(reply, 200, this.resourceMetadata());
  }

  @Get('.well-known/oauth-protected-resource/mcp')
  protectedResourceMcp(@Res() reply: FastifyReply) {
    return this.json(reply, 200, this.resourceMetadata());
  }

  @Get('.well-known/oauth-authorization-server')
  authorizationServer(@Res() reply: FastifyReply) {
    const base = `${this.issuer}/api/mcp-oauth`;
    return this.json(reply, 200, {
      issuer: this.issuer,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [SCOPE],
      authorization_response_iss_parameter_supported: true,
    });
  }

  private resourceMetadata() {
    return {
      resource: this.resource,
      authorization_servers: [this.issuer],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ['header'],
      resource_name: 'Docmost',
    };
  }

  // ---------- dynamic client registration (RFC 7591) ----------

  @Post('mcp-oauth/register')
  async register(@Body() body: any, @Res() reply: FastifyReply) {
    const redirectUris = body?.redirect_uris;
    if (
      !Array.isArray(redirectUris) ||
      redirectUris.length < 1 ||
      redirectUris.length > 10 ||
      !redirectUris.every(isAllowedRedirectUri)
    ) {
      return this.json(reply, 400, {
        error: 'invalid_redirect_uri',
        error_description: 'redirect_uris must be https URLs or http loopback URLs.',
      });
    }
    const authMethod = body?.token_endpoint_auth_method ?? 'none';
    if (authMethod !== 'none') {
      return this.json(reply, 400, {
        error: 'invalid_client_metadata',
        error_description: 'Only public clients (token_endpoint_auth_method "none") are supported.',
      });
    }
    const clientName =
      typeof body?.client_name === 'string' ? body.client_name.slice(0, 100) : undefined;
    const clientId = `mcp_${randomToken(16)}`;
    const createdAt = Math.floor(Date.now() / 1000);
    await this.store.saveClient({ clientId, clientName, redirectUris, createdAt });
    this.logger.log(`Registered MCP OAuth client ${clientId} (${clientName ?? 'unnamed'})`);
    return this.json(reply, 201, {
      client_id: clientId,
      client_id_issued_at: createdAt,
      client_name: clientName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  }

  // ---------- authorization endpoint ----------

  @Get('mcp-oauth/authorize')
  async authorize(@Query() q: Record<string, string>, @Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const client = q.client_id ? await this.store.getClient(q.client_id) : null;
    if (!client) return this.page(reply, 400, errorPage('Unknown app. Try adding the connector again.'));
    const redirectUri = q.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : '');
    if (!redirectUri || !client.redirectUris.some((r) => redirectUriMatches(r, redirectUri))) {
      return this.page(reply, 400, errorPage('The app’s return address is not registered.'));
    }

    // From here on, errors go back to the app.
    const fail = (error: string, description: string) =>
      this.redirect(reply, redirectUri, { error, error_description: description, state: q.state });
    if (q.response_type !== 'code') return fail('unsupported_response_type', 'Only "code" is supported.');
    if (!q.code_challenge || q.code_challenge_method !== 'S256') {
      return fail('invalid_request', 'PKCE with S256 is required.');
    }
    if (q.resource && canonicalUrl(q.resource) !== this.resource) {
      return fail('invalid_target', `Unknown resource; use ${this.resource}`);
    }

    const requestId = await this.store.saveRequest({
      clientId: client.clientId,
      redirectUri,
      state: q.state,
      codeChallenge: q.code_challenge,
      scope: SCOPE,
      resource: q.resource ? this.resource : undefined,
    });
    return this.showConsent(req, reply, requestId);
  }

  @Get('mcp-oauth/consent')
  async consent(@Query('request_id') requestId: string, @Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    return this.showConsent(req, reply, requestId);
  }

  private async showConsent(req: FastifyRequest, reply: FastifyReply, requestId: string) {
    const pending = requestId ? await this.store.getRequest(requestId) : null;
    if (!pending) return this.page(reply, 400, errorPage('This sign-in request expired.'));
    const client = await this.store.getClient(pending.clientId);
    const label = client?.clientName || 'An app';
    const user = await this.sessionUser(req);
    // Keep the request id in the URL so a reload after signing in comes back here.
    if (!user) {
      if (!(req.url ?? '').startsWith('/api/mcp-oauth/consent')) {
        return reply.redirect(`/api/mcp-oauth/consent?request_id=${encodeURIComponent(requestId)}`, 303);
      }
      return this.page(reply, 200, loginPage(label));
    }
    return this.page(
      reply,
      200,
      consentPage({
        clientLabel: label,
        redirectHost: new URL(pending.redirectUri).host,
        userName: user.name,
        userEmail: user.email,
        requestId,
        csrf: this.csrf(requestId, user.id),
      }),
    );
  }

  @Post('mcp-oauth/authorize')
  async decide(@Body() body: any, @Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const requestId = String(body?.request_id ?? '');
    const pending = requestId ? await this.store.getRequest(requestId) : null;
    if (!pending) return this.page(reply, 400, errorPage('This sign-in request expired.'));
    const user = await this.sessionUser(req);
    if (!user || !safeEqual(String(body?.csrf ?? ''), this.csrf(requestId, user.id))) {
      return this.page(reply, 403, errorPage('Your session changed. Start again from your app.'));
    }
    await this.store.deleteRequest(requestId);
    if (body?.decision !== 'allow') {
      return this.redirect(reply, pending.redirectUri, {
        error: 'access_denied',
        error_description: 'The user denied access.',
        state: pending.state,
      });
    }
    const client = await this.store.getClient(pending.clientId);
    const code = await this.store.saveCode({
      grantId: randomToken(12),
      userId: user.id,
      workspaceId: user.workspaceId,
      clientId: pending.clientId,
      clientLabel: `${client?.clientName || 'App'} (${new URL(pending.redirectUri).host})`,
      scope: pending.scope,
      resource: pending.resource,
      createdAt: Date.now(),
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
    });
    this.logger.log(`MCP OAuth access approved by user ${user.id} for client ${pending.clientId}`);
    return this.redirect(reply, pending.redirectUri, { code, state: pending.state, iss: this.issuer });
  }

  // ---------- token endpoint ----------

  @Post('mcp-oauth/token')
  async token(@Body() body: any, @Res() reply: FastifyReply) {
    const bad = (error: string, description: string, status = 400) =>
      this.json(reply, status, { error, error_description: description });
    if (body?.resource && canonicalUrl(String(body.resource)) !== this.resource) {
      return bad('invalid_target', `Unknown resource; use ${this.resource}`);
    }

    if (body?.grant_type === 'authorization_code') {
      const record = body.code ? await this.store.takeCode(String(body.code)) : null;
      if (!record) return bad('invalid_grant', 'The authorization code is invalid or expired.');
      if (body.client_id !== record.clientId) return bad('invalid_grant', 'Client mismatch.');
      if (body.redirect_uri !== record.redirectUri) return bad('invalid_grant', 'redirect_uri mismatch.');
      const verifier = String(body.code_verifier ?? '');
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      if (!verifier || !safeEqual(challenge, record.codeChallenge)) {
        return bad('invalid_grant', 'PKCE verification failed.');
      }
      const { redirectUri: _r, codeChallenge: _c, ...grant } = record;
      await this.store.saveGrant(grant);
      return this.tokenResponse(reply, grant.grantId, grant.scope);
    }

    if (body?.grant_type === 'refresh_token') {
      // Rotation: the old refresh token is consumed here.
      const grant = body.refresh_token ? await this.store.takeRefreshToken(String(body.refresh_token)) : null;
      if (!grant) return bad('invalid_grant', 'The refresh token is invalid, expired or revoked.');
      if (body.client_id && body.client_id !== grant.clientId) return bad('invalid_grant', 'Client mismatch.');
      return this.tokenResponse(reply, grant.grantId, grant.scope);
    }

    return bad('unsupported_grant_type', 'Use authorization_code or refresh_token.');
  }

  private async tokenResponse(reply: FastifyReply, grantId: string, scope: string) {
    const tokens = await this.store.issueTokens(grantId);
    reply.header('Pragma', 'no-cache');
    return this.json(reply, 200, {
      access_token: tokens.accessToken,
      token_type: 'Bearer',
      expires_in: tokens.expiresIn,
      refresh_token: tokens.refreshToken,
      scope,
    });
  }

  // ---------- helpers ----------

  /** The signed-in Docmost user from the browser session cookie, validated by Docmost itself. */
  private async sessionUser(req: FastifyRequest): Promise<any | null> {
    const token = (req as any).cookies?.authToken;
    if (!token) return null;
    try {
      const me = await this.api.postWithToken(token, '/users/me');
      return me?.user ?? null;
    } catch {
      return null;
    }
  }

  private csrf(requestId: string, userId: string): string {
    return createHmac('sha256', this.environmentService.getAppSecret())
      .update(`mcp-oauth:${requestId}:${userId}`)
      .digest('base64url');
  }

  private json(reply: FastifyReply, status: number, body: unknown) {
    return reply
      .status(status)
      .header('Cache-Control', 'no-store')
      .header('Content-Type', 'application/json; charset=utf-8')
      .send(JSON.stringify(body));
  }

  private page(reply: FastifyReply, status: number, html: string) {
    return reply
      .status(status)
      .header('Cache-Control', 'no-store')
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('X-Frame-Options', 'DENY')
      .header('Content-Security-Policy', "frame-ancestors 'none'")
      .header('Referrer-Policy', 'no-referrer')
      .send(html);
  }

  private redirect(reply: FastifyReply, target: string, params: Record<string, string | undefined>) {
    const url = new URL(target);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
    return reply.header('Cache-Control', 'no-store').redirect(url.toString(), 302);
  }
}

// ---------- URL rules ----------

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export function canonicalUrl(value: string): string {
  try {
    const u = new URL(value);
    u.hash = '';
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}${u.search}`.toLowerCase();
  } catch {
    return '';
  }
}

function isAllowedRedirectUri(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 2000) return false;
  try {
    const u = new URL(value);
    if (u.hash || u.username || u.password) return false;
    return u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.has(u.hostname));
  } catch {
    return false;
  }
}

/** Exact match, except loopback redirect URIs may use any port (RFC 8252 §7.3). */
function redirectUriMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  try {
    const a = new URL(registered);
    const b = new URL(requested);
    return (
      a.protocol === 'http:' &&
      b.protocol === 'http:' &&
      LOOPBACK.has(a.hostname) &&
      a.hostname === b.hostname &&
      a.pathname === b.pathname &&
      a.search === b.search
    );
  } catch {
    return false;
  }
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

