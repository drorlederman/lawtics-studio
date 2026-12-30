import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Anthropic from '@anthropic-ai/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';

vi.mock('../src/lib/usage', () => ({ trackModelUsage: vi.fn(async () => undefined) }));
import { reviewOutput, writeOutput } from '../src/drafting/review';
import { generate } from '../src/lib/generate';
import { withDraftModel } from '../src/lib/models';
import { trackModelUsage } from '../src/lib/usage';

/** שרת שמחזיר תשובות מוכנות לפי הסדר, דרך ה-SDK האמיתי */
type Reply = { text: string; stop?: string; hang?: boolean } | { status: number };
let server: Server;
let calls = 0;
let bodies: string[] = [];
async function run(replies: Reply[], budgetMs = 5000, fn?: (client: Anthropic) => Promise<unknown>) {
  calls = 0;
  bodies = [];
  server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    bodies.push(body);
    const r = replies[Math.min(calls++, replies.length - 1)];
    if ('status' in r) return void res.writeHead(r.status, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"x","message":"סוד"}}');
    const ev = (type: string, d: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    ev('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } });
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: r.text } });
    if (r.hang) return;
    ev('content_block_stop', { index: 0 });
    ev('message_delta', { delta: { stop_reason: r.stop ?? 'end_turn' }, usage: { output_tokens: 9 } });
    ev('message_stop', {});
    res.end();
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const client = new Anthropic({ apiKey: 'x', maxRetries: 0, baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  if (fn) return fn(client);
  return generate(client, { model: 'x', system: 's', prompt: 'p', schema: z.object({ a: z.string() }) }, budgetMs);
}
afterEach(() => {
  server.closeAllConnections();
  server.close();
  vi.unstubAllEnvs();
  vi.mocked(trackModelUsage).mockClear();
});

describe('generate', () => {
  it('returns the parsed structure', async () => {
    await expect(run([{ text: '{"a":"ב"}' }])).resolves.toEqual({ a: 'ב' });
  });
  it('reports a cut answer as too long, not as a general failure', async () => {
    await expect(run([{ text: '{"a":"חתוך', stop: 'max_tokens' }])).rejects.toMatchObject({ code: 'too-long', kind: 'max-tokens' });
    expect(calls).toBe(1);
    expect(trackModelUsage).toHaveBeenCalledOnce();
  });
  it('stops before the function is killed, and still records the cost', async () => {
    await expect(run([{ text: '{"a":"', hang: true }], 300)).rejects.toMatchObject({ code: 'too-long', kind: 'time-limit' });
    expect(vi.mocked(trackModelUsage).mock.calls[0][1]).toMatchObject({ input_tokens: 5 });
  });
  it('tries again after a temporary error or a broken answer', async () => {
    await expect(run([{ status: 529 }, { text: 'לא מבנה' }, { text: '{"a":"ב"}' }])).resolves.toEqual({ a: 'ב' });
    expect(calls).toBe(3);
  });
  it('tries again when the output never matched the schema', async () => {
    await expect(run([{ text: '{"a":"חת', stop: 'schema_enforcement_failed' }, { text: '{"a":"ב"}' }])).resolves.toEqual({ a: 'ב' });
    expect(calls).toBe(2);
  });
  it('moves to the fallback model only when the draft model is not enabled', async () => {
    vi.stubEnv('DRAFT_MODEL', 'claude-opus-5-6');
    vi.stubEnv('FALLBACK_MODEL', 'claude-opus-5-5');
    const schema = z.object({ a: z.string() });
    const write = (client: Anthropic) => withDraftModel((model) => generate(client, { model, system: 's', prompt: 'p', schema }));
    await expect(run([{ status: 403 }, { text: '{"a":"ב"}' }], 5000, write)).resolves.toEqual({ a: 'ב' });
    expect(bodies.map((b) => JSON.parse(b).model)).toEqual(['claude-opus-5-6', 'claude-opus-5-5']);
    await expect(run([{ status: 429 }], 5000, write)).rejects.toMatchObject({ code: 'model-quota' });
    expect(calls).toBe(1);
  });
  it('writing and reviewing send the same cached prefix, system and output format', async () => {
    const schemas = [writeOutput, reviewOutput];
    const empty = { wrongSide: false, fixes: [], header: null, citationsAdded: [], citationsRemoved: [], issuesAdded: [], issuesResolved: [] };
    await run([{ text: JSON.stringify({ draft: null, review: empty }) }], 5000, (client) => generate(client, { model: 'x', system: 's', shared: 'חומר', prompt: 'א', schema: schemas[1] }));
    const second = JSON.parse(bodies[0]);
    server.close();
    const draft = { caption: { court: '', caseNumber: '', extraLines: [], sideA: [], sideB: [] }, title: '', intro: [], sections: [], signature: { name: '', title: '', role: '' }, citations: [], openIssues: [] };
    await run([{ text: JSON.stringify({ draft, review: null }) }], 5000, (client) => generate(client, { model: 'x', system: 's', shared: 'חומר', prompt: 'ב', schema: schemas[0] }));
    const first = JSON.parse(bodies[0]);
    expect(first.output_config).toEqual(second.output_config);
    expect(first.messages[0].content[0]).toEqual({ type: 'text', text: 'חומר', cache_control: { type: 'ephemeral' } });
    expect(first.messages[0].content[0]).toEqual(second.messages[0].content[0]);
  });
  it('does not retry a refusal, a quota or a bad request, and leaks no text', async () => {
    await expect(run([{ text: '', stop: 'refusal' }])).rejects.toMatchObject({ code: 'refused' });
    await expect(run([{ status: 429 }])).rejects.toMatchObject({ code: 'model-quota' });
    const err = await run([{ status: 400 }]).catch((e: Error) => e);
    expect(String(err)).toContain('failed (http-400)');
    expect(String(err)).not.toContain('סוד');
    expect(calls).toBe(1);
  });
});
