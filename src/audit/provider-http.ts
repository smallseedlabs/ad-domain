import { AsyncLocalStorage } from 'node:async_hooks';
import type { AuditEvent } from '../protocol.js';
import { AUDIT_CONTENT_MAX_CHARS } from '../protocol.js';
import type { HttpRequest, HttpResponse, HttpTransport } from '../providers/http.js';
import { maskSecretsInText } from '../redact.js';
import type { Clock } from '../ports/clock.js';
import { adsAuditEvent } from './emit.js';

/**
 * Permanent, audit-only capture of every provider HTTP call (Meta Graph, Reddit Ads, the Hub token
 * broker) made while serving a request that carries a traceId. Nothing is logged to stdout: each
 * call becomes one `provider.http_call` AuditEvent in the outbox, keyed by the caller's traceId.
 * Recorded: method, host, path, query KEYS (never values), status, duration; with content enabled,
 * the masked request/response bodies (secrets masked, size-capped). Headers are never recorded.
 */
export interface ProviderAuditContext {
  traceId: string;
  workspaceId: string;
  goalId?: string;
}

const storage = new AsyncLocalStorage<ProviderAuditContext>();

/** Bind the rest of the current request's async work to a trace (call at the top of a handler). */
export function enterProviderAudit(ctx: ProviderAuditContext): void {
  storage.enterWith(ctx);
}

export function runWithProviderAudit<T>(ctx: ProviderAuditContext, fn: () => Promise<T>): Promise<T> {
  return storage.run(ctx, fn);
}

const SECRET_KEYS = /token|secret|password|authorization|cookie|api[_-]?key|client_secret|fb_exchange/i;

function maskJsonText(text: string): { text: string; redactions: number } {
  let redactions = 0;
  let out = text;
  try {
    const walk = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === 'object') {
        const o: Record<string, unknown> = {};
        for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
          if (SECRET_KEYS.test(k)) {
            o[k] = '[REDACTED]';
            redactions++;
          } else o[k] = walk(x);
        }
        return o;
      }
      return v;
    };
    out = JSON.stringify(walk(JSON.parse(text)));
  } catch {
    // form-encoded or plain text: mask secret-named fields
    out = text.replace(/((?:^|&)[^=&]*(?:token|secret|password|key)[^=&]*=)[^&]*/gi, (_m, k: string) => {
      redactions++;
      return `${k}[REDACTED]`;
    });
  }
  const masked = maskSecretsInText(out);
  return { text: masked.text, redactions: redactions + masked.redactions };
}

export function describeUrl(url: string): { host: string; path: string; queryKeys: string[] } {
  try {
    const u = new URL(url);
    return { host: u.host, path: u.pathname, queryKeys: [...new Set(u.searchParams.keys())] };
  } catch {
    return { host: 'unknown', path: '', queryKeys: [] };
  }
}

function providerOf(host: string): string {
  if (/(^|\.)facebook\.com$/.test(host.replace(/:\d+$/, ''))) return 'meta';
  if (/(^|\.)reddit\.com$/.test(host.replace(/:\d+$/, ''))) return 'reddit';
  return 'broker';
}

export interface ProviderHttpAuditOptions {
  sink: (event: AuditEvent) => Promise<void>;
  clock: Clock;
  contentEnabled: boolean;
  now?: () => number;
}

export function providerHttpAuditEvent(
  ctx: ProviderAuditContext,
  input: HttpRequest,
  result: { status: number | null; bodyText?: string; error?: string; durationMs: number },
  opts: Pick<ProviderHttpAuditOptions, 'clock' | 'contentEnabled'>
): AuditEvent {
  const { host, path, queryKeys } = describeUrl(input.url);
  const provider = providerOf(host);
  const ok = result.status !== null && result.status < 400;
  const event = adsAuditEvent({
    action: 'provider.http_call',
    outcome: ok ? 'success' : 'failure',
    traceId: ctx.traceId,
    workspaceId: ctx.workspaceId,
    ...(ctx.goalId ? { goalId: ctx.goalId } : {}),
    clock: opts.clock,
    ...(ok ? {} : { errorCode: result.status === null ? 'provider_unavailable' : `http_${result.status}` }),
    details: {
      provider,
      method: input.method,
      host,
      path: path.slice(0, 300),
      queryKeys: queryKeys.slice(0, 20).join(','),
      status: result.status ?? 0,
      durationMs: result.durationMs,
    },
  });
  if (!opts.contentEnabled) return event;
  const req = input.body ? maskJsonText(input.body) : { text: '', redactions: 0 };
  const res = result.bodyText ? maskJsonText(result.bodyText) : { text: result.error ?? '', redactions: 0 };
  const full = JSON.stringify({ request: req.text || null, response: res.text || null });
  return {
    ...event,
    durationMs: result.durationMs,
    content: {
      kind: 'provider_http',
      text: full.slice(0, AUDIT_CONTENT_MAX_CHARS),
      truncated: full.length > AUDIT_CONTENT_MAX_CHARS,
      originalLength: full.length,
      redactions: req.redactions + res.redactions,
    },
  } as AuditEvent;
}

/** Decorates a transport; never changes the call's outcome, and an audit failure never fails the call. */
export class AuditingHttpTransport implements HttpTransport {
  constructor(
    private readonly inner: HttpTransport,
    private readonly opts: ProviderHttpAuditOptions
  ) {}

  async request(input: HttpRequest): Promise<HttpResponse> {
    const ctx = storage.getStore();
    const now = this.opts.now ?? Date.now;
    const t0 = now();
    try {
      const res = await this.inner.request(input);
      if (ctx) await this.record(ctx, input, { status: res.status, bodyText: res.bodyText, durationMs: now() - t0 });
      return res;
    } catch (err) {
      if (ctx) await this.record(ctx, input, { status: null, error: err instanceof Error ? err.name : 'error', durationMs: now() - t0 });
      throw err;
    }
  }

  private async record(ctx: ProviderAuditContext, input: HttpRequest, result: Parameters<typeof providerHttpAuditEvent>[2]) {
    try {
      await this.opts.sink(providerHttpAuditEvent(ctx, input, result, this.opts));
    } catch {
      // Audit is best-effort here by design: the provider call already happened and its outcome stands.
    }
  }
}
