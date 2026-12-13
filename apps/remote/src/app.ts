import type { AgentCard } from '@a2a-js/sdk';
import {
  DefaultRequestHandler,
  ServerCallContext,
  UnauthenticatedUser,
  type ServerCallContextBuilder,
  type User,
} from '@a2a-js/sdk/server';
import { jsonRpcHandler } from '@a2a-js/sdk/server/express';
import express, { type Express, type Request, type Response } from 'express';
import type { JWTVerifyGetKey } from 'jose';
import { extractJiraInvocation, LockSmithExecutor } from './executor.js';
import {
  ATLASSIAN_FORGE_JWKS_URL,
  createFitAuthMiddleware,
  parseAllowedAudiencesFromEnv,
  type FitAuthenticatedRequest,
  type VerifiedForgeContext,
} from './fit-auth.js';
import { runWithRequestScope } from './request-context.js';
import { LockSmithTaskStore } from './task-store.js';

export interface CreateLockSmithAppOptions {
  expectedAudiences?: string[];
  jwksUrl?: string;
  jwks?: JWTVerifyGetKey;
  publicBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

class ForgeTenantUser implements User {
  constructor(public readonly forge: VerifiedForgeContext) {}
  get isAuthenticated(): boolean {
    return true;
  }
  get userName(): string {
    // Scope owner to installationId so teammates on the same Jira site can resume
    // input-required tasks on shared tickets while maintaining strict cross-tenant isolation.
    return this.forge.installationId;
  }
}

export function buildAgentCard(publicBaseUrl: string): AgentCard {
  const normalizedBase = publicBaseUrl.replace(/\/+$/, '');
  return {
    name: 'LockSmith',
    description:
      'PostgreSQL 14-17 migration DDL lock-cascade auditor and zero-downtime Expand-Contract rewriter for Jira.',
    version: '1.0.0',
    supportedInterfaces: [
      {
        url: `${normalizedBase}/a2a/json-rpc`,
        protocolBinding: 'JSONRPC',
        protocolVersion: '1.0',
        tenant: '',
      },
    ],
    provider: {
      organization: 'ShipFast Labs',
      url: 'https://github.com/Sid-V5/locksmith',
    },
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extensions: [],
    },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: ['text/plain', 'text/markdown'],
    defaultOutputModes: ['text/markdown', 'text/plain'],
    skills: [
      {
        id: 'pg-lock-audit',
        name: 'PostgreSQL DDL Lock & FK Cascade Audit',
        description:
          'Computes PostgreSQL 14-17 MVCC lock levels, table rewrite risk, foreign-key lock cascades, rolling-deploy breakage, and 3-phase Expand-Contract SQL.',
        tags: ['postgres', 'ddl', 'locks', 'migrations', 'zero-downtime'],
        examples: [
          'Audit the PostgreSQL migration attached to this Jira issue',
          'Synthesize 3-phase zero-downtime Expand-Contract SQL and sub-tasks',
        ],
        inputModes: ['text/plain', 'text/markdown'],
        outputModes: ['text/markdown', 'text/plain'],
        securityRequirements: [],
      },
    ],
    signatures: [],
  };
}

export function createLockSmithApp(options: CreateLockSmithAppOptions = {}): Express {
  const expectedAudiences =
    options.expectedAudiences ?? parseAllowedAudiencesFromEnv(process.env);
  const publicBaseUrl =
    options.publicBaseUrl ??
    process.env.PUBLIC_BASE_URL ??
    (process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : 'https://locksmith-a2a.vercel.app');

  const agentCard = buildAgentCard(publicBaseUrl);
  const taskStore = new LockSmithTaskStore({ fetchImpl: options.fetchImpl });
  const executor = new LockSmithExecutor({
    taskStore,
    fetchImpl: options.fetchImpl,
  });
  const requestHandler = new DefaultRequestHandler(agentCard, taskStore, executor);

  const userBuilder = async (req: Request): Promise<User> => {
    const forge = (req as FitAuthenticatedRequest).forgeContext;
    if (!forge) return new UnauthenticatedUser();
    return new ForgeTenantUser(forge);
  };

  const contextBuilder: ServerCallContextBuilder = (ctxOptions) => {
    const user = ctxOptions.user;
    const tenant =
      user instanceof ForgeTenantUser ? user.forge.installationId : ctxOptions.tenant;
    return new ServerCallContext({
      ...ctxOptions,
      tenant,
      requestedVersion: ctxOptions.requestedVersion || '1.0',
    });
  };

  const app = express();
  app.disable('x-powered-by');

  app.get('/', (_req: Request, res: Response) => {
    res.status(200).json({
      service: 'locksmith-a2a',
      protocol: 'A2A 1.0 (JSON-RPC 2.0 + SSE)',
      status: 'ok',
      endpoints: {
        a2a: '/a2a/json-rpc',
        health: '/healthz',
        agentCard: '/.well-known/agent-card.json',
      },
    });
  });

  app.get('/healthz', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      configuredAudiences: expectedAudiences.length,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/.well-known/agent-card.json', (_req: Request, res: Response) => {
    res.status(200).json(agentCard);
  });

  app.use(
    '/a2a/json-rpc',
    createFitAuthMiddleware({
      expectedAudiences,
      jwksUrl: options.jwksUrl ?? process.env.FORGE_JWKS_URL ?? ATLASSIAN_FORGE_JWKS_URL,
      jwks: options.jwks,
    }),
    express.json({ limit: '1mb' }),
    (
      error: unknown,
      _req: Request,
      res: Response,
      next: express.NextFunction,
    ) => {
      if (error instanceof SyntaxError && 'body' in error) {
        res.status(400).json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
        return;
      }
      next(error);
    },
    (req: Request, res: Response, next: express.NextFunction) => {
      const forge = (req as FitAuthenticatedRequest).forgeContext;
      if (!forge) {
        res.status(401).json({ error: 'missing_forge_context' });
        return;
      }
      const method =
        req.body && typeof req.body === 'object' && typeof req.body.method === 'string'
          ? req.body.method
          : undefined;
      const parts = req.body?.params?.message?.parts;
      const issueKeyHint = Array.isArray(parts)
        ? extractJiraInvocation(parts).issueKey
        : undefined;
      if (method === 'SendStreamingMessage' || method === 'SubscribeToTask') {
        // Prevent proxy buffering on SSE streams
        res.setHeader('X-Accel-Buffering', 'no');
      }
      runWithRequestScope({ forge, jsonRpcMethod: method, issueKeyHint }, () => {
        next();
      });
    },
    jsonRpcHandler({
      requestHandler,
      userBuilder,
      contextBuilder,
    }),
  );

  return app;
}
