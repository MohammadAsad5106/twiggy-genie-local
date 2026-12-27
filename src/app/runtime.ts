import { chat } from '../agent/agent.js';
import { Conversation, type AgentRunner } from '../agent/conversation.js';
import { llmConfig, type LlmConfig } from '../agent/llm-config.js';
import { SessionStore } from '../agent/session.js';
import type { Catalog } from '../catalog.js';
import { CommerceService } from '../commerce.js';
import type { Database } from '../db.js';
import { GroupOrderStore } from '../group/group.js';
import type { Clock } from '../order-history.js';
import { OrderLockCoordinator } from '../order-locks.js';
import type { AppContext, OrderStreamPort } from '../app-actions.js';

export type AppRuntimeOptions<S extends OrderStreamPort> = {
  db: Database;
  catalog: Catalog;
  createOrderStream: (service: CommerceService, groups: GroupOrderStore) => S;
  orderStageStepMs?: number;
  now?: Clock;
  resolveLlm?: () => LlmConfig;
  runAgent?: AgentRunner;
};

export type AppRuntime<S extends OrderStreamPort = OrderStreamPort> = AppContext & {
  orderStream: S;
};

/**
 * Wire the in-memory session store, lock coordinator and services exactly once
 * per runtime so the Express server and the Workers Durable Object share one
 * construction order and one agent runner.
 */
export function createAppRuntime<S extends OrderStreamPort>(
  options: AppRuntimeOptions<S>,
): AppRuntime<S> {
  const service = new CommerceService(options.db, options.catalog, options.orderStageStepMs, {
    now: options.now,
  });
  const groups = new GroupOrderStore(service, options.db, { now: options.now });
  const sessions = new SessionStore();
  const resolveLlm = options.resolveLlm ?? llmConfig;
  const agentRunner: AgentRunner =
    options.runAgent ??
    ((svc, uid, msg, emit, runOpts) =>
      chat(svc, uid, msg, emit, {
        sessions: runOpts?.sessions ?? sessions,
        signal: runOpts?.signal,
        config: runOpts?.config ?? resolveLlm(),
      }));
  const conversations = new Conversation(agentRunner, sessions);
  return {
    db: options.db,
    service,
    groups,
    sessions,
    conversations,
    locks: new OrderLockCoordinator(),
    orderStream: options.createOrderStream(service, groups),
    resolveLlm,
  };
}
