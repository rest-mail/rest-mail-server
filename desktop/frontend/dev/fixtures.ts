/** Invented mail for `DESKTOP_MOCK=1`. Nothing here reaches a production build. */

// MOCK_NOW fixes the clock, so that pictures of the screens can be compared.
const clock = typeof process === 'undefined' ? undefined : process.env.MOCK_NOW;
const now = clock ? new Date(clock) : new Date();
const minutes = (count: number) => new Date(now.getTime() - count * 60_000).toISOString();
/** A local wall time some days away; a negative number is in the past. */
const day = (days: number, time = '12:00') => { const [hour, minute] = time.split(':').map(Number); return new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour, minute).toISOString(); };
const dateOnly = (days: number) => { const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 12); return date.toISOString().slice(0, 10); };

const domainOf = (address: string) => address.split('@')[1];
const checked = (address: string) => [
  { method: 'spf', result: 'pass', property: 'smtp.mailfrom', domain: domainOf(address) },
  { method: 'dkim', result: 'pass', property: 'header.d', domain: domainOf(address) },
  { method: 'dmarc', result: 'pass', property: 'header.from', domain: domainOf(address) },
];
const failed = (address: string) => [
  { method: 'spf', result: 'fail', property: 'smtp.mailfrom', domain: domainOf(address) },
  { method: 'dkim', result: 'none' },
  { method: 'dmarc', result: 'fail', property: 'header.from', domain: domainOf(address) },
];

interface Seed { name: string; from: string; subject: string; body: string[]; at: string; unread?: boolean; files?: { filename: string; content_type: string; size_bytes: number }[]; kind?: string; thread?: string; folder?: string; to?: string[]; html?: string; due?: string; dueSource?: string; waiting?: string; forged?: boolean; flagged?: boolean; draft?: boolean }
const pdf = (filename: string, size: number) => [{ filename, content_type: 'application/pdf', size_bytes: size }];
const me = 'sam@oakyard.example';

const seeds: Seed[] = [
  { name: 'Priya Nair', from: 'priya@nairsurveys.example', subject: 'Roof survey: Thursday or Friday?', thread: 'roof', at: minutes(12), unread: true, due: day(6, '17:00'), dueSource: 'parsed', body: ['Hi Sam,', 'The surveyor can do Thursday at 10:00 or Friday after 14:00. He needs to get into the loft, so the hatch has to be clear either way.', 'Can you tell me which one by Wednesday? After that he is away until the new year.', 'Thanks, Priya'] },
  { name: 'Jonas Weber', from: 'jonas@weberholz.example', subject: 'Quote for the oak stairs', thread: 'stairs', at: minutes(38), unread: true, files: pdf('Quote 1182.pdf', 245_760), body: ['Hello Sam,', 'Here is the quote with the thicker treads you wanted. The price holds until the end of January.', 'We can start cutting the week of the 18th if you say yes before Christmas.', 'Jonas'] },
  { name: 'Marta Silva', from: 'marta@silvastudio.example', subject: 'Re: Lisbon dates', thread: 'lisbon', at: minutes(55), unread: true, body: ['Any weekend in March works except the 20th. My sister is visiting then.', 'Shall I hold the small flat for you or the one by the river?'] },
  { name: 'Northlight Print', from: 'hello@northlight.example', subject: 'Your proof is ready', thread: 'proof', at: minutes(90), unread: true, files: pdf('Proof v2.pdf', 8_493_465), due: day(1, '12:00'), dueSource: 'user', body: ['Your second proof is ready.', 'Please check page 4. The grey came out darker than on your sample, and we can lift it before printing.', 'We print as soon as you approve.'] },
  { name: 'Deniz Kaya', from: 'deniz@oakyard.example', subject: 'Keys for unit 6', at: minutes(124), body: ['I left them with the café downstairs, ask for Ines. They close at 17:00 today.', 'The alarm code is the same as before.'] },
  { name: 'Ola Berg', from: 'ola@berg.example', subject: 'Photos from Saturday', at: day(-1, '18:31'), files: [{ filename: 'Saturday.zip', content_type: 'application/zip', size_bytes: 65_011_712 }], flagged: true, body: ['All forty of them. The one with the dog is the best.', 'Can you send me yours too?'] },
  { name: 'Payment Team', from: 'billing@pay-desk.example', subject: 'Invoice overdue', at: day(-1, '16:04'), forged: true, body: ['Your account has one unpaid invoice. Open the attached form to settle it today.'] },
  { name: 'Ines Duarte', from: 'ines@duarte.example', subject: 'Re: Invoice 0231', at: day(-1, '15:40'), body: ['Thanks, I will pass it to accounts and come back to you.'] },
  { name: 'City Water', from: 'bills@citywater.example', subject: 'Your December bill', at: day(-1, '11:15'), kind: 'receipt', body: ['Your bill is ready. We collect it on 14 December.'] },
  { name: 'Field Notes Weekly', from: 'letters@fieldnotes.example', subject: 'Five small boats under sail', at: day(-1, '07:00'), kind: 'newsletter', body: [''], html: '<h1>Five small boats under sail</h1><p>This week: a dinghy built from one sheet of plywood, and the couple who sailed it to the islands.</p><p><a href="https://fieldnotes.example/boats">Read the whole letter</a></p><img src="https://example.invalid/tracking.png" alt="Remote image blocked"><script>window.__mailScriptRan = true</script>' },
  { name: 'Parcel Desk', from: 'notice@parceldesk.example', subject: 'Your parcel is at the locker', at: day(-4, '09:12'), kind: 'notification', body: ['Collect it before Friday with the code in the app.'] },
  { name: 'Timber Trade', from: 'news@timbertrade.example', subject: 'Oak prices this month', at: day(-5, '08:30'), kind: 'newsletter', body: ['Dry boards are up slightly, green oak is flat.'] },
  { name: 'Marta Silva', from: 'marta@silvastudio.example', subject: 'Lisbon dates', thread: 'lisbon', at: day(-6, '13:20'), body: ['Are you still thinking about spring?'] },
  { name: 'Northlight Print', from: 'hello@northlight.example', subject: 'First proof', thread: 'proof', at: day(-9, '10:05'), files: pdf('Proof v1.pdf', 8_283_750), body: ['Here is the first proof of the catalogue.'] },
  { name: 'Sam Harper', from: me, to: ['priya@nairsurveys.example'], subject: 'Roof survey', thread: 'roof', folder: 'Sent', at: day(-3, '16:20'), body: ['Hi Priya, can your surveyor look at the roof before the holidays? The north side drips again.'] },
  { name: 'Sam Harper', from: me, to: ['hello@northlight.example'], subject: 'Re: First proof', thread: 'proof', folder: 'Sent', at: day(-8, '09:15'), body: ['The proof looks good. Can page 4 be a little lighter?'] },
  { name: 'Sam Harper', from: me, to: ['planning@harbourcouncil.example'], subject: 'Planning question, yard gate', thread: 'gate', folder: 'Sent', at: day(-9, '10:00'), waiting: day(-9, '10:00'), body: ['Do we need a permit to widen the yard gate by 40 cm?'] },
  { name: 'Sam Harper', from: me, to: ['accounts@duarte.example'], subject: 'Invoice 0231', thread: 'invoice', folder: 'Sent', at: day(-2, '14:00'), waiting: day(-2, '14:00'), body: ['Here is the invoice for November. Can you tell me when it is paid?'] },
  { name: 'Sam Harper', from: me, to: ['ola@berg.example'], subject: 'Re: Photos from Saturday', thread: 'photos', folder: 'Sent', at: minutes(300), waiting: minutes(300), body: ['Mine are on the way. Which ones do you want printed?'] },
  { name: 'Sam Harper', from: me, to: ['jonas@weberholz.example'], subject: 'Re: Quote for the oak stairs', folder: 'Drafts', at: minutes(20), draft: true, body: ['Thank you, the thicker treads look right.'] },
  { name: 'Deniz Kaya', from: 'deniz@oakyard.example', subject: 'Fireproof doors for unit 6', folder: 'Archive', at: day(-62, '11:00'), body: ['The fireproof doors come on Monday, somebody must open the yard.'] },
  { name: 'Jonas Weber', from: 'jonas@weberholz.example', subject: 'Rainproof oil for the deck', folder: 'Workshop', at: day(-108, '09:40'), body: ['This one is rainproof after two coats.'] },
];

let file = 0;
export const attachments = new Map<number, { id: number; filename: string; content_type: string; size_bytes: number }[]>();
export const messages = seeds.map((seed, index) => {
  const id = index + 1;
  if (seed.files) attachments.set(id, seed.files.map(entry => ({ id: ++file, ...entry })));
  return {
    id, mailbox_id: 1, thread_id: seed.thread ?? `thread-${id}`, class: seed.kind ?? 'person', folder: seed.folder ?? 'INBOX', message_id: `<fixture-${id}@oakyard.example>`,
    sender: seed.from, sender_name: seed.name, recipients_to: seed.to ?? [me], subject: seed.subject, size_bytes: 2048, has_attachments: !!seed.files,
    is_read: !seed.unread, is_flagged: !!seed.flagged, is_starred: false, is_draft: !!seed.draft, received_at: seed.at,
    due: seed.due ?? null, due_source: seed.dueSource ?? null, snoozed_until: null as string | null, awaiting_since: seed.waiting ?? null,
    body_text: seed.html ? '' : seed.body.join('\n\n'), body_html: seed.html ?? '', auth_results: seed.forged ? failed(seed.from) : checked(seed.from),
    headers: { From: seed.from, Subject: seed.subject }, in_reply_to: '', references: '',
  };
});

export const contacts = [['Jonas Weber', 'jonas@weberholz.example', 10_800], ['Priya Nair', 'priya@nairsurveys.example', 7_200], ['Harbour Council', 'planning@harbourcouncil.example', 345_600], ['Duarte accounts', 'accounts@duarte.example', 259_200], ['Ola Berg', 'ola@berg.example', 86_400], ['Marta Silva', 'marta@silvastudio.example', 5_400]]
  .map(([name, email, seconds], index) => ({ id: index + 1, name, email, usual_reply_seconds: seconds }));

export const quarantine = [
  { id: 1, mailbox_id: 1, sender: 'billing@pay-desk.example', subject: 'Invoice overdue, act today', body_preview: 'Your account has one unpaid invoice. Open the attached form to settle it today.', quarantine_reason: 'dmarc_fail', received_at: day(-1, '16:04'), spam_score: 6.2 },
  { id: 2, mailbox_id: 1, sender: 'win@lucky-draw.example', subject: 'You have been selected', body_preview: 'Claim your voucher before midnight.', quarantine_reason: 'spam', received_at: day(-2, '22:30'), spam_score: 11.8 },
  { id: 3, mailbox_id: 1, sender: 'scans@oakyard.example', subject: 'Scan from office printer', body_preview: 'Document attached: scan_0041.zip', quarantine_reason: 'virus', received_at: day(-3, '10:12'), spam_score: 3.1 },
];
export const scheduled = [
  { id: 71, status: 'pending', scheduled_at: day(1, '09:00'), subject: 'Re: Your proof is ready', from: me, to: ['hello@northlight.example'], cancellable: true },
  { id: 72, status: 'pending', scheduled_at: day(4, '08:30'), subject: 'Yard closed over the holidays', from: me, to: ['team@oakyard.example', 'ola@berg.example'], cancellable: true },
  { id: 73, status: 'held', scheduled_at: day(-1, '17:00'), subject: 'Invoice 0240', from: me, to: ['accounts@duarte.example'], cancellable: true, last_error: 'mailbox full' },
];
export const vacation = { enabled: true, subject: 'Away until 4 January', body: 'Hello, I am away until 4 January and read mail again then. For the yard, write to deniz@oakyard.example.', start_date: day(17, '00:00'), end_date: day(30, '00:00') };
export const tlsReports = [['Google', 'sts', 1840, 0, -1], ['Microsoft', 'sts', 912, 0, -1], ['Posteo', 'tlsa', 77, 0, -1], ['Yahoo', 'sts', 304, 6, -2], ['Google', 'sts', 1702, 0, -2], ['Microsoft', 'sts', 880, 0, -2]].map(([org, policy, good, bad, at], index) => ({
  id: index + 1, domain_id: 1, reporting_org: org, policy_type: policy, policy_domain: 'oakyard.example', start_date: `${dateOnly(Number(at))}T00:00:00Z`, end_date: `${dateOnly(Number(at))}T23:59:59Z`, total_successful: good, total_failure: bad, received_at: `${dateOnly(Number(at) + 1)}T04:10:00Z`,
}));
export const pipelines = [
  { id: 1, domain_id: 1, direction: 'inbound', active: true, filters: ['size_check', 'spf_check', 'dkim_verify', 'dmarc_check', 'header_validate', 'rate_limit', 'sieve'].map((name, index) => ({ name, enabled: index !== 5 })) },
  { id: 2, domain_id: 1, direction: 'outbound', active: true, filters: ['sender_verify', 'dkim_sign', 'rate_limit'].map(name => ({ name, enabled: true })) },
  { id: 3, domain_id: 2, direction: 'inbound', active: false, filters: ['spf_check'].map(name => ({ name, enabled: true })) },
];
export const pipelineTest = { action: 'quarantine', logs: [
  { filter: 'size_check', action: 'continue', message: '1 KB, under the 25 MB limit', duration_ms: 0 },
  { filter: 'spf_check', action: 'continue', message: 'pass for example.com', duration_ms: 12 },
  { filter: 'dkim_verify', action: 'continue', message: 'no signature', duration_ms: 3 },
  { filter: 'dmarc_check', action: 'quarantine', message: 'policy quarantine, no aligned pass', duration_ms: 9 },
] };
export const credentials = [{ id: 1, name: 'Phone', created_at: day(-62, '08:00'), last_used_at: minutes(90), scopes: [] }, { id: 2, name: 'Office printer', created_at: day(-118, '08:00'), last_used_at: day(-3, '10:12'), scopes: [] }];
export const thunderbirdCatalog = { scanning: false, running: false, profiles: [{ id: 'p', name: 'default-release', folders: ([[me, 'Inbox', 'INBOX', 612e6, 8412], [me, 'Sent', 'Sent', 204e6, 3120], [me, 'Archives/2025', 'Archive', 1.4e9, 15230], [me, 'Workshop', 'Workshop', 88e6, 640], ['Local Folders', 'Old yard', 'Old yard', 310e6, 4021], ['Local Folders', 'Receipts', 'Receipts', 42e6, 388]] as const).map(([account, name, destination, bytes, count], index) => ({ id: `f${index}`, account, name, destination, bytes, messages: count, expunged: 0 })) }] };
