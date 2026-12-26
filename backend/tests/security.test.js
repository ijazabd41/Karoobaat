// Limits, checks and answers that keep strangers and floods out.
const { finish } = require('./isolate');
const path = require('path');
const http = require('http');
const Module = require('module');
const { spawnSync } = require('child_process');
const { createFakeSupabase } = require('./fakeSupabase');

const backend = path.join(__dirname, '..');
const PORT = 3981;
const BASE = `http://127.0.0.1:${PORT}`;

let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  -> ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
  if (!cond) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const settings = { PORT: String(PORT), JWT_SECRET: 'jwt-security-secret-'.padEnd(48, 's'), SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_ANON_KEY: 'unused', TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32), WHATSAPP_GRAPH_BASE_URL: 'http://127.0.0.1:3980' };
  Object.assign(process.env, settings, { FRONTEND_URL: 'http://localhost:3000' });
  const files = require('fs').readdirSync(path.join(backend, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
  const start = createFakeSupabase([]);
  await start.db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;');
  for (const f of files) await start.db.exec(require('fs').readFileSync(path.join(backend, 'migrations', f), 'utf8'));
  const q = async (sql, params = []) => (await start.db.query(sql, params)).rows;

  let broken = false; // the database is away
  const down = new Proxy({}, { get: (t, k) => (k === 'then' ? (ok) => ok({ data: null, error: { message: 'secret-db-detail' } }) : () => down) });
  const client = { from: (t) => (broken ? down : start.client.from(t)), rpc: (...a) => client.rpcImpl(...a), rpcImpl: start.client.rpc, storage: start.client.storage, auth: start.client.auth };
  client.authClient = () => client;
  const stub = (rel, value) => {
    const file = require.resolve(path.join(backend, rel));
    const m = new Module(file); m.filename = file; m.loaded = true; m.exports = value;
    require.cache[file] = m;
  };
  stub('config/supabase.js', client);
  let replies = 0;
  stub('services/botService.js', { generateReply: async () => { replies++; return { text: 'ok', intent: 'other', sentiment: 'neutral' }; } });
  const vectorFor = (text) => Array.from({ length: 384 }, (_, i) => (i === (/refund/i.test(text) ? 1 : /wapas/.test(text) ? 2 : 0) ? 1 : 0));
  const embed = require('../services/embeddingService');
  embed.generateEmbeddings = async (chunks) => chunks.map(vectorFor);
  embed.generateQueryEmbedding = async (text) => vectorFor(text);

  require('../server.js');
  for (let i = 0; i < 100; i++) { try { await fetch(`${BASE}/health`); break; } catch { await sleep(100); } }

  const token = require('../config/auth').signToken({ id: 1, email: 'owner@example.com', role: 'owner' });
  const api = async (method, url, { body, raw, form, auth = true } = {}) => {
    const res = await fetch(BASE + url, {
      method,
      headers: { ...(auth ? { Authorization: `Bearer ${token}` } : {}), ...(body || raw ? { 'Content-Type': 'application/json' } : {}) },
      body: form || raw || (body ? JSON.stringify(body) : undefined)
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, text, json, headers: res.headers };
  };

  // ---------- answers ----------
  let r = await api('GET', '/health');
  check('safety headers on every answer, and nothing about the server', r.headers.get('x-frame-options') === 'DENY' && r.headers.get('x-content-type-options') === 'nosniff' && !r.headers.get('x-powered-by'));
  r = await api('GET', '/api/nope');
  check('an unknown address answers in JSON', r.status === 404 && r.json?.success === false, r.text);
  r = await api('POST', '/api/login', { raw: '{"email": ' });
  check('a broken body answers 400 without inner details', r.status === 400 && r.json && !/node_modules|SyntaxError/.test(r.text), r.text);

  // ---------- sign-up and login ----------
  const person = { name: 'Test Person', email: 'owner@example.com', password: 'a-good-password', confirmPassword: 'a-good-password', userType: 'Business Owner', accountType: 'Free', agreeToTerms: true };
  const register = (extra) => api('POST', '/api/register', { auth: false, body: { ...person, ...extra } });
  check('a new account', (await register()).status === 201);
  r = await register();
  check('the same email twice', r.status === 400 && /already exists/.test(r.json.message), r.text);
  for (const email of ['x/../../y@a.co', 'a\\b@a.co', '..@a/..', { a: 1 }, ['a@b.co'], 'a b@c.co']) {
    r = await register({ email });
    check(`email ${JSON.stringify(email)} refused`, r.status === 400, r.status);
  }
  check('a password longer than bcrypt can check is refused', (await register({ email: 'long@example.com', password: 'p'.repeat(73), confirmPassword: 'p'.repeat(73) })).status === 400);
  check('an invented role is refused', (await register({ email: 'role@example.com', userType: 'admin' })).status === 400);

  const login = (email, password) => api('POST', '/api/login', { auth: false, body: { email, password } });
  r = await login('OWNER@example.com', person.password);
  check('login works, whatever the case of the email', r.status === 200 && !!r.json.data.token, r.text);
  check('login with an object as email', (await login({ $ne: 1 }, 'x')).status === 400);
  const time = async (email) => { const t = performance.now(); await login(email, 'wrong-password'); return performance.now() - t; };
  const known = Math.min(await time('owner@example.com'), await time('owner@example.com'), await time('owner@example.com'));
  const unknown = Math.min(await time('ghost@example.com'), await time('ghost@example.com'), await time('ghost@example.com'));
  check('an unknown email takes as long as a wrong password', unknown > known * 0.5, `${unknown} / ${known}`);
  broken = true;
  r = await login('owner@example.com', person.password);
  broken = false;
  check('database away: said so, not "wrong password"', r.status === 503 && !r.text.includes('secret-db-detail'), r.text);
  let last;
  for (let i = 0; i < 8; i++) last = await login('owner@example.com', 'wrong-password');
  check('password guessing is stopped', last.status === 429 && Number(last.headers.get('retry-after')) > 0, last.status);
  check('other accounts can still log in from there', (await login('ghost@example.com', 'x')).status === 401);

  broken = true;
  r = await api('GET', '/api/orders/owner@example.com');
  broken = false;
  check('a failing page does not show what went wrong inside', r.status === 500 && !r.text.includes('secret-db-detail'), r.text);

  // ---------- uploads ----------
  const upload = (name, content, auth = true) => {
    const form = new FormData();
    form.append('file', new Blob([content]), name);
    return api('POST', '/api/upload', { form, auth });
  };
  check('a file from a stranger is refused', (await upload('a.txt', 'hello', false)).status === 401);
  r = await upload('big.txt', Buffer.alloc(21 * 1024 * 1024, 'a'));
  check('a file over 20 MB is refused with a reason', r.status === 413 && /20 MB/.test(r.json?.message), r.text);
  r = await upload('virus.exe', 'MZ');
  check('an unknown kind of file: 400', r.status === 400 && /CSV/.test(r.json.message), r.text);
  r = await upload('broken.pdf', 'this is not a pdf');
  check('a broken PDF: 400, and the server lives', r.status === 400, r.text);
  r = await upload('broken.docx', 'nor a word file');
  check('a broken Word file: 400', r.status === 400, r.text);
  check('nothing is left of failed uploads', (await q('SELECT count(*)::int AS n FROM documents'))[0].n === 0);
  const filler = Array.from({ length: 1300 }, (_, i) => `Item number ${i} is described here at length, so that this makes many separate passages of text about nothing in particular. `.repeat(4)).join('\n\n');
  r = await upload('shop.txt', `${filler}\n\nOur refund policy: refunds within 14 days.`);
  const count = (await q('SELECT count(*)::int AS n FROM embeddings'))[0].n;
  check('a long document is learned whole', r.status === 200 && count === r.json.data.chunks_count && count > 1000, `${r.status} ${count}`);

  // ---------- searching it ----------
  const rag = require('../services/ragService');
  let found = await rag.retrieveContext('refund?', 'owner@example.com');
  check('the right passage is found among more than 1000', /\[Context 1\][\s\S]*refund/.test(found.context), found.context.slice(0, 200));
  found = await rag.retrieveContext('wapas kar sakte hain?', 'owner@example.com');
  check('a question the search does not understand still brings passages, marked as unsure', /\[Context 1\]/.test(found.context) && !found.found, found.found);
  check("another brand's documents are not", !(await rag.retrieveContext('refund?', 'other@example.com')).found);
  client.rpcImpl = async () => ({ data: null, error: { code: 'PGRST202' } });
  found = await rag.retrieveContext('refund?', 'owner@example.com');
  check('also before migration 014 has been run', /\[Context 1\][\s\S]*refund/.test(found.context), found.context.slice(0, 200));
  client.rpcImpl = start.client.rpc;
  check('the search cannot be called with the public key', !(await q(`SELECT has_function_privilege('anon', 'public.match_embeddings(text,text,integer)', 'EXECUTE') AS ok`))[0].ok);

  // ---------- a flood of messages ----------
  const messaging = require('../services/messagingService');
  require('../services/whatsappService').sendMessage = async () => ({ externalId: null });
  let n = 0;
  const say = (body, phone = '923001234567') => messaging.handleInbound({ tenant: 'owner@example.com', provider: 'baileys', contactPhone: phone, replyTo: `${phone}@s.whatsapp.net`, body, externalId: `F${++n}` });
  for (let i = 0; i < 40; i++) await say(`hi ${i}`);
  const chat = (await q('SELECT * FROM chatbot_conversations'))[0];
  check('after 30 messages in 5 minutes the bot stops and staff see it', replies === 30 && chat.bot_paused && /messages/.test(chat.paused_reason), `${replies} ${chat.paused_reason}`);
  check('every message is still kept', (await q(`SELECT count(*)::int AS n FROM chatbot_messages WHERE direction = 'incoming'`))[0].n === 40);
  check('STOP still works', (await say('STOP')).keyword === 'stop');
  await say('hello', '923009999999');
  check('other customers are answered', replies === 31);

  // ---------- never the same message twice ----------
  let calls = 0;
  let status = 0;
  const meta = http.createServer((req, res) => { calls++; if (status) { res.writeHead(status); res.end('{}'); } else req.socket.destroy(); });
  await new Promise((ok) => meta.listen(3980, '127.0.0.1', ok));
  const cloudApi = require('../services/transports/cloudApi');
  const send = () => cloudApi.sendText({ phone_number_id: '1' }, 't', '923001234567', 'hi').catch((e) => e);
  await send();
  check('Meta got the message but the line dropped: not sent again', calls === 1, calls);
  calls = 0; status = 503;
  await send();
  check('Meta refused it for now: tried again', calls === 3, calls);
  meta.closeAllConnections(); meta.close();

  // ---------- slow or endless answers of a brand's own system ----------
  process.env.WEBHOOK_ALLOW_PRIVATE_URLS = 'true';
  const webhooks = require('../services/webhookService');
  const endless = http.createServer((req, res) => { res.writeHead(200); const t = setInterval(() => res.write('x'.repeat(1000)), 5); res.on('close', () => clearInterval(t)); });
  await new Promise((ok) => endless.listen(0, '127.0.0.1', ok));
  const endpoint = await webhooks.createEndpoint('owner@example.com', { url: `http://127.0.0.1:${endless.address().port}/`, events: ['order.created'] });
  const started = Date.now();
  await webhooks.sendTest('owner@example.com', endpoint.id || endpoint.endpoint?.id);
  check('an endless answer is cut off', Date.now() - started < 3000, `${Date.now() - started} ms`);
  endless.closeAllConnections(); endless.close();

  // ---------- behind a host that names the visitor in a header ----------
  const guess = async (ip) => (await fetch(`${BASE}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Real-IP': ip }, body: JSON.stringify({ email: 'nobody@example.com', password: 'wrong-password' }) })).status;
  process.env.CLIENT_IP_HEADER = 'x-real-ip';
  for (let i = 0; i < 10; i++) await guess('203.0.113.1');
  const [blocked, other] = [await guess('203.0.113.1'), await guess('203.0.113.2')];
  check('one visitor guessing passwords does not lock out another', blocked === 429 && other === 401, [blocked, other]);
  delete process.env.CLIENT_IP_HEADER;
  const ignored = [];
  for (let i = 0; i < 11; i++) ignored.push(await guess(`203.0.113.${10 + i}`));
  check('without that setting the header is ignored, so it can not be faked', ignored[10] === 429, ignored);

  // ---------- a public server with unsafe settings ----------
  const boot = (env) => spawnSync(process.execPath, [path.join(backend, 'server.js')], { env: { ...process.env, ...settings, PORT: '3982', NODE_ENV: 'production', ...env }, encoding: 'utf8', timeout: 20000 });
  const unsafe = boot({ SUPABASE_SERVICE_ROLE_KEY: 'unused', FRONTEND_URL: 'http://shop.example.com', WEBHOOK_ALLOW_PRIVATE_URLS: 'true', TRUST_PROXY: '' });
  check('in production it refuses unsafe settings and names them', unsafe.status === 1 && ['FRONTEND_URL', 'WEBHOOK_ALLOW_PRIVATE_URLS', 'TRUST_PROXY'].every((x) => unsafe.stderr.includes(x)), unsafe.stderr);

  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
  finish(failures);
})().catch((e) => { console.error(e); process.exit(1); });
