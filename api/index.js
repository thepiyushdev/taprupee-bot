import express from 'express';
import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';

const app = express();
app.use(express.json());

const BOT_TOKEN = process.env.BOT_TOKEN || '';
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const APP_URL = (process.env.APP_URL || '').replace(/\/$/, '');

const DEFAULT_ZONE_ID = '10904838';
const DEFAULT_SDK_URL = 'https://libtl.com/sdk.js';
const DEFAULT_DIRECT_LINK = 'https://uplcm.com/4/9370719';
const DEFAULT_GROUP_USERNAME = '@TapRupees';
const DEFAULT_GROUP_URL = 'https://t.me/TapRupees';

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
let cachedBotUsername = '';

async function tgApi(method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return res.json();
}

async function getBotUsername() {
  if (cachedBotUsername) return cachedBotUsername;
  const me = await tgApi('getMe', {}).catch(() => null);
  if (me?.ok && me?.result?.username) cachedBotUsername = me.result.username;
  return cachedBotUsername || 'TapRupeeBot_bot';
}

function verifyInitData(initData) {
  if (!initData || !BOT_TOKEN) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');

    const dataCheckString = Array.from(params.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');

    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const computedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

    if (computedHash !== hash) return null;
    const userStr = params.get('user');
    return userStr ? JSON.parse(userStr) : null;
  } catch {
    return null;
  }
}

async function getSettings() {
  const { data } = await supabase.from('settings').select('key, value');
  const map = {};
  (data || []).forEach(row => { map[row.key] = row.value; });
  return map;
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

async function checkGroupJoined(telegramId, settings) {
  const raw = (settings?.required_group || DEFAULT_GROUP_USERNAME).trim();
  const chatId = raw.startsWith('@') || raw.startsWith('-100') ? raw : `@${raw}`;
  const cleanHandle = chatId.replace(/^@/, '');
  const url = settings?.required_group_url || (chatId.startsWith('-100') ? DEFAULT_GROUP_URL : `https://t.me/${cleanHandle}`);

  try {
    const res = await tgApi('getChatMember', { chat_id: chatId, user_id: telegramId });
    const status = res?.result?.status;
    const isMember = res?.ok && (
      ['creator', 'administrator', 'member'].includes(status) ||
      (status === 'restricted' && res?.result?.is_member !== false)
    );
    return { joined: Boolean(isMember), username: chatId, url };
  } catch {
    return { joined: false, username: chatId, url };
  }
}

async function resolveValidReferrer(tgId, rawRef) {
  if (!rawRef) return null;
  const clean = String(rawRef).trim().replace(/^ref_/i, '');
  const parsed = parseInt(clean, 10);
  if (isNaN(parsed) || parsed === tgId) return null;

  const { data: refUser } = await supabase
    .from('users')
    .select('telegram_id, referred_by')
    .eq('telegram_id', parsed)
    .maybeSingle();

  if (!refUser || refUser.referred_by === tgId) return null;
  return parsed;
}

async function notifyRefPending(referrerId, firstName, username, threshold) {
  const handle = username ? ` (@${username})` : '';
  await tgApi('sendMessage', {
    chat_id: referrerId,
    text: `New Referral Joined!\n\nFriend: ${firstName || 'User'}${handle}\nStatus: Pending\n\nThis referral will be automatically approved once they earn ₹${threshold}.`
  }).catch(() => {});
}

async function notifyRefApproved(referrerId, firstName, username) {
  const handle = username ? ` (@${username})` : '';
  await tgApi('sendMessage', {
    chat_id: referrerId,
    text: `Referral Approved!\n\nFriend: ${firstName || 'User'}${handle}\nStatus: Approved\n\nYour friend has reached the earning milestone and is now counted as a verified referral.`
  }).catch(() => {});
}

async function checkForceJoin(telegramId, settings) {
  if (settings.force_join_enabled !== 'true') return { joined: true, missing: [] };
  let channels = [];
  try { channels = JSON.parse(settings.force_join_channels || '[]'); } catch { channels = []; }
  if (!channels.length) return { joined: true, missing: [] };

  const missing = [];
  for (const ch of channels) {
    const chatId = ch.startsWith('@') || ch.startsWith('-100') ? ch : `@${ch}`;
    const res = await tgApi('getChatMember', { chat_id: chatId, user_id: telegramId });
    const status = res?.result?.status;
    if (!res?.ok || ['left', 'kicked'].includes(status)) {
      missing.push(ch);
    }
  }
  return { joined: missing.length === 0, missing };
}

function requireUser(req, res, next) {
  const initData = req.headers['x-telegram-init-data'] || req.body?.initData;
  const tgUser = verifyInitData(initData);
  if (!tgUser?.id) return res.status(401).json({ error: 'Invalid Telegram session' });
  req.tgUser = tgUser;
  next();
}

function requireAdmin(req, res, next) {
  const pass = req.headers['x-admin-password'];
  if (!ADMIN_PASSWORD || pass !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized admin access' });
  }
  next();
}

app.post('/api/webhook', async (req, res) => {
  try {
    const msg = req.body?.message;
    if (!msg?.from?.id) return res.json({ ok: true });

    const tgId = msg.from.id;
    const firstName = msg.from.first_name || 'User';
    const username = msg.from.username || '';
    const text = (msg.text || '').trim();

    if (text.startsWith('/start')) {
      const parts = text.split(/\s+/);
      const rawRef = parts[1] || '';
      const settings = await getSettings();
      const threshold = parseFloat(settings.ref_verify_earning || '30');
      const minW = parseFloat(settings.min_withdraw_upi || '30');
      const groupUrl = settings.required_group_url || DEFAULT_GROUP_URL;

      const { data: existing } = await supabase
        .from('users')
        .select('telegram_id, referred_by, total_ads_watched')
        .eq('telegram_id', tgId)
        .maybeSingle();

      if (!existing) {
        const validRef = await resolveValidReferrer(tgId, rawRef);
        await supabase.from('users').insert({
          telegram_id: tgId,
          username,
          first_name: firstName,
          referred_by: validRef
        });
        if (validRef) {
          await notifyRefPending(validRef, firstName, username, threshold);
        }
      } else {
        const patch = { is_blocked: false, username, first_name: firstName };
        let attachedRef = null;
        if (!existing.referred_by && (existing.total_ads_watched || 0) === 0 && rawRef) {
          attachedRef = await resolveValidReferrer(tgId, rawRef);
          if (attachedRef) patch.referred_by = attachedRef;
        }
        await supabase.from('users').update(patch).eq('telegram_id', tgId);
        if (attachedRef) {
          await notifyRefPending(attachedRef, firstName, username, threshold);
        }
      }

      const welcomeText =
        `Welcome to TapRupee, ${firstName}!\n\n` +
        `• Watch short ads & earn ₹1 per ad (unlimited daily cycles)\n` +
        `• Withdrawals are LIVE — starting from just ₹${minW} via UPI, Google Play Redeem Code, or USDT (BEP-20)\n\n` +
        `Join our official group to unlock withdrawals, payout updates, and community support:\n${groupUrl}\n\n` +
        `Tap "Start Earning" below to launch the app!`;

      await tgApi('sendMessage', {
        chat_id: tgId,
        text: welcomeText,
        disable_web_page_preview: true,
        reply_markup: {
          inline_keyboard: [
            [{ text: '🚀 Start Earning', web_app: { url: APP_URL } }],
            [{ text: '💬 Join Official Group', url: groupUrl }]
          ]
        }
      });
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('Webhook error:', err);
    res.json({ ok: true });
  }
});

app.post('/api/user/sync', requireUser, async (req, res) => {
  try {
    const tgUser = req.tgUser;
    const ip = getClientIp(req);
    const startParam = req.body?.startParam || '';
    const settings = await getSettings();
    const threshold = parseFloat(settings.ref_verify_earning || '30');

    if (settings.maintenance_mode === 'true') {
      return res.json({ maintenance: true });
    }

    let { data: user } = await supabase
      .from('users')
      .select('*')
      .eq('telegram_id', tgUser.id)
      .maybeSingle();

    if (!user) {
      const validRef = await resolveValidReferrer(tgUser.id, startParam);
      const { data: created, error } = await supabase
        .from('users')
        .insert({
          telegram_id: tgUser.id,
          username: tgUser.username || '',
          first_name: tgUser.first_name || 'User',
          referred_by: validRef,
          ip_address: ip
        })
        .select('*')
        .single();
      if (error) throw error;
      user = created;
      if (validRef) {
        await notifyRefPending(validRef, user.first_name, user.username, threshold);
      }
    } else {
      const patch = {
        ip_address: ip,
        username: tgUser.username || user.username,
        first_name: tgUser.first_name || user.first_name
      };
      let attachedRef = null;
      if (!user.referred_by && (user.total_ads_watched || 0) === 0 && startParam) {
        attachedRef = await resolveValidReferrer(tgUser.id, startParam);
        if (attachedRef) patch.referred_by = attachedRef;
      }
      const { data: updated } = await supabase
        .from('users')
        .update(patch)
        .eq('telegram_id', tgUser.id)
        .select('*')
        .single();
      if (updated) user = updated;
      if (attachedRef) {
        await notifyRefPending(attachedRef, user.first_name, user.username, threshold);
      }
    }

    if (user.is_banned) {
      return res.status(403).json({ banned: true, error: 'Your account has been suspended.' });
    }

    const [forceJoin, groupStatus] = await Promise.all([
      checkForceJoin(tgUser.id, settings),
      checkGroupJoined(tgUser.id, settings)
    ]);

    const { data: refs } = await supabase
      .from('users')
      .select('telegram_id, first_name, total_earned, is_verified_ref')
      .eq('referred_by', tgUser.id);

    const totalRefs = (refs || []).length;
    const verifiedRefs = (refs || []).filter(r => r.is_verified_ref).length;

    const { data: rawWithdrawals } = await supabase
      .from('withdrawals')
      .select('*')
      .eq('telegram_id', tgUser.id)
      .order('created_at', { ascending: false });

    const triggerHours = parseFloat(settings.charity_trigger_hours || '168');
    const nowMs = Date.now();

    const withdrawals = (rawWithdrawals || []).map(w => {
      const hoursElapsed = (nowMs - new Date(w.created_at).getTime()) / (1000 * 60 * 60);
      const showCharity = w.status === 'pending' && (w.force_charity || hoursElapsed >= triggerHours);
      const dayNumber = Math.min(8, Math.floor(hoursElapsed / 24) + 1);
      return {
        id: w.id,
        method: w.method,
        payout_detail: w.payout_detail,
        amount_inr: Number(w.amount_inr),
        display_amount: w.display_amount,
        status: w.status,
        admin_note: w.admin_note || '',
        created_at: w.created_at,
        day_number: dayNumber,
        show_charity: showCharity,
        charity_message: showCharity ? settings.charity_message : null,
        charity_bep20_address: showCharity ? settings.charity_bep20_address : null
      };
    });

    const cooldownSec = parseInt(settings.ad_cooldown_sec || '10', 10);
    let waitSeconds = 0;
    if (user.last_ad_at) {
      const elapsed = (nowMs - new Date(user.last_ad_at).getTime()) / 1000;
      if (elapsed < cooldownSec) waitSeconds = Math.ceil(cooldownSec - elapsed);
    }

    res.json({
      user,
      force_join: forceJoin,
      group_status: groupStatus,
      wait_seconds: waitSeconds,
      referrals: {
        total: totalRefs,
        verified: verifiedRefs,
        required: parseInt(settings.min_verified_refs || '3', 10),
        verify_threshold: threshold,
        list: (refs || []).slice(0, 50)
      },
      withdrawals,
      config: {
        bot_username: await getBotUsername(),
        ad_reward: parseFloat(settings.ad_reward || '1'),
        ad_cooldown_sec: cooldownSec,
        ads_per_task: parseInt(settings.ads_per_task || '5', 10),
        min_withdraw_upi: parseFloat(settings.min_withdraw_upi || '30'),
        min_withdraw_play: parseFloat(settings.min_withdraw_play || '30'),
        min_withdraw_usdt_inr: parseFloat(settings.min_withdraw_usdt_inr || '30'),
        usdt_display_amount: settings.usdt_display_amount || '0.30',
        monetag_zone_id: settings.monetag_zone_id || DEFAULT_ZONE_ID,
        monetag_sdk_url: settings.monetag_sdk_url || DEFAULT_SDK_URL,
        monetag_task_mode: 'direct',
        monetag_direct_link: settings.monetag_direct_link || DEFAULT_DIRECT_LINK
      }
    });
  } catch (err) {
    console.error('Sync error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/user/watch-ad', requireUser, async (req, res) => {
  try {
    const tgId = req.tgUser.id;
    const settings = await getSettings();
    if (settings.maintenance_mode === 'true') return res.status(503).json({ error: 'Maintenance mode active' });

    const { data: user } = await supabase.from('users').select('*').eq('telegram_id', tgId).single();
    if (!user || user.is_banned) return res.status(403).json({ error: 'Account restricted' });

    if (user.task_required) {
      return res.status(400).json({ error: 'Complete the unlock task first to watch more ads.' });
    }

    const cooldownSec = parseInt(settings.ad_cooldown_sec || '10', 10);
    const now = new Date();
    if (user.last_ad_at) {
      const elapsed = (now.getTime() - new Date(user.last_ad_at).getTime()) / 1000;
      if (elapsed < cooldownSec) {
        return res.status(429).json({
          error: 'Cooldown active',
          wait_seconds: Math.ceil(cooldownSec - elapsed)
        });
      }
    }

    const reward = parseFloat(settings.ad_reward || '1');
    const adsPerTask = parseInt(settings.ads_per_task || '5', 10);
    const refVerifyThreshold = parseFloat(settings.ref_verify_earning || '30');

    const wasVerified = Boolean(user.is_verified_ref);
    const newBalance = Number(user.balance) + reward;
    const newTotalEarned = Number(user.total_earned) + reward;
    const newAdsSinceTask = user.ads_since_task + 1;
    const needsTask = newAdsSinceTask >= adsPerTask;
    const nowVerifiedRef = wasVerified || newTotalEarned >= refVerifyThreshold;

    const { data: updated, error } = await supabase
      .from('users')
      .update({
        balance: newBalance,
        total_earned: newTotalEarned,
        total_ads_watched: user.total_ads_watched + 1,
        ads_since_task: newAdsSinceTask,
        task_required: needsTask,
        is_verified_ref: nowVerifiedRef,
        last_ad_at: now.toISOString(),
        ip_address: getClientIp(req)
      })
      .eq('telegram_id', tgId)
      .select('*')
      .single();

    if (error) throw error;

    if (!wasVerified && nowVerifiedRef && user.referred_by) {
      await notifyRefApproved(user.referred_by, user.first_name, user.username);
    }

    res.json({ ok: true, user: updated, wait_seconds: cooldownSec });
  } catch (err) {
    console.error('Watch ad error:', err);
    res.status(500).json({ error: 'Failed to credit ad' });
  }
});

app.post('/api/user/complete-task', requireUser, async (req, res) => {
  try {
    const tgId = req.tgUser.id;
    const { data: user } = await supabase.from('users').select('*').eq('telegram_id', tgId).single();
    if (!user || user.is_banned) return res.status(403).json({ error: 'Account restricted' });

    if (!user.task_required) {
      return res.status(400).json({ error: 'No task pending right now' });
    }

    const { data: updated, error } = await supabase
      .from('users')
      .update({
        task_required: false,
        ads_since_task: 0,
        total_tasks_done: user.total_tasks_done + 1
      })
      .eq('telegram_id', tgId)
      .select('*')
      .single();

    if (error) throw error;
    res.json({ ok: true, user: updated });
  } catch (err) {
    console.error('Task error:', err);
    res.status(500).json({ error: 'Failed to complete task' });
  }
});

app.post('/api/user/withdraw', requireUser, async (req, res) => {
  try {
    const tgId = req.tgUser.id;
    const { method, payout_detail, amount } = req.body || {};
    const settings = await getSettings();

    if (!['upi', 'google_play', 'usdt_bep20'].includes(method)) {
      return res.status(400).json({ error: 'Invalid withdrawal method' });
    }
    if (!payout_detail || String(payout_detail).trim().length < 4) {
      return res.status(400).json({ error: 'Please enter valid payout details' });
    }

    const { data: user } = await supabase.from('users').select('*').eq('telegram_id', tgId).single();
    if (!user || user.is_banned) return res.status(403).json({ error: 'Account restricted' });

    let minInr = 30;
    if (method === 'upi') minInr = parseFloat(settings.min_withdraw_upi || '30');
    else if (method === 'google_play') minInr = parseFloat(settings.min_withdraw_play || '30');
    else if (method === 'usdt_bep20') minInr = parseFloat(settings.min_withdraw_usdt_inr || '30');

    const reqAmount = amount !== undefined && amount !== '' ? Number(amount) : minInr;
    if (isNaN(reqAmount) || reqAmount < minInr) {
      return res.status(400).json({ error: `Minimum withdrawal is ₹${minInr}.` });
    }
    if (Number(user.balance) < reqAmount) {
      return res.status(400).json({ error: 'Insufficient balance.' });
    }

    // Live group check: must be currently inside @TapRupees (if exited, must rejoin)
    const groupStatus = await checkGroupJoined(tgId, settings);
    if (!groupStatus.joined) {
      return res.json({
        ok: false,
        needs_group_join: true,
        group_url: groupStatus.url,
        group_username: groupStatus.username
      });
    }

    let displayAmount = `₹${reqAmount}`;
    if (method === 'google_play') {
      displayAmount = `₹${reqAmount} Redeem Code`;
    } else if (method === 'usdt_bep20') {
      const baseUsdt = parseFloat(settings.usdt_display_amount || '0.30');
      const usdtVal = ((reqAmount / minInr) * baseUsdt).toFixed(2);
      displayAmount = `$${usdtVal} USDT (BEP-20)`;
    }

    const requiredRefs = parseInt(settings.min_verified_refs || '3', 10);
    const { count: verifiedRefs } = await supabase
      .from('users')
      .select('telegram_id', { count: 'exact', head: true })
      .eq('referred_by', tgId)
      .eq('is_verified_ref', true);

    if ((verifiedRefs || 0) < requiredRefs) {
      return res.json({
        ok: false,
        needs_referrals: true,
        verified_refs: verifiedRefs || 0,
        required_refs: requiredRefs
      });
    }

    const { error: balErr } = await supabase
      .from('users')
      .update({ balance: Number(user.balance) - reqAmount })
      .eq('telegram_id', tgId);
    if (balErr) throw balErr;

    const { data: withdrawal, error: wErr } = await supabase
      .from('withdrawals')
      .insert({
        telegram_id: tgId,
        method,
        payout_detail: String(payout_detail).trim(),
        amount_inr: reqAmount,
        display_amount: displayAmount,
        status: 'pending'
      })
      .select('*')
      .single();
    if (wErr) throw wErr;

    res.json({
      ok: true,
      withdrawal,
      message: 'Withdrawal submitted! Expected within 7 days (mostly on Day 7).'
    });
  } catch (err) {
    console.error('Withdraw error:', err);
    res.status(500).json({ error: 'Withdrawal failed' });
  }
});

app.get('/api/admin/dashboard', requireAdmin, async (req, res) => {
  try {
    const settings = await getSettings();
    const triggerHours = parseFloat(settings.charity_trigger_hours || '168');

    const { data: users } = await supabase
      .from('users')
      .select('total_ads_watched, total_tasks_done, is_banned, last_ad_at');

    const { data: withdrawals } = await supabase
      .from('withdrawals')
      .select('status, force_charity, created_at');

    const nowMs = Date.now();
    const dayAgoMs = nowMs - 24 * 60 * 60 * 1000;

    let totalAds = 0, totalTasks = 0, activeToday = 0, bannedUsers = 0;
    (users || []).forEach(u => {
      totalAds += u.total_ads_watched || 0;
      totalTasks += u.total_tasks_done || 0;
      if (u.is_banned) bannedUsers++;
      if (u.last_ad_at && new Date(u.last_ad_at).getTime() >= dayAgoMs) activeToday++;
    });

    let pendingCount = 0, paidCount = 0, charityTriggeredCount = 0;
    (withdrawals || []).forEach(w => {
      if (w.status === 'paid') paidCount++;
      else if (w.status === 'pending') {
        const hrs = (nowMs - new Date(w.created_at).getTime()) / (1000 * 60 * 60);
        if (w.force_charity || hrs >= triggerHours) charityTriggeredCount++;
        else pendingCount++;
      }
    });

    res.json({
      total_users: (users || []).length,
      active_today: activeToday,
      banned_users: bannedUsers,
      total_ads: totalAds,
      total_tasks: totalTasks,
      pending_withdrawals: pendingCount,
      paid_withdrawals: paidCount,
      charity_triggered: charityTriggeredCount
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    const search = (req.query.search || '').trim();
    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const limit = 25;
    const from = (page - 1) * limit;

    let query = supabase
      .from('users')
      .select('*', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(from, from + limit - 1);

    if (search) {
      if (/^\d+$/.test(search)) {
        query = query.eq('telegram_id', parseInt(search, 10));
      } else {
        query = query.or(`username.ilike.%${search}%,first_name.ilike.%${search}%,ip_address.ilike.%${search}%`);
      }
    }

    const { data: users, count, error } = await query;
    if (error) throw error;

    const ips = [...new Set((users || []).map(u => u.ip_address).filter(Boolean))];
    const ipCounts = {};
    if (ips.length) {
      const { data: ipRows } = await supabase
        .from('users')
        .select('ip_address')
        .in('ip_address', ips);
      (ipRows || []).forEach(r => {
        ipCounts[r.ip_address] = (ipCounts[r.ip_address] || 0) + 1;
      });
    }

    const enriched = (users || []).map(u => ({
      ...u,
      ip_accounts_count: u.ip_address ? (ipCounts[u.ip_address] || 1) : 1
    }));

    res.json({ users: enriched, total: count || 0, page });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users/update', requireAdmin, async (req, res) => {
  try {
    const { telegram_id, balance, is_banned, task_required, ads_since_task } = req.body;
    const patch = {};
    if (balance !== undefined) patch.balance = Number(balance);
    if (is_banned !== undefined) patch.is_banned = Boolean(is_banned);
    if (task_required !== undefined) patch.task_required = Boolean(task_required);
    if (ads_since_task !== undefined) patch.ads_since_task = Number(ads_since_task);

    const { data, error } = await supabase
      .from('users')
      .update(patch)
      .eq('telegram_id', telegram_id)
      .select('*')
      .single();
    if (error) throw error;
    res.json({ ok: true, user: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/withdrawals', requireAdmin, async (req, res) => {
  try {
    const filter = req.query.filter || 'all';
    const settings = await getSettings();
    const triggerHours = parseFloat(settings.charity_trigger_hours || '168');

    const { data: rows, error } = await supabase
      .from('withdrawals')
      .select('*, users(username, first_name, ip_address, total_ads_watched, is_banned)')
      .order('created_at', { ascending: false })
      .limit(200);
    if (error) throw error;

    const nowMs = Date.now();
    const enriched = (rows || []).map(w => {
      const hoursElapsed = (nowMs - new Date(w.created_at).getTime()) / (1000 * 60 * 60);
      const isCharity = w.status === 'pending' && (w.force_charity || hoursElapsed >= triggerHours);
      const dayNum = Math.min(8, Math.floor(hoursElapsed / 24) + 1);
      return { ...w, day_number: dayNum, is_charity: isCharity };
    });

    const filtered = enriched.filter(w => {
      if (filter === 'pending') return w.status === 'pending' && !w.is_charity;
      if (filter === 'charity') return w.is_charity;
      if (filter === 'paid') return w.status === 'paid';
      if (filter === 'rejected') return w.status === 'rejected';
      return true;
    });

    res.json({ withdrawals: filtered });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/withdrawals/action', requireAdmin, async (req, res) => {
  try {
    const { ids, action, admin_note, refund } = req.body;
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'No IDs selected' });

    const { data: targetRows } = await supabase.from('withdrawals').select('*').in('id', ids);

    if (action === 'paid') {
      await supabase.from('withdrawals')
        .update({ status: 'paid', force_charity: false, admin_note: admin_note || 'Paid' })
        .in('id', ids);

      for (const w of (targetRows || [])) {
        await tgApi('sendMessage', {
          chat_id: w.telegram_id,
          text: `Your withdrawal of ${w.display_amount} (${w.method.toUpperCase()}) has been approved and paid!${admin_note ? `\nNote: ${admin_note}` : ''}`
        }).catch(() => {});
      }
    } else if (action === 'force_charity') {
      await supabase.from('withdrawals')
        .update({ status: 'pending', force_charity: true })
        .in('id', ids);
    } else if (action === 'reset_timer') {
      await supabase.from('withdrawals')
        .update({ status: 'pending', force_charity: false, created_at: new Date().toISOString() })
        .in('id', ids);
    } else if (action === 'rejected') {
      await supabase.from('withdrawals')
        .update({ status: 'rejected', admin_note: admin_note || 'Rejected' })
        .in('id', ids);

      if (refund) {
        for (const w of (targetRows || [])) {
          if (w.status !== 'rejected') {
            const { data: u } = await supabase.from('users').select('balance').eq('telegram_id', w.telegram_id).single();
            if (u) {
              await supabase.from('users')
                .update({ balance: Number(u.balance) + Number(w.amount_inr) })
                .eq('telegram_id', w.telegram_id);
            }
          }
        }
      }
    }

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/settings', requireAdmin, async (req, res) => {
  res.json(await getSettings());
});

app.post('/api/admin/settings', requireAdmin, async (req, res) => {
  try {
    const entries = Object.entries(req.body || {}).map(([key, value]) => ({
      key,
      value: String(value)
    }));
    if (entries.length) {
      const { error } = await supabase.from('settings').upsert(entries, { onConflict: 'key' });
      if (error) throw error;
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/broadcast', requireAdmin, async (req, res) => {
  try {
    const { message } = req.body;
    if (!message) return res.status(400).json({ error: 'Message required' });

    const { data: users } = await supabase
      .from('users')
      .select('telegram_id')
      .eq('is_blocked', false)
      .eq('is_banned', false);

    let sent = 0, failed = 0;
    const list = users || [];

    for (let i = 0; i < list.length; i += 25) {
      const batch = list.slice(i, i + 25);
      await Promise.all(batch.map(async u => {
        const r = await tgApi('sendMessage', { chat_id: u.telegram_id, text: message });
        if (r?.ok) {
          sent++;
        } else {
          failed++;
          if (r?.error_code === 403) {
            await supabase.from('users').update({ is_blocked: true }).eq('telegram_id', u.telegram_id);
          }
        }
      }));
      if (i + 25 < list.length) await new Promise(r => setTimeout(r, 1100));
    }

    res.json({ ok: true, total: list.length, sent, failed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default app;
