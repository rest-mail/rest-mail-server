import { beforeEach, describe, expect, it } from 'vitest';
import type { MessageSummary } from '@webmail/types';
import { countLine, keyLine, laterTimes, settle, settled, span, splitTurns, waitBar } from './turnRules';

const now = Date.parse('2026-12-03T09:54:00Z');
const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
let id = 0;
const message = (patch: Partial<MessageSummary>): MessageSummary => ({ class: 'person', id: ++id, mailbox_id: 1, thread_id: `t${id}`, folder: 'INBOX', message_id: `<${id}>`, sender: 'ada@friends.example', sender_name: 'Ada', recipients_to: ['me@home.example'], subject: 'Hello', body_text: 'Hello.', size_bytes: 1, has_attachments: false, is_read: true, is_flagged: false, is_starred: false, is_draft: false, received_at: ago(1), ...patch });
const split = (messages: MessageSummary[], done: number[] = []) => { const { mine, read } = splitTurns(messages, done, ['me@home.example'], now); return { mine: mine.map(item => item.id), read: read.map(item => item.id) }; };

describe('turns', () => {
  beforeEach(() => { localStorage.clear(); settled.set({ ids: [] }); });
  it('puts people who wait on you first, with due mail on top', () => {
    const asks = message({ body_text: 'Shall I hold it?' }), unread = message({ is_read: false }), due = message({ due: ago(-20) }), plain = message({});
    expect(split([asks, unread, plain, due])).toEqual({ mine: [due.id, asks.id, unread.id], read: [plain.id] });
  });
  it('never counts newsletters, your own mail, drafts or threads you answered', () => {
    const list = message({ class: 'newsletter', is_read: false, body_text: 'Ready?' }), own = message({ sender: 'ME@home.example', is_read: false }), draft = message({ is_draft: true, is_read: false }), waiting = message({ is_read: false, awaiting_since: ago(2) });
    expect(split([list, own, draft, waiting])).toEqual({ mine: [], read: [list.id, own.id] });
  });
  it('shows only the newest message of a conversation', () => {
    const old = message({ thread_id: 'same', received_at: ago(9), is_read: false }), fresh = message({ thread_id: 'same', received_at: ago(2), is_read: false });
    expect(split([old, fresh]).mine).toEqual([fresh.id]);
  });
  it('drops settled mail from the board and remembers it', () => {
    const one = message({ is_read: false });
    settle(one.id);
    expect(split([one], settled.get().ids)).toEqual({ mine: [], read: [] });
    expect(JSON.parse(localStorage.getItem('restmail:desktop-settled')!)).toEqual([one.id]);
  });
  it('leaves old mail off the board', () => {
    expect(split([message({ received_at: ago(24 * 40), is_read: false }), message({ received_at: ago(24 * 20) })])).toEqual({ mine: [], read: [] });
  });
  it('picks the sentence that asks something', () => {
    expect(keyLine('Hi Sam,\n\nThe hatch must be clear. Can you tell me by Wednesday? Thanks.')).toBe('Can you tell me by Wednesday?');
    expect(keyLine('Hello Sam,\n\nHere is the quote. It holds.')).toBe('Here is the quote.');
    expect(keyLine('')).toBe('');
    expect(keyLine(`${'long '.repeat(60)}?`).length).toBeLessThan(182);
  });
  it('draws waiting time against the usual reply time', () => {
    expect(waitBar(ago(9 * 24), 4 * 86_400, now)).toMatchObject({ fill: 1, late: true, note: 'Usually answers in 4 days. Time to ask again.' });
    const early = waitBar(ago(5), 86_400, now);
    expect(early.late).toBe(false);
    expect(early.fill).toBeLessThan(early.mark!);
    expect(waitBar(ago(5), undefined, now).mark).toBeUndefined();
  });
  it('says numbers and times in plain words', () => {
    expect(countLine(0)).toBe('All answered. Nothing needs you.');
    expect(countLine(1)).toBe('One conversation needs your answer.');
    expect(countLine(12)).toBe('12 conversations need your answer.');
    expect(span(86_400)).toBe('a day');
    expect(span(3600)).toBe('an hour');
    expect(span(90)).toBe('2 minutes');
    expect(laterTimes(new Date('2026-12-03T09:00:00')).map(([name]) => name)).toEqual(['This evening', 'Tomorrow morning', 'Monday morning', 'In a week']);
    expect(laterTimes(new Date('2026-12-06T20:00:00')).map(([name]) => name)).toEqual(['Tomorrow morning', 'In a week']);
    expect(laterTimes(new Date('2026-12-07T09:00:00'))[2][1].getDate()).toBe(14);
  });
});
