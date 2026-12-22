import type { AgentCard } from '@a2a-js/sdk';
import {
  DefaultRequestHandler,
  ServerCallContext,
  UnauthenticatedUser,
  type ServerCallContextBuilder,
  type User,
} from '@a2a-js/sdk/server';
import { agentCardHandler, jsonRpcHandler } from '@a2a-js/sdk/server/express';
import express, { type Express, type Request, type Response } from 'express';
import type { JWTVerifyGetKey } from 'jose';
import { LockSmithExecutor } from './executor.js';
import {
  ATLASSIAN_FORGE_JWKS_URL,
  createFitAuthMiddleware,
  parseAllowedAudiencesFromEnv,
  type FitAuthenticatedRequest,
  type VerifiedForgeContext,
} from './fit-auth.js';
import { contextIdForIssue, extractJiraInvocation, issueIdFromContext } from './invocation.js';
import { runWithRequestScope, type ActiveRequestScope } from './request-context.js';
import { LockSmithTaskStore } from './task-store.js';

export interface CreateLockSmithAppOptions {
  expectedAudiences?: string[];
  jwksUrl?: string;
  jwks?: JWTVerifyGetKey;
  publicBaseUrl?: string;
  version?: string;
  fetchImpl?: typeof fetch;
}

class ForgeTenantUser implements User {
  constructor(public readonly forge: VerifiedForgeContext) {}
  get isAuthenticated(): boolean {
    return true;
  }
  get userName(): string {
    // Scope owner to installationId so authorized teammates on the same Jira site
    // can collaborate on shared tickets while task-store enforces per-issue access.
    return this.forge.installationId;
  }
}

export function buildAgentCard(
  publicBaseUrl: string,
  version = process.env.LOCKSMITH_VERSION ?? '2.6.0',
): AgentCard {
  const normalizedBase = publicBaseUrl.replace(/\/+$/, '');
  const bearerRequirement = [
    {
      schemes: {
        forgeBearer: { list: [] },
      },
    },
  ];
  return {
    name: 'LockSmith',
    description:
      'PostgreSQL 14-17 migration DDL lock-cascade auditor and zero-downtime Expand-Contract rewriter for Jira.',
    version,
    supportedInterfaces: [
      {
        url: `${normalizedBase}/a2a/json-rpc`,
        protocolBinding: 'JSONRPC',
        protocolVersion: '1.0',
        tenant: '',
      },
    ],
    provider: {
      organization: process.env.LOCKSMITH_PROVIDER_ORG ?? 'ShipFast Labs',
      url: process.env.LOCKSMITH_PROVIDER_URL ?? 'https://github.com/Sid-V5/locksmith',
    },
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extensions: [],
    },
    securitySchemes: {
      forgeBearer: {
        scheme: {
          $case: 'httpAuthSecurityScheme',
          value: {
            scheme: 'Bearer',
            bearerFormat: 'JWT',
            description:
              'Atlassian Forge Invocation Token (RS256 JWT validated against Forge JWKS).',
          },
        },
      },
    },
    securityRequirements: bearerRequirement,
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
        securityRequirements: bearerRequirement,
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

  const agentCard = buildAgentCard(publicBaseUrl, options.version);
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
      version: agentCard.version,
      protocol: 'A2A 1.0 (JSON-RPC 2.0 + SSE)',
      status: 'ok',
      ready: expectedAudiences.length > 0,
      endpoints: {
        a2a: '/a2a/json-rpc',
        health: '/healthz',
        agentCard: '/.well-known/agent-card.json',
      },
    });
  });

  app.get('/healthz', (_req: Request, res: Response) => {
    const ready = expectedAudiences.length > 0;
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ok' : 'degraded',
      ready,
      configuredAudiences: expectedAudiences.length,
      timestamp: new Date().toISOString(),
    });
  });

  app.use(
    '/.well-known/agent-card.json',
    agentCardHandler({ agentCardProvider: requestHandler }),
  );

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
    async (req: Request, res: Response, next: express.NextFunction) => {
      const forge = (req as FitAuthenticatedRequest).forgeContext;
      if (!forge) {
        res.status(401).json({ error: 'missing_forge_context' });
        return;
      }
      const method =
        req.body && typeof req.body === 'object' && typeof req.body.method === 'string'
          ? req.body.method
          : undefined;
      const message = req.body?.params?.message;
      const invocation = Array.isArray(message?.parts)
        ? extractJiraInvocation(message.parts)
        : undefined;
      const isMessage =
        (method === 'SendMessage' || method === 'SendStreamingMessage') && Boolean(message);
      // A new chat about a ticket gets an ID that names the ticket, so later messages find it again.
      if (isMessage && !message.contextId && !message.taskId) {
        const contextId = contextIdForIssue(invocation?.issueId);
        if (contextId) message.contextId = contextId;
      }
      const issueKeyHint = invocation?.issueKey ?? issueIdFromContext(message?.contextId);
      if (method === 'SendStreamingMessage' || method === 'SubscribeToTask') {
        res.setHeader('X-Accel-Buffering', 'no');
      }
      const scope: ActiveRequestScope = { forge, jsonRpcMethod: method, issueKeyHint };
      await runWithRequestScope(scope, async () => {
        // After a restart, or once a task is finished, a reply starts a new task in the same chat.
        // Passing the old task ID on would only give the user an error.
        if (isMessage && typeof message.taskId === 'string' && message.contextId) {
          const context = new ServerCallContext({ tenant: forge.installationId });
          if (!(await taskStore.isOpen(message.taskId, context))) {
            delete message.taskId;
            scope.taskWasLost = true;
          }
        }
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
