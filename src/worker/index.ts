import { DurableObject } from 'cloudflare:workers';
import { llmConfig, type LlmConfig } from '../agent/llm-config.js';
import { handleApiRequest, type ApiOutcome } from '../app/routes.js';
import type { Database } from '../db.js';
import { HttpError, logErrorDetail } from '../errors.js';
import { isAllowedOrigin, parseAllowedOrigins, parseRequestHost } from '../http/http-guards.js';
import { streamChatResponse } from './chat.js';
import { createNeonDatabase } from './db.js';
import {
  corsHeadersFor,
  errorResponse,
  jsonResponse,
  toApiRequest,
  voiceUpgradePath,
  type VoicePath,
} from './http.js';
import { handleMcpRequest } from './mcp.js';
import { createWorkerRuntime, type WorkerRuntime } from './runtime.js';
import { handleWorkerVoice } from './voice.js';

export interface Env {
  ASSETS: Fetcher;
  GENIE_HUB: DurableObjectNamespace<GenieHub>;
  DATABASE_URL?: string;
  LLM_API_KEY?: string;
  LLM_BASE_URL?: string;
  LLM_MODEL?: string;
  NEBIUS_API_KEY?: string;
  NEBIUS_BASE_URL?: string;
  NEBIUS_MODEL?: string;
  SARVAM_API_KEY?: string;
  SARVAM_API_BASE?: string;
  ALLOWED_ORIGINS?: string;
}

type OriginCheck = (origin?: string) => boolean;

/**
 * Single SQLite-backed Durable Object holding the in-memory session store,
 * order lock coordinator, active SSE order streams, and voice session locks so
 * Cloudflare Workers matches the single-process Node server's consistency
 * guarantees on the Workers Free plan. All request handling lives in the shared
 * core (src/app-actions.ts + src/app/routes.ts) and the focused modules beside
 * this file; the class only translates `Request`/`Response` and owns the
 * runtime lifecycle.
 */
export class GenieHub extends DurableObject<Env> {
  private readonly recording = new Set<string>();
  private readonly speaking = new Set<string>();
  private runtimePromise: Promise<WorkerRuntime> | null = null;

  private resolveLlm(): LlmConfig {
    return llmConfig(this.env);
  }

  /** Overridable database factory (tests inject a PGlite-backed Database). */
  protected createDatabase(env: Env): Database {
    const databaseUrl = env.DATABASE_URL?.trim();
    if (!databaseUrl) {
      throw new HttpError(500, 'DATABASE_URL secret is not configured in Cloudflare Workers');
    }
    return createNeonDatabase(databaseUrl);
  }

  private ensureRuntime(): Promise<WorkerRuntime> {
    if (!this.runtimePromise) {
      this.runtimePromise = createWorkerRuntime(this.createDatabase(this.env), () => this.resolveLlm())
        .catch(error => {
          this.runtimePromise = null;
          throw error;
        });
    }
    return this.runtimePromise;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const hostHeader = request.headers.get('host') ?? url.host;
    const originHeader = request.headers.get('origin') ?? undefined;
    if (!parseRequestHost(hostHeader)) {
      return new Response('Invalid host', { status: 403 });
    }
    const allowedOrigins = parseAllowedOrigins(this.env.ALLOWED_ORIGINS);
    const checkOrigin: OriginCheck = origin =>
      isAllowedOrigin(hostHeader, origin, { allowedOrigins, localOnly: false });
    if (originHeader && !checkOrigin(originHeader)) {
      return new Response('Invalid origin', { status: 403 });
    }
    const corsHeaders = corsHeadersFor(originHeader ?? null);
    const method = request.method.toUpperCase();
    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    const voicePath = voiceUpgradePath(request, url.pathname);
    if (voicePath) {
      return this.handleVoiceUpgrade(voicePath, originHeader, checkOrigin);
    }

    try {
      const runtime = await this.ensureRuntime();
      const outcome = await handleApiRequest(runtime, toApiRequest(request, method, url), {
        logUnexpected: detail => logErrorDetail('worker', detail),
      });
      return await this.respond(outcome, runtime, request, corsHeaders);
    } catch (error) {
      return errorResponse(error, 'worker', corsHeaders);
    }
  }

  private async respond(
    outcome: ApiOutcome,
    runtime: WorkerRuntime,
    request: Request,
    corsHeaders: Record<string, string>,
  ): Promise<Response> {
    switch (outcome.type) {
      case 'json':
        if (outcome.body === undefined) {
          return new Response(null, { status: outcome.status, headers: corsHeaders });
        }
        return jsonResponse(outcome.body, outcome.status, corsHeaders);
      case 'chat':
        return streamChatResponse({
          runtime,
          uid: outcome.uid,
          message: outcome.message,
          signal: request.signal,
          corsHeaders,
          waitUntil: promise => this.ctx.waitUntil(promise),
        });
      case 'order-stream':
        return runtime.orderStream.attach(
          outcome.uid,
          outcome.orderId,
          request.signal,
          corsHeaders,
        );
      case 'mcp':
        return handleMcpRequest(runtime, request, outcome.uid, corsHeaders, promise =>
          this.ctx.waitUntil(promise),
        );
      default:
        throw new HttpError(500, `Unhandled API outcome: ${JSON.stringify(outcome)}`);
    }
  }

  private handleVoiceUpgrade(
    pathname: VoicePath,
    originHeader: string | undefined,
    checkOrigin: OriginCheck,
  ): Response {
    if (!originHeader || !checkOrigin(originHeader)) {
      return new Response('Invalid origin', { status: 403 });
    }
    return handleWorkerVoice(
      pathname,
      {
        sarvamApiKey: this.env.SARVAM_API_KEY?.trim() || undefined,
        sarvamApiBase: this.env.SARVAM_API_BASE?.trim() || undefined,
        userForToken: async token => {
          const runtime = await this.ensureRuntime();
          return (await runtime.service.authenticateToken(token)).id;
        },
      },
      this.recording,
      this.speaking,
    );
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/') || url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) {
      const id = env.GENIE_HUB.idFromName('global');
      const stub = env.GENIE_HUB.get(id);
      return stub.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
