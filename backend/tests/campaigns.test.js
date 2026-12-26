// contacts, STOP/START, template sync, campaigns, receipts.
const { finish } = require('./isolate');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const Module = require('module');
const { createFakeSupabase } = require('./fakeSupabase');

const backend = path.join(__dirname, '..');
const PORT = 3994;
const BASE = `http://127.0.0.1:${PORT}`;
const APP_SECRET = 'phase5-app-secret';
const GOOD_TOKEN = 'EAAG-phase5-token-0123456789abcdef';
const PHONE_ID = '5550005555';
const WABA = '1029384756';
const UNDELIVERABLE = '447700900123'; // Meta refuses: 131026

// ---------------- fake Graph API ----------------
const texts = [];     // normal replies
const templates = []; // template sends
let outCounter = 0;
const TEMPLATE_PAGES = [
  [{ id: 't1', name: 'summer_sale', language: 'en', status: 'APPROVED', category: 'MARKETING',
     components: [{ type: 'HEADER', format: 'TEXT', text: 'Sale' }, { type: 'BODY', text: 'Hi {{1}}, get {{2}} off everything today!' }] },
   { id: 't2', name: 'order_update', language: 'en', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Your order {{1}} shipped' }] }],
  [{ id: 't3', name: 'new_promo', language: 'en', status: 'PENDING', category: 'MARKETING', components: [{ type: 'BODY', text: 'Soon' }] },
   { id: 't4', name: 'paused_promo', language: 'en_US', status: 'APPROVED', category: 'MARKETING', components: [{ type: 'BODY', text: 'Flash sale!' }] }],
];
const graph = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const json = body ? JSON.parse(body) : null;
    const send = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.headers.authorization !== `Bearer ${GOOD_TOKEN}`) return send(401, { error: { message: 'bad token', code: 190 } });
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname.endsWith('/message_templates')) {
      const page = url.searchParams.get('after') === 'CUR1' ? 1 : 0;
      return send(200, { data: TEMPLATE_PAGES[page], paging: page === 0 ? { cursors: { after: 'CUR1' }, next: 'https://graph/next' } : { cursors: { after: 'END' } } });
    }
    if (req.method === 'GET') return send(200, { display_phone_number: '+1 555-0555', verified_name: 'Brand A' });
    if (json.status === 'read') return send(200, { success: true });
    if (json.type === 'template') {
      if (json.template.name === 'paused_promo') return send(400, { error: { message: 'Template paused', code: 132015 } });
      if (json.to === UNDELIVERABLE) return send(400, { error: { message: 'Message undeliverable', code: 131026 } });
      const id = `wamid.TPL${++outCounter}`;
      templates.push({ to: json.to, id, template: json.template });
      return send(200, { messages: [{ id }] });
    }
    texts.push({ to: json.to, text: json.text.body });
    return send(200, { messages: [{ id: `wamid.TXT${++outCounter}` }] });
  });
});

let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  -> ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
  if (!cond) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  await new Promise((r) => graph.listen(0, '127.0.0.1', r));
  Object.assign(process.env, {
    PORT: String(PORT),
    JWT_SECRET: 'jwt-phase5-secret-'.padEnd(48, 'p'),
    SUPABASE_URL: 'http://unused', SUPABASE_ANON_KEY: 'unused',
    WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: 'v',
    TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    WHATSAPP_GRAPH_BASE_URL: `http://127.0.0.1:${graph.address().port}`,
    FRONTEND_URL: 'http://localhost:3000',
  });
  const fake = createFakeSupabase(['001_initial_schema.sql', '002_whatsapp_cloud_api.sql', '003_structured_bot.sql', '004_tickets.sql', '005_campaigns.sql', '006_webhooks.sql']
    .map((f) => path.join(backend, 'migrations', f)));
  await fake.ready;
  const stub = (rel, exportsObj) => {
    const file = require.resolve(path.join(backend, rel));
    const m = new Module(file); m.filename = file; m.loaded = true; m.exports = exportsObj;
    require.cache[file] = m;
  };
  stub('config/supabase.js', fake.client);
  const botCalls = [];
  stub('services/botService.js', { generateReply: async ({ body }) => { botCalls.push(body); return { text: `Bot: ${body}`, intent: 'other', sentiment: 'neutral' }; } });

  require(path.join(backend, 'server.js'));
  for (let i = 0; i < 100; i++) { try { await fetch(`${BASE}/health`); break; } catch { await sleep(100); } }

  const jwt = require('jsonwebtoken');
  const tokenFor = (email) => jwt.sign({ sub: '1', email, role: 'owner' }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  const A = 'brand-a@example.com', B = 'brand-b@example.com';
  const q = async (sql, params = []) => (await fake.db.query(sql, params)).rows;
  const api = async (method, url, { token = tokenFor(A), body, form } = {}) => {
    const headers = { Authorization: `Bearer ${token}` };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(BASE + url, { method, headers, body: form || (body ? JSON.stringify(body) : undefined) });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const webhook = async (value) => {
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: PHONE_ID }, ...value } }] }] });
    const sig = 'sha256=' + crypto.createHmac('sha256', APP_SECRET).update(raw).digest('hex');
    await fetch(`${BASE}/api/webhook/whatsapp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig }, body: raw });
  };
  let n = 0;
  const say = async (from, text, name = 'Cust') => {
    const before = texts.length;
    await webhook({ contacts: [{ wa_id: from, profile: { name } }], messages: [{ from, id: `wamid.IN5${++n}`, type: 'text', text: { body: text } }] });
    for (let i = 0; i < 100 && texts.length === before; i++) await sleep(30);
    await sleep(80);
    return texts.slice(before).map((t) => t.text).join('\n');
  };
  const receipt = (id, status, errors) => webhook({ statuses: [{ id, status, timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: '1', ...(errors ? { errors } : {}) }] });
  const contact = async (tenant, phone) => (await q(`SELECT * FROM contacts WHERE user_uuid=$1 AND phone=$2`, [tenant, phone]))[0];
  const waitCampaign = async (id, status = 'completed') => {
    for (let i = 0; i < 200; i++) {
      const c = (await q(`SELECT status FROM campaigns WHERE id=$1`, [id]))[0];
      if (c?.status === status) return true;
      await sleep(50);
    }
    return false;
  };

  try {
    let r = await api('PUT', `/api/whatsapp/${A}/cloud`, { body: { phone_number_id: PHONE_ID, waba_id: WABA, access_token: GOOD_TOKEN } });
    check('brand A number connected with its Business Account ID', r.status === 200, r.json);

    // ---------- contacts from WhatsApp, STOP / START ----------
    const C1 = '923001000001', C2 = '923001000002', C3 = '923001000003';
    await say(C1, 'hi', 'Ayesha');
    await say(C2, 'hello', 'Bilal');
    await say(C3, 'salam', 'Sana');
    let c1 = await contact(A, C1);
    check('customers who message become subscribed contacts, with name and last seen', c1 && c1.opted_in && c1.name === 'Ayesha' && c1.source === 'whatsapp' && c1.last_seen_at, c1);

    const botBefore = botCalls.length;
    let reply = await say(C2, 'STOP');
    const c2 = await contact(A, C2);
    check('STOP: unsubscribed, confirmation sent, bot not asked', c2.opted_out_at && !c2.opted_in && /unsubscribed/.test(reply) && botCalls.length === botBefore, { c2, reply });
    reply = await say(C1, 'stop sending me the wrong size');
    check('a sentence containing "stop" is a normal message for the bot', /^Bot:/.test(reply) && !(await contact(A, C1)).opted_out_at, reply);
    await say(C3, 'stop');
    reply = await say(C3, 'START');
    const c3 = await contact(A, C3);
    check('START subscribes again', c3.opted_in && !c3.opted_out_at && /subscribed again/.test(reply), c3);

    // STOP works while a person has taken over the chat
    await fake.db.query(`UPDATE chatbot_conversations SET bot_paused=true WHERE contact_phone=$1`, [C3]);
    reply = await say(C3, 'Unsubscribe');
    check('STOP is answered even while the bot is paused', /unsubscribed/.test(reply) && (await contact(A, C3)).opted_out_at, reply);
    reply = await say(C3, 'START');
    await fake.db.query(`UPDATE chatbot_conversations SET bot_paused=false WHERE contact_phone=$1`, [C3]);

    // ---------- import ----------
    const csv = 'Name,Phone,Tags\nZara,0300-1112223,"vip;lahore"\nOmar,+44 7700 900123,vip\nBad,123,\nZara again,03001112223,\nKaren,(0321) 555 6666,karachi\nBilal,923001000002,vip\n';
    const form = new FormData();
    form.append('file', new Blob([csv], { type: 'text/csv' }), 'customers.csv');
    form.append('consent', 'true');
    form.append('tags', 'Winter List');
    r = await api('POST', `/api/contacts/${A}/import`, { form });
    check('import: 3 added, 1 existing updated, 1 invalid, 1 duplicate; STOP kept',
      r.status === 200 && r.json.data.added === 3 && r.json.data.updated === 1 && r.json.data.invalid === 1 && r.json.data.duplicates === 1 &&
      r.json.data.opted_out_kept === 1 && r.json.data.invalid_examples[0] === '123', r.json);
    const zara = await contact(A, '923001112223');
    check('local numbers get the country code; tags cleaned and merged; consent recorded',
      zara && zara.name === 'Zara' && zara.opted_in && JSON.stringify(zara.tags) === JSON.stringify(['vip', 'lahore', 'winter list']) && zara.source === 'import' &&
      (await contact(A, '923215556666')) && (await contact(A, UNDELIVERABLE)), zara);
    check('importing does not re-subscribe someone who replied STOP', (await contact(A, C2)).opted_out_at && !(await contact(A, C2)).opted_in);

    const form2 = new FormData();
    form2.append('file', new Blob(['phone,name\n923009990000,No Consent\n'], { type: 'text/csv' }), 'more.csv');
    r = await api('POST', `/api/contacts/${A}/import`, { form: form2 });
    check('import without the consent box: stored but not subscribed', r.status === 200 && !(await contact(A, '923009990000')).opted_in);
    const form3 = new FormData();
    form3.append('file', new Blob(['x'], { type: 'application/pdf' }), 'x.pdf');
    check('non-CSV/JSON import refused', (await api('POST', `/api/contacts/${A}/import`, { form: form3 })).status === 400);

    r = await api('GET', `/api/contacts/${A}?filter=subscribed`);
    check('contacts list: counts and tags', r.status === 200 && r.json.counts.all === 7 && r.json.counts.subscribed === 5 &&
      r.json.counts.unsubscribed === 1 && r.json.counts.no_consent === 1 && r.json.tags.includes('vip'), r.json.counts);
    r = await api('GET', `/api/contacts/${A}?search=zara`);
    check('contacts search by name', r.json.data.length === 1 && r.json.data[0].phone === '923001112223', r.json.data);
    r = await api('POST', `/api/contacts/${A}/${C2}/subscription`, { body: { subscribed: true } });
    check("brand can't re-subscribe a customer who replied STOP", r.status === 409, r.json);
    r = await api('POST', `/api/contacts/${A}/923215556666/subscription`, { body: { subscribed: false } });
    check('brand can unsubscribe a contact', r.status === 200 && (await contact(A, '923215556666')).opted_out_at, r.json);
    check("brand B can't see brand A's contacts", (await api('GET', `/api/contacts/${A}`, { token: tokenFor(B) })).status === 403);

    // ---------- templates ----------
    r = await api('POST', `/api/templates/${A}/sync`);
    check('template sync follows paging and stores status, category, body and placeholders',
      r.status === 200 && r.json.data.length === 4 &&
      r.json.data.find((t) => t.name === 'summer_sale').param_count === 2 && r.json.data.find((t) => t.name === 'new_promo').status === 'PENDING', r.json);
    r = await api('POST', `/api/templates/${B}/sync`, { token: tokenFor(B) });
    check('sync without a connected Business number: clear 409', r.status === 409 && /Connect your WhatsApp Business number/.test(r.json.message), r.json);

    // ---------- campaign validation ----------
    const base = { name: 'Winter sale', template_name: 'summer_sale', template_language: 'en', body_params: ['{name}', '20%'] };
    for (const [why, body, status, re] of [
      ['utility template', { ...base, template_name: 'order_update', body_params: ['x'] }, 400, /MARKETING/],
      ['pending template', { ...base, template_name: 'new_promo', body_params: [] }, 400, /PENDING/],
      ['wrong number of values', { ...base, body_params: ['x'] }, 400, /needs 2/],
      ['no name', { ...base, name: ' ' }, 400, /name/],
      ['unknown template', { ...base, template_name: 'nope' }, 400, /not found/],
      ['nobody in audience', { ...base, audience: { tags: ['nobody'] } }, 400, /No subscribed contacts/],
    ]) {
      r = await api('POST', `/api/campaigns/${A}`, { body });
      check(`campaign refused: ${why}`, r.status === status && re.test(r.json.message), r.json);
    }
    r = await api('POST', `/api/campaigns/${B}`, { token: tokenFor(B), body: base });
    check('campaigns refused without a Business number (no broadcasting over the QR connection)', r.status === 409 && /QR connection/.test(r.json.message), r.json);

    r = await api('POST', `/api/campaigns/${A}/preview`, { body: { audience: { tags: ['VIP'] } } });
    check('audience preview by tag (case ignored): Zara and Omar, not Bilal (unsubscribed)', r.status === 200 && r.json.data.count === 2, r.json);
    r = await api('POST', `/api/campaigns/${A}/preview`, { body: { audience: { last_seen_days: 7 } } });
    check('audience preview by last seen: only customers who messaged (Ayesha, Sana)', r.json.data.count === 2, r.json);

    // ---------- send a campaign ----------
    r = await api('POST', `/api/campaigns/${A}`, { body: base });
    const camp = r.json?.data;
    // Subscribed: Ayesha, Sana, Zara, Omar (not Karen: unsubscribed by the brand; not Bilal: STOP; not the no-consent import)
    check('campaign created for the 4 subscribed contacts', r.status === 201 && camp.recipient_count === 4, r.json);
    check('campaign finishes', await waitCampaign(camp.id));
    const sentTo = templates.map((t) => t.to).sort();
    check('template sent only to subscribed contacts', JSON.stringify(sentTo) === JSON.stringify([C1, C3, '923001112223'].sort()), sentTo);
    const toAyesha = templates.find((t) => t.to === C1);
    check('template payload: name, language and {name} filled per contact',
      toAyesha.template.name === 'summer_sale' && toAyesha.template.language.code === 'en' &&
      JSON.stringify(toAyesha.template.components) === JSON.stringify([{ type: 'body', parameters: [{ type: 'text', text: 'Ayesha' }, { type: 'text', text: '20%' }] }]), toAyesha);
    const omar = (await q(`SELECT * FROM campaign_recipients WHERE phone=$1`, [UNDELIVERABLE]))[0];
    check("a number Meta refuses is marked failed with Meta's reason; the rest continue", omar.status === 'failed' && /131026/.test(omar.error), omar);

    // ---------- receipts ----------
    const wam = (phone) => templates.find((t) => t.to === phone).id;
    await receipt(wam(C1), 'delivered');
    await receipt(wam(C1), 'read');
    await receipt(wam(C1), 'delivered'); // late, must not go backwards
    await receipt(wam(C3), 'delivered');
    await receipt(wam('923001112223'), 'failed', [{ code: 131050, title: 'User stopped marketing messages' }]);
    await sleep(400);
    r = await api('GET', `/api/campaigns/${A}/${camp.id}`);
    const s = r.json.data.stats;
    check('receipts: 1 read, 2 delivered (incl. read), 2 failed; rates computed',
      s.total === 4 && s.sent === 2 && s.delivered === 2 && s.read === 1 && s.failed === 2 && s.delivery_rate === 100 && s.read_rate === 50 && s.failure_rate === 50, s);
    check('Meta "turned off marketing messages" failure unsubscribes the contact', (await contact(A, '923001112223')).opted_out_at);
    check('campaign detail lists failures with reasons', r.json.data.recent_failures.length === 2 && r.json.data.status === 'completed', r.json.data.recent_failures);
    check('campaign receipts do not touch chat messages', (await q(`SELECT 1 FROM chatbot_messages WHERE external_id LIKE 'wamid.TPL%'`)).length === 0);

    r = await api('GET', `/api/campaigns/${A}`);
    check('campaign list includes stats', r.status === 200 && r.json.data[0].stats.read === 1, r.json);

    // ---------- template problem pauses the campaign ----------
    r = await api('POST', `/api/campaigns/${A}`, { body: { name: 'Flash', template_name: 'paused_promo', template_language: 'en_US', body_params: [] } });
    const flash = r.json.data;
    check('template refused by Meta: campaign paused with a reason', await waitCampaign(flash.id, 'paused') &&
      /template/.test((await q(`SELECT status_reason FROM campaigns WHERE id=$1`, [flash.id]))[0].status_reason), r.json);
    r = await api('POST', `/api/campaigns/${A}/${flash.id}/cancel`);
    const flashRows = await q(`SELECT status FROM campaign_recipients WHERE campaign_id=$1`, [flash.id]);
    check('cancel: remaining recipients skipped', r.status === 200 && r.json.data.status === 'cancelled' && flashRows.filter((x) => x.status === 'queued').length === 0, flashRows);
    r = await api('POST', `/api/campaigns/${A}/${flash.id}/resume`);
    check('a cancelled campaign cannot be resumed', r.status === 409, r.json);
    r = await api('POST', `/api/campaigns/${A}/${flash.id}/explode`);
    check('unknown action refused', r.status === 400, r.json);

    // ---------- consent re-checked at send time; pause / resume ----------
    const held = (await q(`INSERT INTO campaigns (user_uuid, name, template_name, template_language, body_params, status, recipient_count)
      VALUES ($1,'Held','summer_sale','en','["{name}","5%"]','paused',2) RETURNING id`, [A]))[0].id;
    await q(`INSERT INTO campaign_recipients (campaign_id, user_uuid, phone, name) VALUES ($1,$2,$3,'Ayesha'), ($1,$2,$4,'Sana')`, [held, A, C1, C3]);
    await say(C3, 'STOP');
    const before = templates.length;
    r = await api('POST', `/api/campaigns/${A}/${held}/resume`);
    check('resume works', r.status === 200 && r.json.data.status === 'sending', r.json);
    await waitCampaign(held);
    const heldRows = Object.fromEntries((await q(`SELECT phone, status, error FROM campaign_recipients WHERE campaign_id=$1`, [held])).map((x) => [x.phone, x.status]));
    check('someone who replied STOP after the campaign was created is skipped', heldRows[C3] === 'skipped' && heldRows[C1] === 'sent' && templates.length === before + 1, heldRows);
    const sana = templates.slice(before).find((t) => t.to === C3);
    check('...and nothing was sent to them', !sana);

    // ---------- restart recovery ----------
    const campaignService = require(path.join(backend, 'services', 'campaignService.js'));
    await q(`UPDATE campaign_recipients SET status='sending' WHERE campaign_id=$1 AND phone=$2`, [held, C1]);
    campaignService.stopWorker();
    await campaignService.startWorker();
    const recovered = (await q(`SELECT status, error FROM campaign_recipients WHERE campaign_id=$1 AND phone=$2`, [held, C1]))[0];
    check('after a restart, messages caught mid-send are marked failed, not resent', recovered.status === 'failed' && /restart/.test(recovered.error), recovered);

    // ---------- a slow database while a campaign is prepared ----------
    const realFrom = fake.client.from;
    let failInsert = false;
    fake.client.from = (table) => {
      const query = realFrom(table);
      if (table === 'campaign_recipients') {
        const insert = query.insert.bind(query);
        query.insert = (rows) => {
          const run = insert(rows).exec.bind(query);
          query.exec = async () => { await sleep(1500); return failInsert ? { data: null, error: { message: 'gone' } } : run(); };
          return query;
        };
      }
      return query;
    };
    const slowBefore = templates.length;
    r = await api('POST', `/api/campaigns/${A}`, { body: { ...base, name: 'Slow' } });
    check('a campaign that takes long to prepare still reaches everyone', r.status === 201 && (await waitCampaign(r.json.data.id)) && templates.length > slowBefore, `${r.status} ${templates.length - slowBefore}`);
    failInsert = true;
    r = await api('POST', `/api/campaigns/${A}`, { body: { ...base, name: 'Broken' } });
    const brokenCampaign = (await q(`SELECT status FROM campaigns WHERE name = 'Broken'`))[0];
    check('one that cannot be prepared is cancelled, not half sent', r.status === 500 && brokenCampaign.status === 'cancelled', `${r.status} ${brokenCampaign?.status}`);
    fake.client.from = realFrom;

    // ---------- a long list ----------
    const LONG = 'long-list@example.com';
    await q(`INSERT INTO contacts (user_uuid, phone, opted_in, opted_out_at) VALUES ($1, '923300000001', false, now())`, [LONG]);
    const form4 = new FormData();
    form4.append('consent', 'true');
    form4.append('file', new Blob(['phone,name\n' + Array.from({ length: 3000 }, (_, i) => `${923300000001 + i},Person ${i}`).join('\n')]), 'long.csv');
    const importStart = Date.now();
    r = await api('POST', `/api/contacts/${LONG}/import`, { token: tokenFor(LONG), form: form4 });
    const longRows = (await q(`SELECT count(*)::int AS n, count(*) FILTER (WHERE opted_in)::int AS on FROM contacts WHERE user_uuid = $1`, [LONG]))[0];
    check('3,000 contacts are imported in seconds, and STOP is kept', r.status === 200 && longRows.n === 3000 && longRows.on === 2999 && Date.now() - importStart < 10000, `${r.status} ${JSON.stringify(longRows)} ${Date.now() - importStart} ms`);

    // ---------- more than Supabase's 1000-row page ----------
    const BIG = 'big-brand@example.com';
    await q(`INSERT INTO contacts (user_uuid, phone, opted_in) SELECT $1, (923100000000 + g)::text, true FROM generate_series(1, 1205) g`, [BIG]);
    r = await api('POST', `/api/campaigns/${BIG}/preview`, { token: tokenFor(BIG), body: { audience: {} } });
    check('audience of 1,205 contacts is counted in full (not cut at 1,000)', r.json.data.count === 1205, r.json);
    r = await api('GET', `/api/contacts/${BIG}`, { token: tokenFor(BIG) });
    check('contacts page counts all 1,205', r.json.counts.all === 1205 && r.json.total === 1205, r.json.counts);
    const bigCamp = (await q(`INSERT INTO campaigns (user_uuid, name, template_name, template_language, status, recipient_count)
      VALUES ($1,'Big','summer_sale','en','paused',1500) RETURNING id`, [BIG]))[0].id;
    await q(`INSERT INTO campaign_recipients (campaign_id, user_uuid, phone, status)
      SELECT $1, $2, (923200000000 + g)::text, CASE WHEN g <= 1200 THEN 'delivered' ELSE 'failed' END FROM generate_series(1, 1500) g`, [bigCamp, BIG]);
    r = await api('GET', `/api/campaigns/${BIG}/${bigCamp}`, { token: tokenFor(BIG) });
    check('campaign stats count all 1,500 recipients', r.json.data.stats.total === 1500 && r.json.data.stats.delivered === 1200 && r.json.data.stats.failed === 300, r.json.data.stats);

    check("brand B can't open brand A's campaign", (await api('GET', `/api/campaigns/${B}/${camp.id}`, { token: tokenFor(B) })).status === 404);
    // The owner cancels while the worker is busy with the same campaign
    const racing = (await q(`INSERT INTO campaigns (user_uuid, name, template_name, template_language, status, recipient_count)
      VALUES ($1,'Racing','summer_sale','en','sending',0) RETURNING id`, [A]))[0].id;
    const { from } = fake.client;
    let late;
    fake.client.from = function (table) {
      if (table === 'campaign_recipients') late ??= q(`UPDATE campaigns SET status='cancelled' WHERE id=$1`, [racing]);
      return from.call(this, table);
    };
    await campaignService.tick();
    fake.client.from = from;
    check('a campaign cancelled during a round stays cancelled', late && (await q('SELECT status FROM campaigns WHERE id=$1', [racing]))[0].status === 'cancelled');

    check('names and values fit what WhatsApp accepts', campaignService.fillParams(['Hi {name}!'], { name: 'Ca$$h\n $& Co' })[0] === 'Hi Ca$$h $& Co!', campaignService.fillParams(['Hi {name}!'], { name: 'Ca$$h\n $& Co' }));
    check('fillParams uses "there" when the name is unknown', campaignService.fillParams(['Hi {name}!'], { name: null })[0] === 'Hi there!');
  } catch (e) {
    console.error(e);
    failures++;
  }

  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
  finish(failures);
})();
