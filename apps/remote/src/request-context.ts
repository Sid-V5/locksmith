import { AsyncLocalStorage } from 'node:async_hooks';
import type { VerifiedForgeContext } from './fit-auth.js';

export interface ActiveRequestScope {
  forge: VerifiedForgeContext;
  jsonRpcMethod?: string;
  issueKeyHint?: string;
}

const requestScopeStorage = new AsyncLocalStorage<ActiveRequestScope>();

export function runWithRequestScope<T>(
  scope: ActiveRequestScope,
  fn: () => T,
): T {
  return requestScopeStorage.run(scope, fn);
}

export function getActiveRequestScope(): ActiveRequestScope | undefined {
  return requestScopeStorage.getStore();
}
