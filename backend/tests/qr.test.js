// The QR code for linking a personal WhatsApp, with a fake Baileys library.
const { finish } = require('./isolate');
const { EventEmitter } = require('events');
const Module = require('module');

const file = require.resolve('@whiskeysockets/baileys');
const fs = require('fs');
const path = require('path');
const ev = new EventEmitter();
let sockets = 0, ended = 0, logout = async () => {}, send = async () => ({ key: { id: 'S1' } });
const creds = {}; // `me` is there once a phone has scanned the code
const fake = new Module(file);
fake.filename = file;
fake.loaded = true;
fake.exports = {
  default: () => { sockets++; return { ev, user: { id: '923000000001:7@s.whatsapp.net' }, logout: () => logout(), end: () => { ended++; }, sendMessage: (...a) => send(...a) }; },
  useMultiFileAuthState: async () => ({ state: { creds }, saveCreds: async () => {} }),
  fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1] }),
  DisconnectReason: { loggedOut: 401, restartRequired: 515, connectionReplaced: 440, connectionLost: 408 },
  normalizeMessageContent: (m) => m?.ephemeralMessage?.message || m,
  downloadMediaMessage: async (m) => Buffer.from(`file of ${m.key.id}`),
};
require.cache[file] = fake;

// These are never used here: messages are caught before anything is stored or sent
for (const [rel, value] of [['../config/supabase', {}], ['../services/botService', {}]]) {
  const at = require.resolve(rel);
  const m = new Module(at); m.filename = at; m.loaded = true; m.exports = value;
  require.cache[at] = m;
}

const { getQRCode, disconnectWhatsApp, getConnectionStatus, connectSaved, sendMessage, initializeWhatsAppClient } = require('../services/whatsappService');

let failures = 0;
const check = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (promise, ms) => Promise.race([promise.catch(() => 'error'), sleep(ms).then(() => 'still waiting')]);

(async () => {
  const user = 'brand-a@example.com';
  const waiting = getQRCode(user);
  await sleep(200);
  ev.emit('connection.update', { qr: 'first' });
  const first = await within(waiting, 3000);
  check('a waiting request gets the QR code', String(first).startsWith('data:image/'));

  // WhatsApp keeps the first code for 60 seconds
  const realNow = Date.now;
  Date.now = () => realNow() + 45000;
  check('the same code is returned at once 45 seconds later', (await within(getQRCode(user), 1000)) === first);
  Date.now = realNow;

  ev.emit('connection.update', { qr: 'second' });
  await sleep(300);
  const second = await within(getQRCode(user), 1000);
  check('a new code replaces the old one', String(second).startsWith('data:image/') && second !== first);

  // ---------- voice messages and pictures ----------
  const messagingService = require('../services/messagingService');
  const realInbound = messagingService.handleInbound;
  const got = [];
  messagingService.handleInbound = async (m) => { got.push(m); };
  const arrive = (id, message) => ev.emit('messages.upsert', { messages: [{ key: { remoteJid: '923001234567@s.whatsapp.net', id }, message }] });
  arrive('V1', { audioMessage: { mimetype: 'audio/ogg; codecs=opus', fileLength: 900 } });
  arrive('I1', { ephemeralMessage: { message: { imageMessage: { mimetype: 'image/jpeg', caption: 'paid', fileLength: 5000 } } } });
  arrive('R1', { reactionMessage: { text: 'x' } });
  arrive('T1', { conversation: 'hello' });
  await sleep(50);
  check('a voice message is passed on with its recording', got[0]?.media?.kind === 'audio' && got[0].unsupported && (await got[0].media.download(1000)).toString() === 'file of V1');
  check('one that is too big is not downloaded', await (async () => got[0].media.download(100))().then(() => false, (e) => /too large/.test(e.message)));
  check('a picture keeps its caption, also with disappearing messages on', got[1]?.media?.kind === 'image' && got[1].body === 'paid' && !got[1].unsupported);
  check('reactions are left alone, text works as before', got.length === 3 && got[2].body === 'hello' && !got[2].media && !got[2].unsupported);
  got.length = 0;
  ev.emit('messages.upsert', { messages: [
    { key: { remoteJid: '123456789012345@lid', senderPn: '923001234567@s.whatsapp.net', id: 'L1' }, message: { conversation: 'hi' } },
    { key: { remoteJid: '123456789012345@lid', id: 'L2' }, message: { conversation: 'hi' } }
  ] });
  await sleep(50);
  check('a chat with a hidden number uses the real one when WhatsApp gives it', got[0]?.contactPhone === '923001234567' && !got[0].hiddenNumber && got[0].replyTo === '123456789012345@lid', JSON.stringify(got[0]));
  check('and is marked as hidden when it does not', got[1]?.hiddenNumber === true, JSON.stringify(got[1]));
  messagingService.handleInbound = realInbound;

  // ---------- disconnecting ----------
  const saved = path.join(process.env.WHATSAPP_AUTH_DIR, user);
  const link = async () => {
    creds.me = { id: '923000000001:7@s.whatsapp.net' };
    await within(getQRCode(user), 300); // starts a socket
    fs.mkdirSync(saved, { recursive: true });
    fs.writeFileSync(path.join(saved, 'creds.json'), '{}');
    ev.emit('connection.update', { connection: 'open' });
    await sleep(50);
    return getConnectionStatus(user).isConnected;
  };
  check('nothing linked: nothing to disconnect', (await disconnectWhatsApp('nobody@example.com')) === false);
  check('linked', await link());
  let told = 0;
  logout = async () => { told++; ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } }); };
  let result = await disconnectWhatsApp(user);
  check('disconnecting removes the device from the phone', result.removedFromPhone === true && told === 1);
  check('and forgets the link here', !fs.existsSync(saved) && !getConnectionStatus(user).isConnected);

  // WhatsApp unreachable, and a reconnect is already planned because the connection just dropped
  ev.removeAllListeners();
  check('it can be linked again', await link());
  logout = async () => { throw new Error('Connection Closed'); };
  ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 428 } } } });
  result = await disconnectWhatsApp(user);
  const before = sockets;
  check('without a connection it still forgets the link', result.removedFromPhone === false && !fs.existsSync(saved));
  await sleep(6000); // the planned reconnect would come after 2 + 3 seconds
  check('and the planned reconnect does not bring it back', sockets === before && getConnectionStatus(user).status === 'disconnected');

  ev.removeAllListeners();
  await link();
  result = await disconnectWhatsApp(user);
  check('a refused logout closes the socket', result.removedFromPhone === false && ended === 1 && !fs.existsSync(saved));

  // ---------- keeping the login ----------
  const close = (statusCode) => ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode } } } });
  ev.removeAllListeners();
  await link();
  for (let i = 0; i < 12; i++) { // far more often than the old limit
    close(408);
    ev.removeAllListeners();
    await initializeWhatsAppClient(user);
  }
  check('a long outage never deletes the login', fs.existsSync(saved) && sockets > 14, sockets);
  close(440);
  const replacedAt = sockets;
  await sleep(2500);
  check('taken over by another copy: the login stays, and it does not fight back', fs.existsSync(saved) && sockets === replacedAt);
  await connectSaved();
  check('a login without a phone is not started after a restart', sockets === replacedAt);
  fs.writeFileSync(path.join(saved, 'creds.json'), JSON.stringify({ me: { id: '1' } }));
  ev.removeAllListeners();
  await connectSaved();
  check('a linked phone is', sockets === replacedAt + 1);

  // ---------- sending ----------
  ev.emit('connection.update', { connection: 'open' });
  let sends = 0;
  send = async () => { sends++; throw new Error('Timed Out'); };
  await sendMessage(user, '923001234567', 'hi').catch(() => {});
  check('a message that may have arrived is not sent again', sends === 1);

  // ---------- one bad message ----------
  const seen = [];
  messagingService.handleInbound = async ({ externalId }) => { if (externalId === 'BAD') throw new Error('database away'); seen.push(externalId); };
  const from = { remoteJid: '923001234567@s.whatsapp.net' };
  ev.emit('messages.upsert', { messages: [{ key: { ...from, id: 'BAD' }, message: { conversation: 'a' } }, { key: { ...from, id: 'GOOD' }, message: { conversation: 'b' } }] });
  await sleep(50);
  check('one message that fails does not lose the next', seen.join() === 'GOOD');

  close(401);
  check('unlinked on the phone: the login is deleted', !fs.existsSync(saved));
  for (const bad of ['../x', 'a/b@c.de', 'a\\b@c.de', '..', '']) {
    check(`an account called "${bad}" gets no folder`, await disconnectWhatsApp(bad).then(() => false, (e) => /Invalid account/.test(e.message)));
  }

  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
  finish(failures);
})();
