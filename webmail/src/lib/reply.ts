import type { MessageDetail } from '@/types';
import type { ComposeState } from '@/stores/uiStore';

/** The compose form each way of answering a message starts from. */

function quoted(message: MessageDetail): string {
  const date = new Date(message.received_at).toLocaleString();
  const sender = message.sender_name ? `${message.sender_name} <${message.sender}>` : message.sender;
  return `<p><br></p><blockquote><p>On ${date}, ${sender} wrote:</p>${message.body_html || `<p>${message.body_text}</p>`}</blockquote>`;
}

export function replyState(message: MessageDetail): ComposeState {
  return {
    to: message.sender,
    cc: '',
    bcc: '',
    subject: message.subject.startsWith('Re:') ? message.subject : `Re: ${message.subject}`,
    inReplyTo: message.message_id,
    quoteHtml: quoted(message),
  };
}

export function replyAllState(message: MessageDetail, ownAddress: string): ComposeState {
  const others = (message.recipients_to || []).filter(address =>
    address.toLowerCase() !== ownAddress.toLowerCase() &&
    address.toLowerCase() !== message.sender.toLowerCase());
  return { ...replyState(message), cc: others.join(', ') };
}

export function forwardState(message: MessageDetail, keepOriginal = false): ComposeState {
  const date = new Date(message.received_at).toLocaleString();
  const header = `---------- Forwarded message ----------\nFrom: ${message.sender}\nDate: ${date}\nSubject: ${message.subject}\n\n`;
  return {
    to: '',
    cc: '',
    bcc: '',
    subject: message.subject.startsWith('Fwd:') ? message.subject : `Fwd: ${message.subject}`,
    forwardMessageId: keepOriginal ? message.id : undefined,
    quoteHtml: `<p><br></p><p>${header.replace(/\n/g, '<br>')}</p>${message.body_html || `<p>${message.body_text}</p>`}`,
  };
}

export function draftState(message: MessageDetail): ComposeState {
  return {
    to: (message.recipients_to || []).join(', '),
    cc: '',
    bcc: '',
    subject: message.subject || '',
    draftId: message.id,
    bodyHtml: message.body_html || '',
    bodyText: message.body_text || '',
  };
}
