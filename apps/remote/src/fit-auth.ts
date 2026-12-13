import type { NextFunction, Request, Response } from 'express';
import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify, type JWTVerifyGetKey } from 'jose';

export const ATLASSIAN_FORGE_JWKS_URL =
  'https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json';

export const FORGE_FIT_ISSUER = 'forge/invocation-token';

export interface VerifiedForgeContext {
  appId: string;
  installationId: string;
  cloudId: string;
  apiBaseUrl: string;
  principal: string;
  userToken?: string;
  systemToken?: string;
}

export interface FitAuthOptions {
  /** Expected app ARI(s), e.g. ari:cloud:ecosystem::app/<uuid> */
  expectedAudiences: string[];
  jwksUrl?: string;
  jwks?: JWTVerifyGetKey;
  issuer?: string;
}

export interface FitAuthenticatedRequest extends Request {
  forgeContext?: VerifiedForgeContext;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function validateAtlassianApiBaseUrl(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'api.atlassian.com' ||
        parsed.hostname.endsWith('.atlassian.com') ||
        parsed.hostname.endsWith('.atlassian-dev.net'))
    ) {
      return parsed.toString().replace(/\/+$/, '');
    }
  } catch {
    // Reject malformed URLs
  }
  return '';
}

export function normalizeAppAri(input: string): string {
  const trimmed = input.trim();
  if (trimmed.startsWith('ari:cloud:ecosystem::app/')) {
    return trimmed;
  }
  return `ari:cloud:ecosystem::app/${trimmed}`;
}

export function parseAllowedAudiencesFromEnv(env = process.env): string[] {
  const raw = env.FORGE_APP_ARI || env.FORGE_APP_ID || '';
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(normalizeAppAri);
}

export function createFitAuthMiddleware(options: FitAuthOptions) {
  const jwks =
    options.jwks ??
    createRemoteJWKSet(new URL(options.jwksUrl ?? ATLASSIAN_FORGE_JWKS_URL));
  const issuer = options.issuer ?? FORGE_FIT_ISSUER;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!options.expectedAudiences || options.expectedAudiences.length === 0) {
      res.status(503).json({
        error: 'server_misconfigured',
        message: 'Forge Invocation Token audience is not configured on this server.',
      });
      return;
    }

    const authHeader = req.header('authorization') ?? '';
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!bearerMatch) {
      res.status(401).json({
        error: 'missing_authorization',
        message: 'Authorization Bearer Forge Invocation Token is required.',
      });
      return;
    }

    const token = bearerMatch[1].trim();
    try {
      const header = decodeProtectedHeader(token);
      if (header.alg !== 'RS256') {
        res.status(401).json({
          error: 'invalid_algorithm',
          message: 'Forge Invocation Token must use RS256.',
        });
        return;
      }
      if (typeof header.kid !== 'string' || header.kid.length === 0) {
        res.status(401).json({
          error: 'missing_kid',
          message: 'Forge Invocation Token header is missing kid.',
        });
        return;
      }
    } catch {
      res.status(401).json({
        error: 'malformed_token',
        message: 'Forge Invocation Token header could not be decoded.',
      });
      return;
    }

    try {
      const { payload } = await jwtVerify(token, jwks, {
        algorithms: ['RS256'],
        issuer,
        audience:
          options.expectedAudiences.length === 1
            ? options.expectedAudiences[0]
            : options.expectedAudiences,
      });

      const claims = payload as Record<string, unknown>;
      const appClaim = asRecord(claims.app);
      const contextClaim = asRecord(claims.context);

      const appId =
        asNonEmptyString(appClaim.id) ??
        (typeof claims.aud === 'string' ? claims.aud : options.expectedAudiences[0]);
      const cloudId =
        asNonEmptyString(contextClaim.cloudId) ??
        asNonEmptyString(appClaim.installationId) ??
        '';
      const installationId =
        asNonEmptyString(appClaim.installationId) ??
        asNonEmptyString(claims.installationId) ??
        cloudId;
      const rawApiBaseUrl =
        asNonEmptyString(appClaim.apiBaseUrl) ??
        asNonEmptyString(appClaim.apiBaseURL) ??
        (cloudId ? `https://api.atlassian.com/ex/jira/${cloudId}` : '');
      const apiBaseUrl = validateAtlassianApiBaseUrl(rawApiBaseUrl);
      const principal =
        asNonEmptyString(claims.principal) ??
        asNonEmptyString(claims.sub) ??
        'unknown-principal';

      if (!installationId) {
        res.status(401).json({
          error: 'missing_tenant_context',
          message: 'Forge Invocation Token is missing installationId/cloudId tenant context.',
        });
        return;
      }

      if (rawApiBaseUrl && !apiBaseUrl) {
        res.status(401).json({
          error: 'invalid_api_base_url',
          message: 'Forge Invocation Token apiBaseUrl is not an allowed Atlassian API origin.',
        });
        return;
      }

      const userToken = asNonEmptyString(req.header('x-forge-oauth-user'));
      const systemToken = asNonEmptyString(req.header('x-forge-oauth-system'));

      (req as FitAuthenticatedRequest).forgeContext = {
        appId,
        installationId,
        cloudId: cloudId || installationId,
        apiBaseUrl,
        principal,
        userToken,
        systemToken,
      };

      next();
    } catch {
      // Do not echo raw cryptographic verifier diagnostics to callers
      res.status(401).json({
        error: 'invalid_invocation_token',
        message: 'Forge Invocation Token verification failed.',
      });
    }
  };
}
