const supabase = require('../config/supabase');
const webhookService = require('./webhookService');
const alertService = require('./alertService');
const { textsFor } = require('./botTexts');

/**
 * Complaint tickets and handing conversations to a person.
 *
 * After the bot has understood a customer message, applyOutcome():
 *   - opens a ticket for a complaint (or adds to the conversation's open one),
 *   - decides whether a person must take over (the escalation rules below),
 *   - and if so pauses the bot for that conversation.
 *
 * While a conversation is paused the bot stays silent; staff answer from the
 * Inbox. Resolving the last open ticket turns the bot back on.
 */

const NEGATIVE_STREAK = 3; // this many negative customer messages in a row -> a person takes over
const SEVERITY_RANK = { low: 0, medium: 1, high: 2 };
const CATEGORIES = ['delivery', 'product_quality', 'wrong_item', 'payment_refund', 'pricing', 'service', 'human_request', 'other'];

// Customer asks for a person, in English or Roman Urdu. Checked in code so it
// works even when the AI labels the message differently.
const HUMAN_REQUEST_PATTERN = /\b(human|real person|a person|agent|representative|customer (care|service|support)|manager|operator|call me|insaan|banda|kisi se baat)\b/i;
// Customer signals the problem is solved
const THANKS_PATTERN = /\b(thanks?|thank you|thx|ty|shukriya|shukria|solved|resolved|sorted|got it|that helps|perfect)\b/i;

const now = () => new Date().toISOString();

const fail = (error, what) => {
  throw new Error(error.message || `Failed to ${what}`);
};

const getOpenTicket = async (conversationId) => {
  const { data, error } = await supabase
    .from('tickets')
    .select('*')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(5);
  if (error) fail(error, 'load tickets');
  return (data || []).find((t) => t.status !== 'resolved') || null;
};

/** True if the customer's last NEGATIVE_STREAK messages (this one included) were all negative. */
const hasNegativeStreak = async (conversationId) => {
  const { data, error } = await supabase
    .from('chatbot_messages')
    .select('sentiment, direction, created_at')
    .eq('conversation_id', conversationId)
    .eq('direction', 'incoming')
    .order('created_at', { ascending: false })
    .limit(NEGATIVE_STREAK);
  if (error) fail(error, 'load messages');
  return (data || []).length === NEGATIVE_STREAK && data.every((m) => m.sentiment === 'negative');
};

/**
 * The escalation rules. Returns the reason a person is needed, or null.
 */
const escalationReason = async ({ outcome, body, conversation }) => {
  const complaint = outcome.complaint;
  // Place names can match the pattern (Banda Daud Shah), so not while giving an address
  const asked = outcome.intent !== 'give_address' && HUMAN_REQUEST_PATTERN.test(body);
  if (outcome.intent === 'human_request' || asked) return 'Customer asked to talk to a person';
  if (complaint?.needs_human) return complaint.reason ? `AI flagged: ${complaint.reason}` : 'AI flagged that a person is needed';
  if (complaint?.category === 'payment_refund') return 'Refund or payment issue';
  if (complaint?.severity === 'high') return 'High-severity complaint';
  if (complaint && outcome.knowledgeFound === false) return "The bot had no information to answer this complaint";
  if (await hasNegativeStreak(conversation.id)) return `${NEGATIVE_STREAK} unhappy messages in a row`;
  return null;
};

const setPaused = async (conversationId, paused, reason = null) => {
  const { error } = await supabase
    .from('chatbot_conversations')
    .update(paused
      ? { bot_paused: true, paused_at: now(), paused_reason: reason }
      : { bot_paused: false, paused_at: null, paused_reason: null })
    .eq('id', conversationId);
  if (error) fail(error, 'update conversation');
};

const createTicket = async (fields) => {
  const { data, error } = await supabase.from('tickets').insert([fields]).select().single();
  if (error) {
    // Another message opened one at the same moment: use that one
    if (error.code === '23505') return getOpenTicket(fields.conversation_id);
    fail(error, 'create ticket');
  }
  webhookService.emit(data.user_uuid, 'ticket.created', data);
  return data;
};

const updateTicket = async (id, patch) => {
  const { data, error } = await supabase.from('tickets').update(patch).eq('id', id).select().single();
  if (error) fail(error, 'update ticket');
  // Every escalation and resolution goes through here
  if (patch.needs_human === true) {
    webhookService.emit(data.user_uuid, 'ticket.escalated', data);
    alertService.needsPerson(data);
  }
  if (patch.status === 'resolved') webhookService.emit(data.user_uuid, 'ticket.resolved', data);
  return data;
};

/**
 * Apply the bot's understanding of one customer message to tickets and handoff.
 *
 * @returns {{ ticket: object|null, escalated: boolean, reply: string }}
 *   `reply` is what to send the customer (the bot's reply, or the handoff message).
 */
const applyOutcome = async ({ tenant, conversation, message, outcome, body }) => {
  const complaint = outcome.complaint;
  let ticket = await getOpenTicket(conversation.id);

  // A customer thanking us closes a complaint the bot was handling on its own
  if (ticket && !ticket.needs_human && !complaint && outcome.sentiment !== 'negative' && THANKS_PATTERN.test(body)) {
    await updateTicket(ticket.id, { status: 'resolved', resolved_at: now(), resolved_by: 'bot', resolution_note: 'Customer confirmed it was sorted' });
    ticket = null;
  }

  const reason = await escalationReason({ outcome, body, conversation });

  if (complaint) {
    const category = CATEGORIES.includes(complaint.category) ? complaint.category : 'other';
    const severity = SEVERITY_RANK[complaint.severity] !== undefined ? complaint.severity : 'medium';
    if (ticket) {
      const patch = {};
      if (SEVERITY_RANK[severity] > SEVERITY_RANK[ticket.severity]) patch.severity = severity;
      if (ticket.category === 'human_request' || ticket.category === 'other') {
        patch.category = category;
        patch.summary = String(complaint.summary || ticket.summary).slice(0, 500);
      }
      if (Object.keys(patch).length) ticket = await updateTicket(ticket.id, patch);
    } else {
      ticket = await createTicket({
        user_uuid: tenant,
        conversation_id: conversation.id,
        contact_phone: conversation.contact_phone,
        contact_name: conversation.contact_name || null,
        source_message_id: message.id,
        category,
        summary: String(complaint.summary || body).slice(0, 500),
        severity
      });
    }
  }

  if (!reason) {
    return { ticket, escalated: false, reply: outcome.text };
  }

  if (!ticket) {
    ticket = await createTicket({
      user_uuid: tenant,
      conversation_id: conversation.id,
      contact_phone: conversation.contact_phone,
      contact_name: conversation.contact_name || null,
      source_message_id: message.id,
      category: 'human_request',
      summary: String(body).slice(0, 500),
      severity: 'medium'
    });
  }
  if (!ticket.needs_human) {
    ticket = await updateTicket(ticket.id, { needs_human: true, escalation_reason: reason, escalated_at: now() });
  }
  await setPaused(conversation.id, true, reason);
  console.log(`🙋 ${tenant}: conversation with ${conversation.contact_phone} handed to a person (${reason})`);

  // Keep the bot's apology for a complaint, and word of an order it just placed; then explain the handoff
  const { handoff } = textsFor(conversation.language);
  const reply = (complaint || outcome.order) && outcome.text ? `${outcome.text}\n\n${handoff}` : handoff;
  return { ticket, escalated: true, reply };
};

// ---------------------------------------------------------------------------
// Staff actions (Inbox)
// ---------------------------------------------------------------------------

/** Called when a person replies: the ticket is now being worked on. */
const recordAgentReply = async (conversationId) => {
  const ticket = await getOpenTicket(conversationId);
  if (!ticket) return null;
  const patch = {};
  if (!ticket.first_response_at) patch.first_response_at = now();
  if (ticket.status === 'open') patch.status = 'in_progress';
  return Object.keys(patch).length ? updateTicket(ticket.id, patch) : ticket;
};

/**
 * Resolve a ticket (by a person). Turns the bot back on for the conversation
 * when no other ticket there is still open. Returns null if not found.
 */
const resolveTicket = async (tenant, ticketId, note = null) => {
  const { data: ticket, error } = await supabase
    .from('tickets')
    .select('*')
    .eq('id', ticketId)
    .eq('user_uuid', tenant)
    .maybeSingle();
  if (error) {
    if (error.code === '22P02') return null;
    fail(error, 'load ticket');
  }
  if (!ticket) return null;
  if (ticket.status === 'resolved') return ticket;

  const resolved = await updateTicket(ticket.id, {
    status: 'resolved',
    resolved_at: now(),
    resolved_by: 'agent',
    resolution_note: note ? String(note).slice(0, 1000) : null
  });
  if (!(await getOpenTicket(ticket.conversation_id))) {
    await setPaused(ticket.conversation_id, false);
  }
  return resolved;
};

/** List tickets for the dashboard. status: open | in_progress | resolved | unresolved | all */
const listTickets = async (tenant, { status = 'unresolved', needsHuman } = {}) => {
  let query = supabase.from('tickets').select('*').eq('user_uuid', tenant);
  if (['open', 'in_progress', 'resolved'].includes(status)) query = query.eq('status', status);
  if (status === 'unresolved') query = query.neq('status', 'resolved');
  if (needsHuman !== undefined) query = query.eq('needs_human', needsHuman);
  const { data, error } = await query.order('created_at', { ascending: false }).limit(500);
  if (error) fail(error, 'load tickets');
  return data || [];
};

/**
 * Bot-handled complaints with no customer reply for a day are closed as
 * resolved by the bot. Runs periodically from server.js.
 */
const AUTO_RESOLVE_AFTER_MS = 24 * 60 * 60 * 1000;
const autoResolveStale = async () => {
  const { data, error } = await supabase
    .from('tickets')
    .select('id, conversation_id, created_at, status, needs_human')
    .eq('needs_human', false)
    .eq('status', 'open')
    .order('created_at', { ascending: true })
    .limit(500);
  if (error) fail(error, 'load tickets');
  let closed = 0;
  for (const ticket of data || []) {
    const { data: conv } = await supabase
      .from('chatbot_conversations')
      .select('last_inbound_at')
      .eq('id', ticket.conversation_id)
      .maybeSingle();
    const lastActivity = new Date(conv?.last_inbound_at || ticket.created_at).getTime();
    if (Date.now() - lastActivity > AUTO_RESOLVE_AFTER_MS) {
      await updateTicket(ticket.id, { status: 'resolved', resolved_at: now(), resolved_by: 'bot', resolution_note: 'No reply from the customer for 24 hours' });
      closed++;
    }
  }
  if (closed) console.log(`🧹 Auto-resolved ${closed} bot-handled complaint(s) with no reply for 24h`);
  return closed;
};

module.exports = {
  applyOutcome,
  recordAgentReply,
  resolveTicket,
  listTickets,
  getOpenTicket,
  setPaused,
  autoResolveStale,
  escalationReason,
  HUMAN_REQUEST_PATTERN,
  THANKS_PATTERN
};
