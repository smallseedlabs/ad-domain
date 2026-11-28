import { describe, expect, it } from 'vitest';
import type { AuditEvent } from '../protocol.js';
import type { HttpRequest, HttpResponse, HttpTransport } from '../providers/http.js';
import { AuditingHttpTransport, runWithProviderAudit } from './provider-http.js';

const clock = { now: () => new Date('2026-11-28T12:00:00.000Z'), isoNow: () => '2026-11-28T12:00:00.000Z' } as never;
const ctx = { traceId: '11111111-1111-4111-8111-111111111111', workspaceId: 'ws1', goalId: '22222222-2222-4222-8222-222222222222' };
const TOKEN = 'EAAG' + 'x'.repeat(60);
const req: HttpRequest = {
  method: 'POST',
  url: `https://graph.facebook.com/v26.0/act_1/campaigns?access_token=${TOKEN}&fields=id`,
  headers: { authorization: `Bearer ${TOKEN}` },
  body: JSON.stringify({ name: 'c', status: 'PAUSED', access_token: TOKEN }),
  timeoutMs: 1000,
};
const ok: HttpTransport = { request: async (): Promise<HttpResponse> => ({ status: 200, headers: { 'set-cookie': 's=1' }, bodyText: '{"id":"123"}' }) };

describe('provider HTTP calls go to audit only, keyed by the caller trace, redacted', () => {
  it('one event per call, with the trace/goal, query keys but never values, no headers, no token', async () => {
    const events: AuditEvent[] = [];
    const t = new AuditingHttpTransport(ok, { sink: async (e) => void events.push(e), clock, contentEnabled: true });
    const res = await runWithProviderAudit(ctx, () => t.request(req));
    expect(res.status).toBe(200);
    expect(events).toHaveLength(1);
    const e = events[0]!;
    expect(e).toMatchObject({ action: 'provider.http_call', traceId: ctx.traceId, goalId: ctx.goalId, service: 'ads', outcome: 'success' });
    expect(e.details).toMatchObject({ provider: 'meta', method: 'POST', path: '/v26.0/act_1/campaigns', queryKeys: 'access_token,fields', status: 200 });
    const all = JSON.stringify(e);
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain('set-cookie');
    expect(all).not.toContain('authorization');
    expect(e.content?.text).toContain('PAUSED');
  });
  it('records nothing outside a traced request, and without content when content is off', async () => {
    const events: AuditEvent[] = [];
    await new AuditingHttpTransport(ok, { sink: async (e) => void events.push(e), clock, contentEnabled: true }).request(req);
    expect(events).toHaveLength(0);
    const t = new AuditingHttpTransport(ok, { sink: async (e) => void events.push(e), clock, contentEnabled: false });
    await runWithProviderAudit(ctx, () => t.request(req));
    expect(events[0]?.content).toBeUndefined();
  });
  it('an audit failure never changes the provider call outcome; a failed call is still audited and rethrown', async () => {
    const t = new AuditingHttpTransport(ok, { sink: async () => { throw new Error('db down'); }, clock, contentEnabled: true });
    await expect(runWithProviderAudit(ctx, () => t.request(req))).resolves.toMatchObject({ status: 200 });
    const events: AuditEvent[] = [];
    const boom: HttpTransport = { request: async () => { throw new Error('timeout'); } };
    const f = new AuditingHttpTransport(boom, { sink: async (e) => void events.push(e), clock, contentEnabled: true });
    await expect(runWithProviderAudit(ctx, () => f.request(req))).rejects.toThrow('timeout');
    expect(events[0]).toMatchObject({ outcome: 'failure', errorCode: 'provider_unavailable' });
  });
});
