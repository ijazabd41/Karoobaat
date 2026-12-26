const supabase = require('../config/supabase');
const botService = require('./botService');
const botSettings = require('./botSettingsService');
const whatsappAccountService = require('./whatsappAccountService');
const cloudApi = require('./transports/cloudApi');
const ticketService = require('./ticketService');
const contactService = require('./contactService');
const campaignService = require('./campaignService');
const webhookService = require('./webhookService');
const { downloadImage } = require('./imageService');
const voiceService = require('./voiceService');
const paymentService = require('./paymentService');
const photoSearch = require('./photoSearchService');
const billing = require('./billingService');
const { textsFor } = require('./botTexts');
const { createLimiter } = require('../middleware/security');

/**
 * One path for every WhatsApp message, whichever transport carried it:
 *   - cloud_api: Meta's official API (incoming via the signed webhook)
 *   - baileys:   the QR-linked WhatsApp Web session (local demos)
 *
 * handleInbound(): store the message (skipping duplicates), get the bot's
 * reply, and send it back on the transport the message arrived on.
 * handleStatus():  apply Cloud API delivery receipts to sent messages.
 */

const MAX_TEXT_LENGTH = 4096; // WhatsApp's limit for one text message
const MAX_BUTTON_TEXT = 1024; // ...and for a message with buttons, or a caption

const ERROR_MEDIA_UPLOAD = 131053; // Meta couldn't fetch or use a photo we sent

// More than this from one customer isn't a normal chat; then the bot stops and staff see it in the Inbox
const CONTACT_MAX = 30;
const contactLimit = createLimiter({ max: CONTACT_MAX, windowMs: 5 * 60 * 1000 });

// Delivery receipts can arrive out of order; never move a message backwards.
const STATUS_RANK = { pending: 0, sent: 1, delivered: 2, read: 3 };

/**
 * Split text into WhatsApp-sized pieces, preferring paragraph, line and word breaks.
 */
const splitText = (text, max = MAX_TEXT_LENGTH) => {
  const parts = [];
  let rest = String(text).trim();
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('\n'), window.lastIndexOf(' '));
    if (cut < max * 0.5) cut = max;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
};

/**
 * Find or create the conversation for this brand + customer and record the
 * new inbound message's time (which also opens WhatsApp's 24-hour reply window).
 */
const touchConversation = async (tenant, contactPhone, contactName, provider, replyTo) => {
  const now = new Date().toISOString();
  const row = {
    user_uuid: tenant,
    contact_phone: contactPhone,
    last_message_at: now,
    last_inbound_at: now,
    // Staff replies from the Inbox go out the same way as the latest message came in
    provider,
    reply_to: replyTo
  };
  if (contactName) row.contact_name = contactName;

  const { data, error } = await supabase
    .from('chatbot_conversations')
    .upsert(row, { onConflict: 'user_uuid,contact_phone' })
    .select()
    .single();

  if (error) throw new Error(error.message || 'Failed to save conversation');
  return data;
};

/**
 * Store a message. Returns the row, or null when a message with the same
 * WhatsApp id is already stored for this brand (a duplicate delivery).
 */
const insertMessage = async (row) => {
  const { data, error } = await supabase
    .from('chatbot_messages')
    .insert([{ message_type: 'text', ...row }])
    .select()
    .single();

  if (error) {
    if (error.code === '23505' && row.external_id) return null;
    throw new Error(error.message || 'Failed to save message');
  }
  return data;
};

const updateMessage = async (id, patch) => {
  const { error } = await supabase.from('chatbot_messages').update(patch).eq('id', id);
  if (error) console.error(`❌ Failed to update message ${id}:`, error.message);
};

/**
 * Send one transport message. Returns { externalId }.
 */
const deliver = async ({ provider, tenant, account, replyTo, text, buttons, imageUrl }) => {
  if (provider === 'cloud_api') {
    const accessToken = whatsappAccountService.getAccessToken(account);
    if (imageUrl) return cloudApi.sendImage(account, accessToken, replyTo, imageUrl, text);
    if (buttons?.length && text.length <= MAX_BUTTON_TEXT) return cloudApi.sendButtons(account, accessToken, replyTo, text, buttons);
    return cloudApi.sendText(account, accessToken, replyTo, text);
  }
  if (provider === 'baileys') {
    // Loaded here: whatsappService loads this file too
    // (Buttons don't work on this connection; the text always says what to reply)
    const whatsappService = require('./whatsappService');
    const content = imageUrl ? { image: await downloadImage(imageUrl), caption: text } : text;
    return (await whatsappService.sendMessage(tenant, replyTo, content)) || { externalId: null };
  }
  throw new Error(`Unknown WhatsApp provider: ${provider}`);
};

/**
 * Send text to a customer and log each piece in chatbot_messages.
 * Every piece is stored first as 'pending', then marked 'sent' (with
 * WhatsApp's id) or 'failed' (with the reason), so failures stay visible.
 * With imageUrl the text is the picture's caption.
 * Returns the stored rows.
 */
const sendText = async ({ tenant, provider, account, conversationId, replyTo, text, buttons, imageUrl, intent = null, sender = 'bot' }) => {
  const rows = [];
  for (const piece of splitText(text)) {
    const row = await insertMessage({
      conversation_id: conversationId,
      user_uuid: tenant,
      sender,
      direction: 'outgoing',
      body: piece,
      intent,
      provider,
      message_type: imageUrl ? 'image' : 'text',
      status: 'pending'
    });

    try {
      const { externalId } = await deliver({ provider, tenant, account, replyTo, text: piece, buttons, imageUrl });
      const patch = { status: 'sent', status_at: new Date().toISOString(), external_id: externalId || null };
      await updateMessage(row.id, patch);
      rows.push({ ...row, ...patch });
    } catch (error) {
      const reason = error.isWindowClosed
        ? 'Outside the 24-hour reply window: WhatsApp only allows template messages now'
        : error.message;
      await updateMessage(row.id, { status: 'failed', status_at: new Date().toISOString(), error: reason });
      console.error(`❌ Failed to send to ${replyTo} for ${tenant}: ${reason}`);
      throw error;
    }
  }
  return rows;
};

/**
 * Handle one incoming customer message.
 *
 * @param {object} inbound
 * @param {string} inbound.tenant        brand's account key (owner email)
 * @param {'cloud_api'|'baileys'} inbound.provider
 * @param {object} [inbound.account]     whatsapp_accounts row (cloud_api)
 * @param {string} inbound.contactPhone  customer's number, digits only
 * @param {string} [inbound.contactName] customer's WhatsApp profile name
 * @param {boolean} [inbound.hiddenNumber] WhatsApp kept the number private; contactPhone is then only an id
 * @param {string} inbound.replyTo       address to answer to (wa_id or Baileys JID)
 * @param {string} inbound.body          message text
 * @param {string} [inbound.externalId]  WhatsApp message id, for de-duplication
 * @param {string} [inbound.buttonId]   id of the reply button the customer tapped
 * @param {object} [inbound.media]      { kind: 'audio'|'image', mimeType, download(maxBytes) } of a voice message or picture
 * @param {boolean} [inbound.unsupported] true when the message has no text
 * @returns {{ duplicate: boolean, reply?: string }}
 */
const processInbound = async (inbound) => {
  const { tenant, provider, account, contactPhone, contactName, replyTo, externalId, buttonId, media } = inbound;
  let { body, unsupported } = inbound;

  const conversation = await touchConversation(tenant, contactPhone, contactName, provider, replyTo);

  const stored = await insertMessage({
    conversation_id: conversation.id,
    user_uuid: tenant,
    sender: contactPhone,
    direction: 'incoming',
    body,
    provider,
    message_type: media?.kind || 'text',
    external_id: externalId || null
  });

  if (!stored) {
    console.log(`⏭️ Duplicate delivery of ${externalId} for ${tenant} - already handled`);
    return { duplicate: true };
  }

  // A voice message is written down first and is then a message like any other,
  // also for the staff, who read it in the Inbox
  let voiceError = null;
  const tooMany = !contactLimit.take(`${tenant} ${contactPhone}`);
  if (media?.kind === 'audio' && !tooMany && await billing.messagesLeft(tenant) > 0) {
    try {
      body = await voiceService.transcribe({ ...media, language: conversation.language });
      unsupported = false;
      await updateMessage(stored.id, { body });
    } catch (error) {
      voiceError = error;
      console.error(`❌ Voice message from ${contactPhone} not understood:`, error.message);
    }
  }

  console.log(`📨 [${provider}] ${tenant} <- ${contactPhone} (${body.length} characters)`);
  webhookService.emit(tenant, 'message.received', {
    conversation_id: conversation.id,
    contact: { phone: contactPhone, name: contactName || null },
    message: { id: stored.id, body, provider, whatsapp_id: externalId || null, received_at: stored.created_at }
  });

  // Every customer who writes is a contact; STOP / START change marketing consent
  let keyword = null;
  try {
    if (!inbound.hiddenNumber) await contactService.touchFromInbound(tenant, contactPhone, contactName);
    if (!unsupported && !inbound.hiddenNumber) keyword = await contactService.handleKeyword(tenant, contactPhone, body);
  } catch (error) {
    console.error(`❌ Contact update failed for ${tenant}:`, error.message);
  }
  if (keyword) {
    // Answered even while a person handles the chat: opting out must always work
    await updateMessage(stored.id, { intent: `opt_${keyword === 'stop' ? 'out' : 'in'}` }).catch(() => {});
    if (provider === 'cloud_api' && externalId) {
      cloudApi.markAsRead(account, whatsappAccountService.getAccessToken(account), externalId).catch(() => {});
    }
    const text = textsFor(conversation.language)[keyword === 'stop' ? 'stopped' : 'started'];
    try {
      await sendText({ tenant, provider, account, conversationId: conversation.id, replyTo, text, intent: 'opt_out_confirmation' });
    } catch {
      // Already logged and stored as 'failed'
    }
    return { duplicate: false, reply: text, keyword };
  }

  if (tooMany && !conversation.bot_paused) {
    // Someone flooding the chat, or another bot answering ours without end
    await ticketService.setPaused(conversation.id, true, `${CONTACT_MAX} messages in a few minutes`);
    console.warn(`⏸️ Bot paused for ${contactPhone} (${tenant}): too many messages`);
    return { duplicate: false, paused: true };
  }

  // A picture may show a product they are looking for (if the brand uses that), or a payment.
  // From someone who still has to pay it is kept with their order unless it clearly is a product,
  // also while a person has the chat.
  let proofReply = null;
  let photo = null;
  let photoError = null;
  if (media?.kind === 'image') {
    let file; // both may need it; it is fetched once
    const download = (maxBytes) => (file ??= (async () => media.download(maxBytes))());
    if (!conversation.bot_paused && await billing.messagesLeft(tenant) > 0) {
      try {
        photo = await photoSearch.look({ tenant, contactPhone, caption: unsupported ? '' : body, download, settings: await botSettings.getSettings(tenant) });
      } catch (error) {
        photoError = error;
        console.error(`❌ Picture from ${contactPhone} not looked at:`, error.message);
      }
    }
    try {
      if (photo?.kind !== 'product') proofReply = await paymentService.receivePicture({ download, tenant, contactPhone, caption: unsupported ? '' : body, language: conversation.language });
    } catch (error) {
      console.error(`❌ Picture from ${contactPhone} not checked for a payment:`, error.message);
    }
    // The Inbox, and the AI with the next message, then know what it was about
    if (photo?.kind === 'product' && unsupported && photo.description) await updateMessage(stored.id, { body: `[Picture: ${photo.description}]` });
  }

  if (conversation.bot_paused) {
    // A person is handling this conversation; it waits for them in the Inbox
    console.log(`⏸️ Bot paused for ${contactPhone} (${tenant}) - message left for staff`);
    if (provider === 'cloud_api' && externalId) {
      cloudApi
        .markAsRead(account, whatsappAccountService.getAccessToken(account), externalId)
        .catch(() => {});
    }
    return { duplicate: false, paused: true };
  }

  if (!await billing.use(tenant)) {
    // The trial or plan is used up. The message waits in the Inbox, where staff can still answer it
    console.log(`💳 ${tenant}: plan used up - message left for staff`);
    return { duplicate: false, paused: true };
  }

  if (provider === 'cloud_api' && externalId) {
    cloudApi
      .markAsRead(account, whatsappAccountService.getAccessToken(account), externalId)
      .catch((error) => console.warn(`⚠️ Could not mark ${externalId} as read: ${error.message}`));
  }

  let reply;
  let buttons = [];
  let cards = [];
  let joinable = false;
  let intent = null;
  // Saying sorry isn't an answer, so it isn't counted
  const unread = voiceError || (unsupported && photoError);
  let failed = Boolean(unread) && !proofReply;
  // After the bot has answered, the conversation's language is the one of this message
  const say = () => textsFor(conversation.language);
  if (proofReply) {
    reply = proofReply;
    intent = 'payment_proof';
  } else if (unread) {
    reply = unread.isQuotaError || unread.isServiceError ? say().busy : voiceError ? say().voiceFailed : say().photoFailed;
  } else if (unsupported && !photo) {
    reply = say().unsupported;
  } else {
    try {
      const outcome = await botService.generateReply({
        tenant,
        conversation,
        currentMessageId: stored.id,
        contactPhone,
        contactName,
        body: unsupported ? '' : body,
        photo,
        unseenPicture: media?.kind === 'image' && !photo,
        buttonId
      });
      reply = outcome.text;
      buttons = outcome.buttons || [];
      cards = outcome.cards || [];
      joinable = outcome.joinable;
      intent = outcome.intent;
      // Keep what the AI understood on the customer's message
      await updateMessage(stored.id, {
        intent: outcome.intent,
        sentiment: outcome.sentiment || null,
        ai: outcome.ai
          ? { intent: outcome.intent, complaint: outcome.complaint, order_items: outcome.ai.order_items || [], order_id: outcome.order?.id || null }
          : { intent: outcome.intent, order_id: outcome.order?.id || null }
      });
      // Complaint tickets and handing the conversation to a person
      try {
        const handled = await ticketService.applyOutcome({ tenant, conversation, message: stored, outcome, body });
        reply = handled.reply;
        if (handled.escalated) buttons = cards = [];
      } catch (error) {
        console.error(`❌ Ticket handling failed for ${tenant}:`, error.message);
      }
    } catch (error) {
      failed = true;
      console.error(`❌ Bot failed for ${tenant}:`, error.message);
      reply = error.isQuotaError || error.isServiceError ? say().busy : say().error;
    }
  }

  if (!reply || !reply.trim()) reply = say().error;

  try {
    const channel = { tenant, provider, account, conversationId: conversation.id, replyTo, intent };
    const sendFirst = (message) => sendText({ ...channel, ...message }).catch((error) => { failed = true; throw error; });
    // Meta charges for each message, so the answer goes under the first photo if it fits there
    const joined = joinable && cards.length && !buttons.length ? `${reply}\n\n${cards[0].text}` : '';
    if (joined && joined.length <= MAX_BUTTON_TEXT) {
      const [{ image_url: imageUrl }] = cards;
      cards = cards.slice(1);
      await sendText({ ...channel, text: joined, imageUrl }).catch(() => sendFirst({ text: joined }));
    } else {
      await sendFirst({ text: reply, buttons });
    }
    for (const card of cards) {
      // If the picture can't be sent, the customer still gets the details
      await sendText({ ...channel, text: card.text, imageUrl: card.image_url }).catch(() => sendText({ ...channel, text: card.text }));
    }
  } catch {
    // Already logged and stored as 'failed' by sendText
  }
  if (failed) await billing.giveBack(tenant);

  return { duplicate: false, reply };
};

/**
 * Apply a Cloud API delivery receipt to the stored outgoing message.
 *
 * @param {object} receipt
 * @param {string} receipt.tenant
 * @param {string} receipt.externalId  "wamid..." of our sent message
 * @param {'sent'|'delivered'|'read'|'failed'} receipt.status
 * @param {string} [receipt.timestamp] Unix seconds, as Meta sends it
 * @param {Array}  [receipt.errors]    Meta's error objects when failed
 */
const handleStatus = async ({ tenant, externalId, status, timestamp, errors }) => {
  if (!externalId || !status) return;

  // Campaign messages are tracked per recipient
  if (await campaignService.handleStatus({ tenant, externalId, status, timestamp, errors })) return;

  const { data: message, error } = await supabase
    .from('chatbot_messages')
    .select('id, status, conversation_id, body, intent, message_type')
    .eq('user_uuid', tenant)
    .eq('external_id', externalId)
    .maybeSingle();

  if (error) throw new Error(error.message || 'Failed to look up message');
  if (!message) return; // not one of ours (e.g. sent from the WhatsApp app)

  const isFailure = status === 'failed';
  const current = STATUS_RANK[message.status] ?? -1;
  const incoming = STATUS_RANK[status];
  if (!isFailure && (incoming === undefined || incoming <= current)) return;
  if (message.status === 'failed') return;

  const statusAt = timestamp ? new Date(Number(timestamp) * 1000).toISOString() : new Date().toISOString();
  const patch = { status, status_at: statusAt };
  if (isFailure) {
    const first = Array.isArray(errors) ? errors[0] : null;
    patch.error = first ? `${first.code || ''} ${first.title || first.message || ''}`.trim() : 'Delivery failed';
  }
  await updateMessage(message.id, patch);

  // Meta fetches a photo only after accepting the message. If it can't use it, the customer
  // got nothing at all, so the words are sent on their own.
  if (isFailure && message.message_type === 'image' && errors?.some((e) => Number(e.code) === ERROR_MEDIA_UPLOAD)) {
    const channel = await loadChannel(tenant, message.conversation_id);
    await sendText({ ...channel, text: message.body, intent: message.intent }).catch(() => {}); // stored as 'failed'
  }
};

/**
 * Where to send a message in one of the brand's conversations: the same way
 * the customer's latest message came in. Throws with `notFound` if the
 * conversation isn't the brand's.
 */
const loadChannel = async (tenant, conversationId) => {
  const { data: conversation, error } = await supabase
    .from('chatbot_conversations')
    .select('*')
    .eq('id', conversationId)
    .eq('user_uuid', tenant)
    .maybeSingle();
  if (error && error.code !== '22P02') throw new Error(error.message || 'Failed to load conversation');
  if (!conversation) {
    const notFound = new Error('Conversation not found');
    notFound.notFound = true;
    throw notFound;
  }

  const provider = conversation.provider || 'baileys';
  let account = null;
  if (provider === 'cloud_api') {
    account = await whatsappAccountService.getAccountForTenant(tenant);
    if (!account || account.status !== 'active') {
      throw new Error('No WhatsApp Business number is connected, so this reply cannot be sent');
    }
  }
  const replyTo = conversation.reply_to ||
    (provider === 'cloud_api' ? conversation.contact_phone : `${conversation.contact_phone}@s.whatsapp.net`);

  return { tenant, provider, account, conversationId: conversation.id, replyTo, language: conversation.language };
};

// Messages of one customer are answered one after the other, in the order they came. Otherwise "YES"
// could place an order while "make it 3" was still being read.
// shortcut: kept in this process, like the WhatsApp connections. A second server would need a lock in the database.
const lanes = new Map(); // tenant + customer -> the last message being handled

const handleInbound = (inbound) => {
  const key = `${inbound.tenant} ${inbound.contactPhone}`;
  const work = (lanes.get(key) || Promise.resolve()).then(() => processInbound(inbound));
  const done = work.catch(() => {}).then(() => { if (lanes.get(key) === done) lanes.delete(key); });
  lanes.set(key, done);
  return work;
};

/**
 * Send a reply typed by a person in the Inbox. Throws the transport's error
 * (e.g. isWindowClosed) if WhatsApp refuses it.
 */
const sendAgentReply = async ({ tenant, conversationId, text, agent }) => {
  const channel = await loadChannel(tenant, conversationId);
  const rows = await sendText({
    ...channel,
    text,
    intent: 'agent_reply',
    sender: `agent:${agent}`
  });

  await supabase.from('chatbot_conversations').update({ last_message_at: new Date().toISOString() }).eq('id', channel.conversationId);
  await ticketService.recordAgentReply(channel.conversationId);
  return rows;
};

/**
 * Tell the customer something about their order. `write(T, number)` makes the
 * text. Never throws: the order is already updated. Returns { sent, reason }.
 */
const tellAboutOrder = async (tenant, order, write) => {
  if (!order.conversation_id) return { sent: false, reason: 'This order has no WhatsApp chat' };
  try {
    const channel = await loadChannel(tenant, order.conversation_id);
    await sendText({ ...channel, text: write(textsFor(channel.language), botService.orderNumber(order)), intent: 'order_update' });
    return { sent: true };
  } catch (error) {
    return {
      sent: false,
      reason: error.isWindowClosed
        ? 'They last wrote more than 24 hours ago, so WhatsApp blocks normal messages to them'
        : error.message
    };
  }
};

/**
 * Tell the customer their order moved on. `wanted` is the shop's choice for
 * this one update; without it the brand's setting decides. Returns null when
 * there was nothing to send.
 */
const notifyOrderStatus = async (tenant, order, wanted) => {
  if (!textsFor().status[order.status] || (!order.conversation_id && !wanted)) return null;
  try {
    if (!(wanted ?? (await botSettings.getSettings(tenant)).notify_status)) return null;
  } catch (error) {
    return { sent: false, reason: error.message };
  }
  return tellAboutOrder(tenant, order, (T, number) => [
    T.status[order.status](number),
    order.status === 'shipped' && order.courier && `${T.courier}: ${order.courier}`,
    order.status === 'shipped' && order.tracking_number && `${T.tracking}: ${order.tracking_number}`
  ].filter(Boolean).join('\n'));
};

/** Tell the customer whether their payment arrived. */
const notifyPayment = (tenant, order) =>
  tellAboutOrder(tenant, order, (T, number) => (order.payment_status === 'paid' ? T.paid(number) : T.payAgain(number)));

module.exports = {
  handleInbound,
  sendAgentReply,
  notifyOrderStatus,
  notifyPayment,
  loadChannel,
  handleStatus,
  sendText,
  splitText
};
