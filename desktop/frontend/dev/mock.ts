import type { Plugin } from 'vite';
import { attachments, contacts, credentials, messages, pipelines, pipelineTest, quarantine, scheduled, tlsReports, vacation } from './fixtures';

/** The words and filters of a search, close enough to the server's for trying the screen. */
function matches(message: typeof messages[number], query: string): boolean {
  return [...query.matchAll(/(\w+):(?:"([^"]+)"|(\S+))|(\S+)/g)].every(([, operator, quoted, plain, word]) => {
    const value = (quoted ?? plain ?? word ?? '').toLowerCase();
    if (operator === 'has') return message.has_attachments;
    if (operator === 'is') return !message.is_read;
    if (operator === 'from') return `${message.sender} ${message.sender_name}`.toLowerCase().includes(value);
    if (operator === 'after') return message.received_at >= value;
    return `${message.subject} ${message.body_text}`.toLowerCase().includes(value);
  });
}

export function devMock(): Plugin {
  return {
    name: 'desktop-development-fixtures', apply: 'serve',
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const url = new URL(request.url ?? '/', 'http://localhost');
        url.pathname = url.pathname.replace(/^\/__desktop_mock(?=\/api\/)/, '');
        if (!url.pathname.startsWith('/api/')) return next();
        const route = url.pathname.slice('/api/v1'.length);
        let body = '';
        for await (const chunk of request) body += chunk;
        const input = body ? JSON.parse(body) : {};
        let result: unknown = { data: {} };
        if (route.endsWith('/events')) { response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.write(': fixture stream\n\n'); return; }
        if (route === '/accounts') result = { data: [{ id: 1, address: 'sam@oakyard.example', display_name: 'Sam Harper', is_primary: true }] };
        else if (route.endsWith('/folders')) result = { data: ['INBOX', 'Sent', 'Drafts', 'Archive', 'Trash', 'Workshop'].map(name => ({ name, total: messages.filter(message => message.folder === name).length, unread: messages.filter(message => message.folder === name && !message.is_read).length })) };
        else if (route.endsWith('/quota')) result = { data: { quota_bytes: 1073741824, quota_used_bytes: 12000000, message_count: messages.length, percent_used: 1.1 } };
        else if (route.endsWith('/search')) result = { data: messages.filter(message => (!url.searchParams.get('folder') || message.folder === url.searchParams.get('folder')) && matches(message, url.searchParams.get('q') ?? '')) };
        else if (/\/folders\/.+\/messages$/.test(route)) {
          const folder = decodeURIComponent(route.split('/folders/')[1].split('/messages')[0]);
          const start = Number(url.searchParams.get('cursor') ?? 0);
          const folderMessages = messages.filter(message => message.folder === folder);
          result = { data: folderMessages.slice(start, start + 50), pagination: { cursor: String(start + 50), has_more: start + 50 < folderMessages.length, total: folderMessages.length } };
        } else if (/\/threads\/[^/]+$/.test(route)) result = { data: messages.filter(message => message.thread_id === decodeURIComponent(route.split('/threads/')[1])) };
        else if (route.endsWith('/attachments')) result = { data: attachments.get(Number(route.split('/')[2])) ?? [] };
        else if (route.startsWith('/attachments/')) { response.setHeader('Content-Type', 'text/plain'); response.end('Welcome to REST Mail!\n'); return; }
        else if (route.endsWith('/contacts/suggest')) result = { data: contacts.filter(contact => `${contact.name} ${contact.email}`.toLowerCase().includes((url.searchParams.get('q') ?? '').toLowerCase())) };
        else if (route === '/messages/send' || route.endsWith('/send') || route.endsWith('/forward')) result = { data: { id: 99 } };
        else if (route === '/messages/draft' || route.startsWith('/messages/draft/')) {
          const id = Number(route.split('/').pop()) || 99;
          let draft = messages.find(message => message.id === id);
          if (!draft) { draft = { ...messages[0], id, folder: 'Drafts', is_draft: true }; messages.push(draft); }
          Object.assign(draft, input); result = { data: draft };
        } else if (/^\/messages\/\d+$/.test(route)) {
          const message = messages.find(item => item.id === Number(route.split('/').pop()));
          if (request.method === 'PATCH') Object.assign(message ?? {}, input);
          if (request.method === 'DELETE' && message) message.folder = 'Trash';
          result = { data: message };
        } else if (/\/threads\/[^/]+\/due$/.test(route)) {
          const thread = decodeURIComponent(route.split('/threads/')[1].split('/')[0]);
          messages.filter(message => message.thread_id === thread).forEach(message => { message.due = input.due ?? null; message.due_source = input.due ? 'user' : null; });
          result = { data: { thread_id: thread, due: input.due ?? null, due_source: input.due ? 'user' : null } };
        } else if (route.endsWith('/threads')) result = { data: messages.filter(message => message.awaiting_since).map(message => ({ thread_id: message.thread_id, awaiting_since: message.awaiting_since, last_message: message })), pagination: { has_more: false } };
        else if (route.endsWith('/quarantine')) result = { data: quarantine };
        else if (route.endsWith('/scheduled')) result = { data: scheduled };
        else if (route.endsWith('/vacation')) result = { data: vacation };
        else if (route.startsWith('/admin/tls-reports')) result = { data: tlsReports, pagination: { total: tlsReports.length, has_more: false } };
        else if (route === '/admin/pipelines') result = { data: pipelines };
        else if (route === '/admin/pipelines/test') result = { data: pipelineTest };
        else if (route.endsWith('/credentials')) result = { data: credentials };
        else if (route.endsWith('/quiet-hours')) result = { data: { enabled: true, start: '20:00', end: '07:00', time_zone: 'Europe/Berlin' } };
        else if (route.endsWith('/contact-reply-time')) result = { data: { enabled: true } };
        else if (route.endsWith('/recipients')) result = { data: { recipients: [] } };
        else if (route.endsWith('/seal')) result = { data: { state: 'intact', sealed_hash: '4f2c91a7d05be2388a7743' } };
        else if (route.endsWith('/time-zone')) result = { data: { time_zone: 'Europe/Berlin' } };
        response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(result));
      });
    },
  };
}
