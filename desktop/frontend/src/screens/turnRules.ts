import type { MessageSummary } from '@webmail/types';
import { createStore } from './mailbox';

const day = 86_400_000;

/** Messages somebody settled with "No reply needed", kept on this computer. */
const key = 'restmail:desktop-settled';
const saved = (): number[] => { try { const value = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(value) ? value.filter(Number.isSafeInteger) : []; } catch { return []; } };
export const settled = createStore({ ids: saved() });
export function settle(id: number) {
  const ids = [...settled.get().ids.filter(item => item !== id), id].slice(-500);
  settled.set({ ids });
  try { localStorage.setItem(key, JSON.stringify(ids)); } catch { /* The choice still holds until the app closes. */ }
}

const latestPerThread = (messages: MessageSummary[]) => {
  const threads = new Map<string, MessageSummary>();
  for (const message of messages) {
    const thread = message.thread_id || String(message.id), known = threads.get(thread);
    if (!known || Date.parse(message.received_at) > Date.parse(known.received_at)) threads.set(thread, message);
  }
  return [...threads.values()].sort((first, second) => Date.parse(second.received_at) - Date.parse(first.received_at));
};

/** Splits the inbox into mail a person waits on you for, and mail that only wants reading. */
export function splitTurns(messages: MessageSummary[], done: number[], own: string[], now = Date.now()): { mine: MessageSummary[]; read: MessageSummary[] } {
  const mine: MessageSummary[] = [], read: MessageSummary[] = [];
  const mailbox = own.map(address => address.toLowerCase());
  for (const message of latestPerThread(messages.filter(item => !item.is_draft))) {
    const age = now - Date.parse(message.received_at);
    const person = (message.class ?? 'person') === 'person' && !mailbox.includes(message.sender.toLowerCase());
    const wants = !!message.due || age < 30 * day && (!message.is_read || (message.body_text ?? '').includes('?'));
    if (person && wants && !message.awaiting_since && !done.includes(message.id)) mine.push(message);
    else if (!message.awaiting_since && age < 14 * day && !done.includes(message.id)) read.push(message);
  }
  return { mine: mine.sort((first, second) => Number(!first.due) - Number(!second.due) || (first.due ? Date.parse(first.due) - Date.parse(second.due!) : 0)), read };
}

/** The sentence that asks something, or else the first one that says something. */
export function keyLine(text = ''): string {
  const paragraphs = text.split(/\n+/).map(line => line.trim()).filter(line => line && !line.startsWith('>'));
  const sentences = paragraphs.flatMap(line => line.match(/[^.!?]+[.!?]*/g) ?? []).map(sentence => sentence.trim()).filter(Boolean);
  const asks = sentences.find(sentence => sentence.endsWith('?'));
  const line = asks ?? sentences.find(sentence => !/^(hi|hello|hey|dear|good (morning|afternoon|evening))\b.{0,40},?$/i.test(sentence)) ?? sentences[0] ?? '';
  return line.length > 180 ? `${line.slice(0, 178).trimEnd()}…` : line;
}

export function span(seconds: number): string {
  const [amount, unit] = seconds >= day / 1000 ? [seconds / 86_400, 'day'] : seconds >= 3600 ? [seconds / 3600, 'hour'] : [Math.max(1, seconds / 60), 'minute'];
  const whole = Math.round(amount);
  return whole === 1 && unit !== 'minute' ? `${unit === 'hour' ? 'an' : 'a'} ${unit}` : `${whole} ${unit}${whole === 1 ? '' : 's'}`;
}

/** How full the waiting bar is, where the usual reply time sits on it, and what to say. */
export function waitBar(since: string, usual: number | undefined, now = Date.now()): { fill: number; mark?: number; late: boolean; note: string } {
  const waited = Math.max(0, (now - Date.parse(since)) / 1000);
  if (!usual) return { fill: Math.min(1, waited / (7 * 86_400)), late: false, note: 'No usual reply time yet.' };
  const scale = Math.max(waited, usual * 1.3);
  const late = waited > usual;
  return { fill: waited / scale, mark: usual / scale, late, note: `Usually answers in ${span(usual)}.${late ? ' Time to ask again.' : ''}` };
}

const words = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
export const countLine = (count: number) => count === 0 ? 'All answered. Nothing needs you.' : `${words[count] ?? count} ${count === 1 ? 'conversation needs' : 'conversations need'} your answer.`;

/** The times offered by "Later". */
export function laterTimes(now = new Date()): [label: string, at: Date][] {
  const at = (days: number, hour: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour);
  const monday = ((8 - now.getDay()) % 7) || 7;
  return [...(now.getHours() < 17 ? [['This evening', at(0, 18)] as [string, Date]] : []), ['Tomorrow morning', at(1, 8)], ...(monday > 1 ? [['Monday morning', at(monday, 8)] as [string, Date]] : []), ['In a week', at(7, 8)]];
}
