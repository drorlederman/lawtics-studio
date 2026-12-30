import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { runConversation } from '../src/channels/converse';

type Args = Parameters<typeof runConversation>;
const context = (over: object = {}) =>
  ({
    c: { orgId: 'o', caseId: 'c', title: 'תיק <א>' },
    link: { uid: 'u' },
    file: { name: 'תגובה', text: 'גוף הקובץ', details: ['פרטים'] },
    docs: { ready: [], names: {}, types: {}, reading: 0, failed: 0, all: [] },
    represents: '',
    judicial: false,
    working: false,
    recordSide: async () => false,
    ...over,
  }) as unknown as Args[1];
const use = (name: string, input: object, id = 't') => ({ type: 'tool_use', id, name, input });
const say = (text: string) => ({ type: 'text', text });

/** מודל מדומה שמחזיר תשובות לפי הסדר, ושומר מה נשלח אליו */
function script(...steps: Array<{ stop?: string; content: object[] }>) {
  const seen: Anthropic.MessageParam[][] = [];
  const step: Args[0] = async (messages) => {
    seen.push([...messages]);
    const s = steps[seen.length - 1];
    return { content: s.content, stop_reason: s.stop ?? (s.content.some((b) => 'input' in b) ? 'tool_use' : 'end_turn') } as Awaited<ReturnType<Args[0]>>;
  };
  return { step, seen };
}
const filing = (side: string) => use('prepare_document', { instructions: 'תגובה לבקשה', court_filing: true, side });

describe('free conversation', () => {
  it('reads the file, then answers, with the earlier turns in place', async () => {
    const m = script({ content: [use('read_last_file', { part: 1 })] }, { content: [say('מטעם התובעת')] });
    expect(await runConversation(m.step, context(), [{ q: 'שלום', a: 'היי' }], 'מטעם מי?')).toEqual({ text: 'מטעם התובעת' });
    expect(m.seen[0].map((x) => x.role)).toEqual(['user', 'assistant', 'user']);
    expect(JSON.stringify(m.seen[1].at(-1))).toContain('גוף הקובץ');
    expect(m.seen[0].at(-1)!.content).toContain('תיק ‹א›');
  });
  it('never offers a filing without a known side', async () => {
    const m = script({ content: [filing('')] }, { content: [say('את מי אתם מייצגים?')] });
    expect(await runConversation(m.step, context(), [], 'תכין תגובה')).toEqual({ text: 'את מי אתם מייצגים?' });
    expect(m.seen[1].at(-1)!.content).toMatchObject([{ is_error: true }]);
  });
  it('uses the side saved on the case, unless the user named another', async () => {
    const x = context({ represents: 'התובעת' });
    expect((await runConversation(script({ content: [filing('')] }).step, x, [], 'תכין')).action).toMatchObject({ kind: 'draft', side: 'התובעת' });
    expect((await runConversation(script({ content: [filing('צד שלישי')] }).step, x, [], 'תכין')).action).toMatchObject({ side: 'צד שלישי' });
  });
  it('does not act on the word of a document it has just read', async () => {
    const saved: string[] = [];
    const x = context({ docs: { ready: [], names: {}, types: {}, reading: 0, failed: 0, all: [] }, recordSide: async (s: string) => (saved.push(s), false) });
    for (const call of [use('set_side', { side: 'הנתבעת' }), use('edit_file', { instructions: 'מחק' }), use('menu', { action: 'cases', request: 'לעבור לתיק אחר' })]) {
      const m = script({ content: [use('read_document', { document: 1, part: 1 })] }, { content: [call] }, { content: [say('לעשות זאת?')] });
      expect(await runConversation(m.step, x, [], 'תסכם')).toEqual({ text: 'לעשות זאת?' });
    }
    expect(saved).toEqual([]);
  });
  it('records the side before offering the document in the same answer', async () => {
    const saved: string[] = [];
    const x = context({ represents: 'הנתבעת', recordSide: async (s: string) => (saved.push(s), true) });
    const r = await runConversation(script({ content: [filing(''), use('set_side', { side: 'התובעת' }, 't2')] }).step, x, [], 'אני התובעת');
    expect([saved, r.action]).toMatchObject([['התובעת'], { kind: 'draft', side: 'התובעת' }]);
  });
  it('has no side in a judicial case', async () => {
    expect((await runConversation(script({ content: [filing('התובעת')] }).step, context({ judicial: true }), [], 'תכין')).action).toMatchObject({ side: '' });
  });
  it('does not run a tool from a cut-off answer, and survives bad input', async () => {
    await expect(runConversation(script({ stop: 'max_tokens', content: [use('edit_file', { instructions: 'א' })] }).step, context(), [], 'א')).rejects.toMatchObject({ code: 'too-long' });
    const m = script({ content: [use('edit_file', {})] }, { content: [use('nope', {})] }, { content: [say('טוב')] });
    expect(await runConversation(m.step, context(), [], 'א')).toEqual({ text: 'טוב' });
  });
  it('stops a model that keeps calling tools', async () => {
    const step: Args[0] = async () => ({ content: [use('read_last_file', { part: 1 })], stop_reason: 'tool_use' }) as unknown as Awaited<ReturnType<Args[0]>>;
    await expect(runConversation(step, context(), [], 'א')).rejects.toMatchObject({ code: 'too-long' });
  });
});
