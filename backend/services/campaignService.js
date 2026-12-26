const supabase = require('../config/supabase');
const cloudApi = require('./transports/cloudApi');
const whatsappAccountService = require('./whatsappAccountService');
const contactService = require('./contactService');
const templateService = require('./templateService');
const { fetchAll } = require('./dbUtil');
const webhookService = require('./webhookService');
const billing = require('./billingService');

/**
 * Marketing campaigns ("sales messages to all customers of a brand").
 *
 * Creating a campaign stores one recipient row per subscribed contact in the
 * audience. A worker in this process sends queued rows at a fixed rate with
 * an approved MARKETING template; Meta's delivery receipts then move each row
 * to sent / delivered / read / failed.
 *
 * Only the Cloud API is used: broadcasting through the QR (Baileys)
 * connection would get the number banned.
 */

const SEND_RATE = Math.max(1, Math.min(80, Number(process.env.CAMPAIGN_SEND_RATE) || 20)); // messages per second
const TICK_MS = 1000;
const MAX_RECIPIENTS = 100000;
const MAX_PARAM_LENGTH = 1000;
const PLAN_USED_UP = 'Your plan has no messages left. Get more under Plan and billing, then resume.';
const STATUS_RANK = { queued: 0, sending: 1, sent: 2, delivered: 3, read: 4 };

const userError = (message, status = 400) => Object.assign(new Error(message), { status });
const now = () => new Date().toISOString();

const check = async (query, what) => {
  const { data, error } = await query;
  if (error) throw new Error(error.message || `Failed to ${what}`);
  return data;
};

/** "{name}" in a value is replaced with the contact's name. */
const fillParams = (params, contact) =>
  // WhatsApp refuses a value with line breaks, tabs or many spaces in a row
  params.map((p) => String(p).replace(/\{name\}/gi, () => (contact.name || '').trim() || 'there').replace(/\s+/g, ' ').slice(0, MAX_PARAM_LENGTH));

const cleanAudience = (audience = {}) => {
  const out = {};
  const tags = contactService.cleanTags(audience.tags || []);
  if (tags.length) out.tags = tags;
  const days = Number(audience.last_seen_days);
  if (Number.isInteger(days) && days > 0 && days <= 3650) out.last_seen_days = days;
  return out;
};

const requireCloudAccount = async (tenant) => {
  const account = await whatsappAccountService.getAccountForTenant(tenant);
  if (!account || account.status !== 'active') {
    throw userError(
      'Campaigns need a WhatsApp Business number (Cloud API). The QR connection is for demos only: broadcasting through it gets numbers banned.',
      409
    );
  }
  return account;
};

/** How many contacts a campaign would reach. */
const previewAudience = async (tenant, audience) => {
  const contacts = await contactService.audienceContacts(tenant, cleanAudience(audience));
  return { count: contacts.length, sample: contacts.slice(0, 5).map((c) => ({ name: c.name, phone: c.phone })) };
};

/**
 * Validate and create a campaign; it starts sending straight away.
 * input: { name, template_name, template_language, body_params: string[], audience }
 */
const createCampaign = async (tenant, input, createdBy) => {
  const name = String(input?.name || '').trim();
  if (!name || name.length > 120) throw userError('Give the campaign a name (up to 120 characters).');

  await requireCloudAccount(tenant);

  const template = await templateService.getTemplate(tenant, String(input?.template_name || ''), String(input?.template_language || ''));
  if (!template) throw userError('Template not found. Sync your templates from Meta and pick one from the list.');
  if (template.status !== 'APPROVED') throw userError(`Template "${template.name}" is ${template.status || 'not approved'}; only approved templates can be sent.`);
  if (template.category !== 'MARKETING') throw userError(`Template "${template.name}" is a ${template.category} template; campaigns must use a MARKETING template.`);

  const params = Array.isArray(input?.body_params) ? input.body_params.map((p) => String(p ?? '').trim()) : [];
  if (params.length !== template.param_count || params.some((p) => !p)) {
    throw userError(`This template needs ${template.param_count} value(s) for its placeholders.`);
  }
  if (params.some((p) => p.length > MAX_PARAM_LENGTH)) throw userError('A placeholder value is too long.');

  const audience = cleanAudience(input?.audience);
  const contacts = await contactService.audienceContacts(tenant, audience);
  if (!contacts.length) throw userError('No subscribed contacts match this audience.');
  if (contacts.length > MAX_RECIPIENTS) throw userError(`A campaign can reach at most ${MAX_RECIPIENTS} contacts.`);

  const left = await billing.messagesLeft(tenant);
  if (contacts.length > left) {
    throw userError(`This campaign needs ${contacts.length} messages, but your plan has ${left} left. Choose a smaller audience, or get more under Plan and billing.`, 402);
  }

  const campaign = await check(
    supabase.from('campaigns').insert([{
      user_uuid: tenant,
      name,
      template_name: template.name,
      template_language: template.language,
      template_body: template.body_text,
      body_params: params,
      audience,
      // Not 'sending' yet: the worker would see an empty queue and call it finished
      status: 'paused',
      status_reason: 'Being prepared',
      recipient_count: contacts.length,
      created_by: createdBy || null
    }]).select().single(),
    'create campaign'
  );

  const rows = contacts.map((c) => ({
    campaign_id: campaign.id,
    user_uuid: tenant,
    contact_id: c.id,
    phone: c.phone,
    name: c.name || null,
    status: 'queued'
  }));
  let started;
  try {
    for (let i = 0; i < rows.length; i += 500) {
      await check(supabase.from('campaign_recipients').insert(rows.slice(i, i + 500)), 'queue recipients');
    }
    started = await check(supabase.from('campaigns').update({ status: 'sending', status_reason: null }).eq('id', campaign.id).select().single(), 'start campaign');
  } catch (error) {
    // Never half a campaign: nothing was sent, and it can't be resumed
    await supabase.from('campaigns').update({ status: 'cancelled', status_reason: 'It could not be prepared. Nobody was messaged.', completed_at: now() }).eq('id', campaign.id);
    throw error;
  }
  console.log(`📣 ${tenant}: campaign "${name}" queued for ${rows.length} contacts`);
  kick();
  return started;
};

const getCampaign = async (tenant, id) => {
  const { data, error } = await supabase.from('campaigns').select('*').eq('id', id).eq('user_uuid', tenant).maybeSingle();
  if (error) {
    if (error.code === '22P02') return null;
    throw new Error(error.message);
  }
  return data;
};

const countsFor = async (campaignId) => {
  const rows = await fetchAll(
    () => supabase.from('campaign_recipients').select('id, status').eq('campaign_id', campaignId).order('id', { ascending: true }),
    { max: MAX_RECIPIENTS, what: 'recipients' }
  );
  const counts = { queued: 0, sending: 0, sent: 0, delivered: 0, read: 0, failed: 0, skipped: 0 };
  for (const r of rows || []) counts[r.status] = (counts[r.status] || 0) + 1;
  // "Delivered" includes read; "sent" includes delivered and read
  const read = counts.read;
  const delivered = counts.delivered + read;
  const sent = counts.sent + delivered;
  const attempted = sent + counts.failed;
  return {
    total: rows.length,
    pending: counts.queued + counts.sending,
    sent,
    delivered,
    read,
    failed: counts.failed,
    skipped: counts.skipped,
    delivery_rate: sent ? Math.round((delivered / sent) * 1000) / 10 : null,
    read_rate: delivered ? Math.round((read / delivered) * 1000) / 10 : null,
    failure_rate: attempted ? Math.round((counts.failed / attempted) * 1000) / 10 : null
  };
};

const listCampaigns = async (tenant) => {
  const campaigns = await check(
    supabase.from('campaigns').select('*').eq('user_uuid', tenant).order('created_at', { ascending: false }).limit(100),
    'load campaigns'
  );
  return Promise.all((campaigns || []).map(async (c) => ({ ...c, stats: await countsFor(c.id) })));
};

const campaignDetail = async (tenant, id) => {
  const campaign = await getCampaign(tenant, id);
  if (!campaign) return null;
  const [stats, failures] = await Promise.all([
    countsFor(campaign.id),
    check(
      supabase.from('campaign_recipients').select('phone, name, error, status, failed_at')
        .eq('campaign_id', campaign.id).eq('status', 'failed').order('failed_at', { ascending: false }).limit(50),
      'load failures'
    )
  ]);
  return { ...campaign, stats, recent_failures: failures || [] };
};

/** pause | resume | cancel */
const changeStatus = async (tenant, id, action) => {
  const campaign = await getCampaign(tenant, id);
  if (!campaign) return null;
  const allowed = {
    pause: ['sending'],
    resume: ['paused'],
    cancel: ['sending', 'paused']
  }[action];
  if (!allowed) throw userError('Unknown action');
  if (!allowed.includes(campaign.status)) throw userError(`A ${campaign.status} campaign can't be ${action === 'cancel' ? 'cancelled' : `${action}d`}.`, 409);

  if (action === 'resume') {
    await requireCloudAccount(tenant);
    if (await billing.messagesLeft(tenant) <= 0) throw userError(PLAN_USED_UP, 402);
  }
  const patch = action === 'pause'
    ? { status: 'paused', status_reason: 'Paused by you' }
    : action === 'resume'
      ? { status: 'sending', status_reason: null }
      : { status: 'cancelled', status_reason: 'Cancelled by you', completed_at: now() };
  const updated = await check(supabase.from('campaigns').update(patch).eq('id', campaign.id).select().single(), 'update campaign');
  if (action === 'cancel') {
    await check(
      supabase.from('campaign_recipients').update({ status: 'skipped', error: 'Campaign cancelled' }).eq('campaign_id', campaign.id).eq('status', 'queued'),
      'skip recipients'
    );
  }
  if (action === 'resume') kick();
  return updated;
};

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

const stopCampaign = async (campaign, status, reason) => {
  const changed = await check(
    supabase.from('campaigns').update({ status, status_reason: reason, ...(status === 'completed' ? { completed_at: now() } : {}) })
      .eq('id', campaign.id).eq('status', 'sending').select(),
    'update campaign'
  );
  if (!changed.length) return; // the owner paused or cancelled it in the meantime
  console.log(`📣 Campaign "${campaign.name}" (${campaign.user_uuid}) ${status}: ${reason}`);
  if (status === 'completed') {
    const stats = await countsFor(campaign.id).catch(() => null);
    webhookService.emit(campaign.user_uuid, 'campaign.completed', {
      id: campaign.id,
      name: campaign.name,
      template_name: campaign.template_name,
      started_at: campaign.started_at,
      completed_at: now(),
      stats
    });
  }
};

const sendOne = async (campaign, account, accessToken, recipient) => {
  // Claim the row so it's sent once even if two workers overlap
  const claimed = await check(
    supabase.from('campaign_recipients').update({ status: 'sending' }).eq('id', recipient.id).eq('status', 'queued').select(),
    'claim recipient'
  );
  if (!claimed || !claimed.length) return 'skipped';

  // Consent is checked again at send time: they may have replied STOP since
  const contact = await contactService.getContact(campaign.user_uuid, recipient.phone);
  if (!contact || !contact.opted_in || contact.opted_out_at) {
    await supabase.from('campaign_recipients').update({ status: 'skipped', error: 'Unsubscribed' }).eq('id', recipient.id);
    return 'skipped';
  }

  if (!await billing.use(campaign.user_uuid)) {
    await supabase.from('campaign_recipients').update({ status: 'queued' }).eq('id', recipient.id);
    return 'stop_plan';
  }

  try {
    const { externalId } = await cloudApi.sendTemplate(account, accessToken, recipient.phone, {
      name: campaign.template_name,
      language: campaign.template_language,
      bodyParams: fillParams(campaign.body_params || [], contact)
    });
    await supabase.from('campaign_recipients').update({ status: 'sent', external_id: externalId, sent_at: now(), error: null }).eq('id', recipient.id);
    return 'sent';
  } catch (error) {
    await billing.giveBack(campaign.user_uuid);
    if (error.isRateLimited) {
      // Put it back; try again next round
      await supabase.from('campaign_recipients').update({ status: 'queued' }).eq('id', recipient.id);
      return 'rate_limited';
    }
    await supabase.from('campaign_recipients')
      .update({ status: 'failed', error: `${error.code || ''} ${error.message}`.trim().slice(0, 500), failed_at: now() })
      .eq('id', recipient.id);
    if (error.isMarketingOptOut) {
      await contactService.setOptOut(campaign.user_uuid, recipient.phone, true, 'Turned off marketing messages in WhatsApp');
    }
    if (error.isAuthError) return 'stop_auth';
    if (error.isTemplateError) return 'stop_template';
    return 'failed';
  }
};

/** Send up to `budget` messages of one campaign. Returns how many were attempted. */
const runCampaign = async (campaign, budget) => {
  const account = await whatsappAccountService.getAccountForTenant(campaign.user_uuid);
  if (!account || account.status !== 'active') {
    await stopCampaign(campaign, 'paused', 'The WhatsApp Business number was disconnected');
    return 0;
  }
  const accessToken = whatsappAccountService.getAccessToken(account);

  const queued = await check(
    supabase.from('campaign_recipients').select('id, phone, name').eq('campaign_id', campaign.id).eq('status', 'queued')
      .order('created_at', { ascending: true }).limit(budget),
    'load queue'
  );
  if (!queued.length) {
    const inFlight = await check(
      supabase.from('campaign_recipients').select('id').eq('campaign_id', campaign.id).eq('status', 'sending').limit(1),
      'load queue'
    );
    if (!inFlight.length) await stopCampaign(campaign, 'completed', 'All messages sent');
    return 0;
  }

  let attempted = 0;
  for (const recipient of queued) {
    const result = await sendOne(campaign, account, accessToken, recipient);
    attempted++;
    if (result === 'rate_limited') break;
    if (result === 'stop_plan') {
      await stopCampaign(campaign, 'paused', PLAN_USED_UP);
      break;
    }
    if (result === 'stop_auth') {
      await stopCampaign(campaign, 'paused', 'Meta rejected the access token. Update the connected number, then resume.');
      break;
    }
    if (result === 'stop_template') {
      await stopCampaign(campaign, 'paused', 'Meta refused the template (it may have been paused, changed or deleted). Check it in WhatsApp Manager.');
      break;
    }
  }
  return attempted;
};

let running = false;
let timer = null;

/** One worker round: share SEND_RATE messages across the campaigns that are sending. */
const tick = async () => {
  if (running) return;
  running = true;
  try {
    const sending = await check(
      supabase.from('campaigns').select('*').eq('status', 'sending').order('started_at', { ascending: true }).limit(20),
      'load campaigns'
    );
    if (!sending.length) return;
    const share = Math.max(1, Math.floor(SEND_RATE / sending.length));
    for (const campaign of sending) {
      try {
        await runCampaign(campaign, share);
      } catch (error) {
        console.error(`❌ Campaign ${campaign.id} round failed:`, error.message);
      }
    }
  } catch (error) {
    console.error('❌ Campaign worker:', error.message);
  } finally {
    running = false;
  }
};

/** Run a round now (after creating or resuming), without waiting for the timer. */
const kick = () => {
  setImmediate(() => tick().catch(() => {}));
};

/**
 * Start the worker. Rows left "sending" by a crash or restart may or may not
 * have reached WhatsApp, so they're marked failed rather than sent twice.
 */
const startWorker = async () => {
  if (timer) return;
  try {
    const stuck = await check(
      supabase.from('campaign_recipients').update({ status: 'failed', error: 'Interrupted by a server restart; not resent to avoid duplicates', failed_at: now() })
        .eq('status', 'sending').select('id'),
      'recover recipients'
    );
    if (stuck?.length) console.warn(`⚠️ ${stuck.length} campaign message(s) interrupted by a restart were marked failed`);
  } catch (error) {
    console.error('❌ Campaign recovery:', error.message);
  }
  timer = setInterval(() => tick().catch(() => {}), TICK_MS);
  timer.unref();
  console.log(`📣 Campaign worker started (${SEND_RATE} messages/second)`);
};

const stopWorker = () => {
  if (timer) clearInterval(timer);
  timer = null;
};

/**
 * Apply a Meta delivery receipt to a campaign message. Returns true if the
 * wamid belonged to a campaign.
 */
const handleStatus = async ({ tenant, externalId, status, timestamp, errors }) => {
  const { data: row, error } = await supabase
    .from('campaign_recipients')
    .select('id, status, phone')
    .eq('user_uuid', tenant)
    .eq('external_id', externalId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!row) return false;
  if (row.status === 'failed' || row.status === 'skipped') return true;

  const at = timestamp ? new Date(Number(timestamp) * 1000).toISOString() : now();
  if (status === 'failed') {
    const first = Array.isArray(errors) ? errors[0] : null;
    await supabase.from('campaign_recipients').update({
      status: 'failed',
      failed_at: at,
      error: first ? `${first.code || ''} ${first.title || first.message || ''}`.trim() : 'Delivery failed'
    }).eq('id', row.id);
    if (first && Number(first.code) === cloudApi.ERROR_MARKETING_OPTED_OUT) {
      await contactService.setOptOut(tenant, row.phone, true, 'Turned off marketing messages in WhatsApp');
    }
    return true;
  }
  if (!(status in STATUS_RANK) || STATUS_RANK[status] <= STATUS_RANK[row.status]) return true;
  const patch = { status };
  if (status === 'delivered' || status === 'read') patch.delivered_at = at;
  if (status === 'read') patch.read_at = at;
  await supabase.from('campaign_recipients').update(patch).eq('id', row.id);
  return true;
};

module.exports = {
  createCampaign,
  previewAudience,
  listCampaigns,
  campaignDetail,
  changeStatus,
  handleStatus,
  startWorker,
  stopWorker,
  tick,
  fillParams,
  SEND_RATE
};
