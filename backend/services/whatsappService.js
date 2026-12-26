const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, downloadMediaMessage, normalizeMessageContent } = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode');
const path = require('path');
const fs = require('fs');
const billing = require('./billingService');

// Store active WhatsApp sockets by user_uuid
const activeSockets = new Map();
// Requests waiting for the next QR code, per user (several dashboard polls can wait at once)
const qrWaiters = new Map(); // Map<userUuid, Set<{ resolve, reject, timeoutId }>>
// Current QR code per user, for polls that arrive after it was generated. It stays valid until
// WhatsApp sends the next one (60 seconds for the first, then every 20) or the connection closes.
const latestQr = new Map(); // Map<userUuid, dataUrl>
// Store connection status for each user
const connectionStatus = new Map();
// Tries since the connection was lost, and the timer of the next one
const reconnectionAttempts = new Map();
const reconnectTimers = new Map();
// Users who disconnected on purpose: a reconnect that was already planned must not bring the link back
const unlinked = new Set();

// Store processed message IDs to prevent duplicates
const processedMessages = new Map(); // Map<messageId, timestamp>
const MESSAGE_EXPIRY_MS = 300000; // 5 minutes
const LOGOUT_TIMEOUT_MS = 10000;
const SEND_TIMEOUT_MS = 30000;
const READY_TRIES = 6;            // times 2 seconds
const RECONNECT_FIRST_MS = 2000;
const RECONNECT_MAX_MS = 5 * 60 * 1000;

/**
 * Phone number from a WhatsApp JID. A linked device's id looks like
 * "923001234567:12@s.whatsapp.net"; the number is the part before ':' and '@'.
 */
const numberFromJid = (jid) => (jid ? String(jid).split('@')[0].split(':')[0] : null);

/** True for a one-to-one chat (a phone-number or LID contact), not a group, status or channel. */
const isPersonalChat = (jid) => /@(s\.whatsapp\.net|lid)$/.test(String(jid));

/**
 * Settle every request waiting for this user's QR code
 */
const settleQrWaiters = (userUuid, { value, error }) => {
  const waiters = qrWaiters.get(userUuid);
  if (!waiters) return;
  qrWaiters.delete(userUuid);
  for (const { resolve, reject, timeoutId } of waiters) {
    clearTimeout(timeoutId);
    if (error) reject(error);
    else resolve(value);
  }
};

/**
 * Folder with an account's WhatsApp login. The account's email is the folder
 * name, so one that would lead anywhere else is refused.
 */
const getAuthStateDir = (userUuid) => {
  if (!userUuid || userUuid === '.' || userUuid === '..' || /[\\/\0]/.test(userUuid)) throw new Error('Invalid account');
  return path.join(process.env.WHATSAPP_AUTH_DIR || path.join(__dirname, '..', 'auth_states'), userUuid);
};

/**
 * Check if auth state exists for a user
 */
const authStateExists = (userUuid) => {
  const authDir = getAuthStateDir(userUuid);
  return fs.existsSync(authDir) && fs.readdirSync(authDir).length > 0;
};

/**
 * Create auth state directory
 */
const createAuthStateDir = (userUuid) => {
  const authDir = getAuthStateDir(userUuid);
  if (!fs.existsSync(authDir)) {
    fs.mkdirSync(authDir, { recursive: true });
  }
  return authDir;
};

/** Forget the login. Only when WhatsApp ended the link, the owner asked for it, or no phone ever used it. */
const deleteAuthState = (userUuid) =>
  fs.rmSync(getAuthStateDir(userUuid), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });

/**
 * Update connection status (in-memory only)
 */
const updateConnectionStatus = (userUuid, status) => {
  connectionStatus.set(userUuid, status);
  console.log(`📊 Connection status for user ${userUuid}: ${status}`);
};

const cancelReconnect = (userUuid) => {
  clearTimeout(reconnectTimers.get(userUuid));
  reconnectTimers.delete(userUuid);
};

/**
 * Connect again after the connection was lost: after 2 seconds, then 4, 8...
 * up to every 5 minutes. It never gives up and never throws the login away,
 * so a long outage doesn't make anyone scan the QR code again.
 */
const scheduleReconnect = (userUuid) => {
  if (unlinked.has(userUuid)) return;
  cancelReconnect(userUuid);
  const attempts = reconnectionAttempts.get(userUuid) || 0;
  reconnectionAttempts.set(userUuid, attempts + 1);
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_FIRST_MS * 2 ** Math.min(attempts, 10));
  console.log(`🔄 Connecting ${userUuid} again in ${Math.round(delay / 1000)}s`);
  const timer = setTimeout(() => {
    reconnectTimers.delete(userUuid);
    if (unlinked.has(userUuid)) return;
    initializeWhatsAppClient(userUuid).catch(() => scheduleReconnect(userUuid));
  }, delay);
  reconnectTimers.set(userUuid, timer);
};

/**
 * Initialize WhatsApp client for a user UUID
 */
// Set-ups in progress, so two requests arriving together share one socket
// instead of opening two competing connections (and two QR codes)
const initializing = new Map();

const initializeWhatsAppClient = (userUuid) => {
  unlinked.delete(userUuid);
  cancelReconnect(userUuid);
  const existingSocket = activeSockets.get(userUuid);
  const existingStatus = connectionStatus.get(userUuid);

  if (existingSocket && existingSocket.user && existingStatus === 'active') {
    return Promise.resolve(existingSocket);
  }
  // Already connecting or showing a QR code: keep using that socket
  if (existingSocket && (existingStatus === 'initializing' || existingStatus === 'connecting')) {
    return Promise.resolve(existingSocket);
  }
  if (initializing.has(userUuid)) return initializing.get(userUuid);

  const setup = createWhatsAppClient(userUuid).finally(() => initializing.delete(userUuid));
  initializing.set(userUuid, setup);
  return setup;
};

const createWhatsAppClient = async (userUuid) => {
  try {
    console.log(`\n🚀 Initializing WhatsApp client for user ${userUuid}`);

    // Create or use existing auth dir
    const authDir = createAuthStateDir(userUuid);
    
    // Load auth state
    const { state, saveCreds } = await useMultiFileAuthState(authDir);

    // Get latest Baileys version
    const { version } = await fetchLatestBaileysVersion();

    // Create socket with improved connection settings
    const socket = makeWASocket({
      version,
      printQRInTerminal: false,
      auth: state,
      logger: pino({ level: 'silent' }),
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: undefined,
      keepAliveIntervalMs: 25000, // Enable built-in keepalive
      retryRequestDelayMs: 250,
      markOnlineOnConnect: true,
      syncFullHistory: false,
      getMessage: async () => undefined
    });

    // Save credentials when updated
    socket.ev.on('creds.update', saveCreds);

    // Connection update handler
    socket.ev.on('connection.update', async (update) => {
      // The last words of a connection that was already replaced or closed
      if (activeSockets.get(userUuid) !== socket) return;
      const { connection, lastDisconnect, qr } = update;

      // Handle QR code
      if (qr) {
        console.log(`📱 QR Code generated for user ${userUuid}`);
        try {
          const qrCodeDataURL = await qrcode.toDataURL(qr);
          latestQr.set(userUuid, qrCodeDataURL);
          settleQrWaiters(userUuid, { value: qrCodeDataURL });
        } catch (error) {
          console.error('Error generating QR code:', error);
          settleQrWaiters(userUuid, { error });
        }
      }

      // Handle connection close
      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reason = Object.keys(DisconnectReason).find((key) => DisconnectReason[key] === statusCode) || statusCode || 'unknown';
        console.log(`❌ WhatsApp connection closed for ${userUuid}: ${reason}`);

        updateConnectionStatus(userUuid, 'disconnected');
        activeSockets.delete(userUuid);
        latestQr.delete(userUuid);

        if (statusCode === DisconnectReason.loggedOut || !state.creds?.me) {
          // Unlinked on the phone, or the QR code was never scanned
          reconnectionAttempts.delete(userUuid);
          deleteAuthState(userUuid);
        } else if (statusCode === DisconnectReason.connectionReplaced) {
          // Another copy of this server took over. Fighting over the link would cut both off.
          console.warn(`🚫 ${userUuid} is connected from somewhere else; not connecting again until asked`);
        } else {
          scheduleReconnect(userUuid);
        }
      }

      // Handle connecting state
      if (connection === 'connecting') {
        console.log(`🔄 User ${userUuid} is connecting...`);
        updateConnectionStatus(userUuid, 'connecting');
      }

      // Handle connection open
      if (connection === 'open') {
        console.log(`✅ WhatsApp connection SUCCESSFULLY established for user ${userUuid}`);

        if (!socket.user || !socket.user.id) {
          console.error(`❌ Socket user not available after connection open for user ${userUuid}`);
          return;
        }

        const jid = socket.user.id;
        const whatsappNumber = numberFromJid(jid);

        // Update status
        updateConnectionStatus(userUuid, 'active');

        reconnectionAttempts.delete(userUuid);
        billing.claimNumber(userUuid, whatsappNumber); // handles its own errors

        // Anyone still waiting for a QR code is told the account is connected
        latestQr.delete(userUuid);
        settleQrWaiters(userUuid, { value: { success: true, alreadyConnected: true, whatsappNumber } });

        console.log(`✅ Connection setup complete for user ${userUuid}. Ready to send/receive messages.`);
      }
    });

    // Message handler
    socket.ev.on('messages.upsert', async (m) => {
      const messages = m.messages;

      for (const message of messages) {
        if (message.key.fromMe || !message.message) {
          continue;
        }

        // Create unique message ID
        const messageId = `${message.key.remoteJid}_${message.key.id}`;
        
        // Check if already processed
        if (processedMessages.has(messageId)) {
          console.log(`⏭️ Skipping duplicate message: ${messageId}`);
          continue;
        }
        
        // Mark as processed
        processedMessages.set(messageId, Date.now());
        
        // Clean up old processed messages (older than 5 minutes)
        const now = Date.now();
        for (const [id, timestamp] of processedMessages.entries()) {
          if (now - timestamp > MESSAGE_EXPIRY_MS) {
            processedMessages.delete(id);
          }
        }

        const from = message.key.remoteJid;
        // Unwraps messages from chats with disappearing messages
        const content = normalizeMessageContent(message.message) || {};
        const media = readMedia(message, content, socket);
        const body = content.conversation ||
                     content.extendedTextMessage?.text ||
                     content.imageMessage?.caption ||
                     '';

        // Only one-to-one chats: skip groups, status updates and channels
        if (!from || !isPersonalChat(from) || (!body && !media)) {
          continue;
        }

        // Loaded here, not at the top: messagingService also requires this file
        const messagingService = require('./messagingService');
        try {
          await messagingService.handleInbound({
            tenant: userUuid,
            provider: 'baileys',
            // A chat with a hidden number (@lid) has the real one beside it, if WhatsApp gives it
            contactPhone: numberFromJid(message.key.senderPn || from),
            hiddenNumber: from.endsWith('@lid') && !message.key.senderPn,
            contactName: message.pushName || null,
            replyTo: from,
            body: body || `[${media.kind} message]`,
            media,
            unsupported: !body,
            externalId: message.key.id
          });
        } catch (error) {
          // The next message must still be handled
          console.error(`❌ Message ${message.key.id} for ${userUuid} not handled:`, error.message);
        }
      }
    });

    activeSockets.set(userUuid, socket);
    updateConnectionStatus(userUuid, 'initializing');
    
    return socket;
  } catch (error) {
    console.error(`❌ Error initializing WhatsApp client for user ${userUuid}:`, error);
    throw error;
  }
};

/** A voice message or picture to download, or null. */
const readMedia = (message, content, socket) => {
  const file = content.audioMessage || content.imageMessage;
  if (!file) return null;
  return {
    kind: content.audioMessage ? 'audio' : 'image',
    mimeType: file.mimetype,
    download: (maxBytes) => {
      if (Number(file.fileLength) > maxBytes) throw new Error('The file is too large');
      return downloadMediaMessage(message, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: socket.updateMediaMessage });
    }
  };
};

/**
 * Get QR code for a user UUID.
 * Resolves to a QR data URL, or to { alreadyConnected: true, whatsappNumber } once linked.
 */
const getQRCode = async (userUuid, timeout = 30000) => {
  try {
    const socket = activeSockets.get(userUuid);
    const status = connectionStatus.get(userUuid);

    if (socket && socket.user && status === 'active') {
      return {
        success: true,
        alreadyConnected: true,
        whatsappNumber: numberFromJid(socket.user.id)
      };
    }

    if (latestQr.has(userUuid)) return latestQr.get(userUuid);

    // Initialize client if not already initializing
    if (!socket || status === 'disconnected') {
      await initializeWhatsAppClient(userUuid);
    }

    // Wait for the next QR code
    return await new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timeoutId: null };
      waiter.timeoutId = setTimeout(() => {
        const waiters = qrWaiters.get(userUuid);
        if (waiters) {
          waiters.delete(waiter);
          if (waiters.size === 0) qrWaiters.delete(userUuid);
        }
        const timeoutError = new Error('QR code generation timeout - client initialization may have failed');
        timeoutError.isTimeoutError = true;
        reject(timeoutError);
      }, Math.max(timeout, 15000));

      if (!qrWaiters.has(userUuid)) qrWaiters.set(userUuid, new Set());
      qrWaiters.get(userUuid).add(waiter);
    });
  } catch (error) {
    console.error(`❌ Error getting QR code for user ${userUuid}:`, error);
    throw error;
  }
};

/**
 * Unlink a user's number, at their request. Resolves to false when nothing was linked, otherwise to
 * { removedFromPhone }: false means WhatsApp couldn't be told, so the phone still lists this device.
 */
const disconnectWhatsApp = async (userUuid) => {
  const socket = activeSockets.get(userUuid);
  if (!socket && !authStateExists(userUuid)) return false;
  console.log(`🔌 Disconnecting WhatsApp for user ${userUuid}`);

  // First, so nothing brings the link back while we wait for WhatsApp
  unlinked.add(userUuid);
  cancelReconnect(userUuid);

  let removedFromPhone = false;
  if (socket) {
    let timer;
    try {
      await Promise.race([
        socket.logout(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('WhatsApp did not answer')), LOGOUT_TIMEOUT_MS); })
      ]);
      removedFromPhone = true;
    } catch (error) {
      console.warn(`⚠️ WhatsApp could not be told that user ${userUuid} disconnected: ${error.message}`);
      try { socket.end(); } catch { /* already closed */ }
    }
    clearTimeout(timer);
  }

  activeSockets.delete(userUuid);
  latestQr.delete(userUuid);
  reconnectionAttempts.delete(userUuid);
  // Without these keys the link can't be used again, not even after a restart
  deleteAuthState(userUuid);
  updateConnectionStatus(userUuid, 'disconnected');
  return { removedFromPhone };
};

/** After a restart: connect every account whose phone is still linked. */
const connectSaved = async () => {
  const dir = process.env.WHATSAPP_AUTH_DIR || path.join(__dirname, '..', 'auth_states');
  for (const userUuid of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    let linked = false;
    try { linked = !!JSON.parse(fs.readFileSync(path.join(dir, userUuid, 'creds.json'), 'utf8')).me; } catch { /* never linked */ }
    if (linked) await initializeWhatsAppClient(userUuid).catch(() => scheduleReconnect(userUuid));
  }
};

/** Before the server stops: close every connection, keeping the logins. */
const closeAll = () => {
  for (const [userUuid, socket] of activeSockets) {
    unlinked.add(userUuid);
    activeSockets.delete(userUuid);
    try { socket.end(); } catch { /* already closed */ }
  }
};

/**
 * Get connection status for a user
 */
const getConnectionStatus = (userUuid) => {
  const status = connectionStatus.get(userUuid);
  const socket = activeSockets.get(userUuid);
  const hasAuth = authStateExists(userUuid);

  const isConnected = !!(socket && socket.user && status === 'active');

  return {
    status: status || 'disconnected',
    isConnected,
    hasAuthState: hasAuth,
    whatsappNumber: isConnected ? numberFromJid(socket.user.id) : null
  };
};

/**
 * Send a message from this account's own number. Waits a little for a
 * connection that is just coming back, but sends only once: after no answer
 * the message may still have arrived, and sending again would repeat it.
 */
const sendMessage = async (userUuid, to, message) => {
  const isReady = () => activeSockets.get(userUuid)?.user && connectionStatus.get(userUuid) === 'active';
  for (let i = 0; i < READY_TRIES && !isReady(); i++) await new Promise((resolve) => setTimeout(resolve, 2000));
  if (!isReady()) throw new Error('WhatsApp is not connected');

  const jid = to.includes('@') ? to : `${to}@s.whatsapp.net`;
  let timer;
  try {
    const sent = await Promise.race([
      activeSockets.get(userUuid).sendMessage(jid, typeof message === 'string' ? { text: message } : message),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("WhatsApp didn't confirm this message. It may still have arrived.")), SEND_TIMEOUT_MS);
      })
    ]);
    return { externalId: sent?.key?.id || null };
  } finally {
    clearTimeout(timer);
  }
};

module.exports = {
  initializeWhatsAppClient,
  getQRCode,
  disconnectWhatsApp,
  connectSaved,
  closeAll,
  getConnectionStatus,
  sendMessage,
  numberFromJid,
  isPersonalChat
};
