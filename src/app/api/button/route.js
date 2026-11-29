import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { supabaseAdmin as supabase } from '@/lib/supabase-admin';
import { scheduleWebhook } from '@/lib/qstash';
import { checkScheduleConflict } from '@/lib/schedule-conflict';
import { APPLIANCE_IDS, APPLIANCE_NAMES, COFFEE_ID, DISHWASHER_POWER_ON } from '@/lib/constants';
import { getDishwasherPowerState, powerOnDishwasher } from '@/lib/bosch';

/**
 * Physical button endpoint.
 *
 * A Wi-Fi button (Shelly Button, a wired Shelly input, an NFC tag + phone
 * shortcut — anything that can fetch one fixed URL) calls:
 *
 *   GET /api/button?key=<BUTTON_SECRET>&device=milky
 *
 * A press POWERS THE APPLIANCE ON. It never starts a wash. The button stands in
 * for a worn-out power button, so a child leaning on it ten times must cost ten
 * power-on commands and nothing else — not ten wash cycles.
 *
 * For a dishwasher the power-on runs inline and the answer is the real outcome:
 * the person is standing at the machine, so a truthful red light now beats a
 * green one and a retry ten minutes later. The coffee machine keeps its queued
 * multi-step sequence, which cannot be done inline.
 *
 * This replaces a path that ran Tuya cloud -> Google Home routine -> smart plug
 * -> state-change trigger: four clouds in series with no retry and no log, so a
 * single missed hop meant nothing happened and nothing said so.
 *
 * GET on purpose: battery buttons can only be configured with a URL, not with
 * a method and a JSON body. POST is accepted too for callers that can do it.
 *
 * Route Handlers are uncached by default in Next 16, so no route segment
 * config is needed here (and `export const dynamic` is removed entirely once
 * Cache Components is enabled — don't add it back).
 */

/** Constant-time compare of two secrets of any length. */
function secretMatches(given, expected) {
  if (!given || !expected) return false;
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Resolves ?device= to an appliance id. Accepts a short alias (milky / meaty /
 * coffee) or a raw haId, so a new appliance works before constants.js knows it.
 */
function resolveAppliance(raw) {
  const value = (raw || '').trim();
  if (!value) return null;
  const alias = APPLIANCE_IDS[value.toLowerCase()];
  if (alias) return alias;
  if (APPLIANCE_NAMES[value]) return value;
  return null;
}

async function handle(request) {
  const params = new URL(request.url).searchParams;

  // 1. Auth. A deliberately separate secret from CRON_SECRET: this one is
  // typed into a device's config and travels in a query string, so it must not
  // be the key that also drives the queue. No fallback — an unset secret is a
  // configuration error, not a reason to run unauthenticated.
  const secret = process.env.BUTTON_SECRET;
  if (!secret) {
    console.error('BUTTON_SECRET is not configured — refusing the button request.');
    return NextResponse.json(
      { ok: false, error: 'BUTTON_SECRET לא מוגדר בשרת. ראו DEPLOY_NOTES.md.' },
      { status: 503 }
    );
  }

  const bearer = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!secretMatches(params.get('key') || bearer, secret)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  // 2. Which appliance.
  const applianceId = resolveAppliance(params.get('device'));
  if (!applianceId) {
    return NextResponse.json(
      {
        ok: false,
        error: `פרמטר device חסר או לא מוכר. ערכים אפשריים: ${Object.keys(APPLIANCE_IDS).join(', ')}.`,
      },
      { status: 400 }
    );
  }

  const applianceName = APPLIANCE_NAMES[applianceId] || applianceId;
  const isCoffee = applianceId === COFFEE_ID;
  const programKey = isCoffee
    ? (params.get('mode') === 'brew_only' ? 'coffee.brew_only' : 'coffee.full')
    : DISHWASHER_POWER_ON;

  const now = new Date().toISOString();

  // A dishwasher press is answered here and now. Before anything is written:
  // is it already on? Repeated presses are the expected case, not the edge
  // case, and each one must not leave a row behind. A state that cannot be
  // read is not "off" — fall through and let the command decide.
  if (!isCoffee) {
    let state = null;
    try {
      state = await getDishwasherPowerState(applianceId);
    } catch (err) {
      console.warn('Could not read power state before the press:', err?.message || err);
    }

    if (state === 'BSH.Common.EnumType.PowerState.On') {
      return NextResponse.json({
        ok: true,
        already_on: true,
        appliance: applianceName,
        message: `${applianceName} כבר דלוק.`,
      });
    }
  }

  // 3. A double press must not start two runs. Answer 200 anyway: on a button
  // with a status LED, a non-2xx reads as "it didn't work" and invites a third
  // press. "Already queued" is a success from where the finger is standing.
  const conflict = await checkScheduleConflict(applianceId, now);
  if (conflict) {
    console.log(`Button press for ${applianceName} ignored as a duplicate.`);
    return NextResponse.json({ ok: true, duplicate: true, appliance: applianceName, message: conflict });
  }

  // 4. Write the row first, so the press is visible in the dashboard whatever
  // happens next. `options.source` marks it button-initiated; if it ever does
  // reach the queue it gets a short retry window (BUTTON_MAX_RETRIES) rather
  // than the 8 hours a Shabbat schedule gets.
  const { data: schedule, error: dbError } = await supabase
    .from('schedules')
    .insert([{
      scheduled_time: now,
      program_key: programKey,
      appliance_id: applianceId,
      options: { source: 'button' },
      status: 'pending',
    }])
    .select()
    .single();

  if (dbError) {
    console.error('Button press could not be saved:', dbError);
    return NextResponse.json({ ok: false, error: 'שמירת ההפעלה נכשלה.' }, { status: 500 });
  }

  await supabase.from('schedule_events').insert([{
    schedule_id: schedule.id,
    event_type: 'button.pressed',
    details: {
      appliance_id: applianceId,
      appliance_name: applianceName,
      program_key: programKey,
      user_agent: request.headers.get('user-agent') || null,
    },
  }]);

  // 5. Dishwasher: do it now and report what actually happened. The row is
  // resolved either way, so the queue never sees it — except if this request
  // dies between here and the update, which is what the DISHWASHER_POWER_ON
  // branch in /api/process-queue exists to catch.
  //
  // No retry on failure. Powering on is instant and idempotent, and the person
  // is standing at the machine: pressing again is better feedback than a
  // background attempt ten minutes later that nobody is expecting.
  if (!isCoffee) {
    try {
      const outcome = await powerOnDishwasher(applianceId);
      await supabase.from('schedules').update({ status: 'completed', last_error: null }).eq('id', schedule.id);
      await supabase.from('schedule_events').insert([{
        schedule_id: schedule.id,
        event_type: 'dishwasher.power_on.success',
        details: { appliance_id: applianceId, verified: outcome.verified },
      }]);

      return NextResponse.json({
        ok: true,
        id: schedule.id,
        appliance: applianceName,
        verified: outcome.verified,
        message: `${applianceName} נדלק.`,
      });
    } catch (err) {
      const errorType = err?.errorType || 'POWER_ON_FAILED';
      const message = err?.message || String(err);
      console.error(`Button power-on failed for ${applianceName} [${errorType}]:`, message);

      await supabase
        .from('schedules')
        .update({ status: 'failed', last_error: `[${new Date().toISOString()}] [${errorType}] ${message}` })
        .eq('id', schedule.id);
      await supabase.from('schedule_events').insert([{
        schedule_id: schedule.id,
        event_type: 'schedule.failed',
        details: { error_type: errorType, message },
      }]);

      return NextResponse.json(
        { ok: false, id: schedule.id, appliance: applianceName, error_type: errorType, error: message },
        { status: 502 }
      );
    }
  }

  // 6. Coffee: a three-step sequence that cannot run inline. Hand it to the
  // queue. QStash with no delay is the fast path (~1s); if it is down, the row
  // is already 'pending' at a past time, so the 5-minute cron-job.org sweep
  // picks it up. Never fail the press over this.
  const protocol = process.env.NODE_ENV === 'development' ? 'http' : 'https';
  const webhookUrl = `${protocol}://${request.headers.get('host')}/api/process-queue`;

  let dispatch = 'qstash';
  try {
    const queued = await scheduleWebhook(webhookUrl, now, { schedule_id: schedule.id, source: 'qstash_button' });
    if (!queued) dispatch = 'cron_fallback_no_token';
  } catch (err) {
    console.error('Button press: QStash dispatch failed (cron will recover):', err?.message || err);
    dispatch = 'cron_fallback';
  }

  return NextResponse.json({
    ok: true,
    id: schedule.id,
    appliance: applianceName,
    program: programKey,
    dispatch,
    message: `${applianceName}: ההפעלה נכנסה לתור.`,
  });
}

export async function GET(request) {
  return handle(request);
}

export async function POST(request) {
  return handle(request);
}
