import { NextResponse } from 'next/server';
import { supabaseAdmin as supabase } from '@/lib/supabase-admin';
import { getDishwashers, startDishwasherProgram, setDishwasherPowerState, getAvailablePrograms, getDishwasherStatus, powerOnDishwasher } from '@/lib/bosch';
import { triggerFingerbot, isPlugConfigured, cycleCoffeePlug, ensureCoffeePlugOn } from '@/lib/tuya';
import { pressBot } from '@/lib/switchbot';
import { scheduleWebhook } from '@/lib/qstash';
import { APPLIANCE_NAMES, COFFEE_ID, DISHWASHER_POWER_ON } from '@/lib/constants';
import { Receiver } from "@upstash/qstash";

const receiver = new Receiver({
  currentSigningKey: process.env.QSTASH_CURRENT_SIGNING_KEY || "",
  nextSigningKey: process.env.QSTASH_NEXT_SIGNING_KEY || "",
});


const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
// Retries every 10 minutes for up to 8 hours (see DISHWASHER_RETRY_INTERVAL_MS).
const DISHWASHER_MAX_RETRIES = 48; // overridable via DISHWASHER_MAX_RETRIES (see below)
const COFFEE_MAX_RETRIES = 20;

function envNumber(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const COFFEE_PRESS_RETRY_INTERVAL_MS = envNumber('COFFEE_PRESS_INTERVAL_MS', 60000);
const COFFEE_POWER_OFF_DELAY_MS = envNumber('COFFEE_POWER_OFF_DELAY_MS', 120000);
// Shabbat is the whole point: nobody is watching, and waking up to a
// dishwasher that quietly gave up at 02:30 ruins the day. So retry for hours,
// not for 45 minutes — an appliance that drops off WiFi at night is usually
// back within one. 10 min x 48 = 8 hours of trying.
const DISHWASHER_RETRY_INTERVAL_MS = envNumber('DISHWASHER_RETRY_INTERVAL_MS', 10 * 60 * 1000);
// Bounded waits for a dishwasher that isn't ready yet. Unbounded, these two
// loops re-ran forever without ever raising a visible failure.
// Retry budget for a dishwasher that failed (offline / door open). Default
// 48 x 10 min = 8 hours; tune with DISHWASHER_MAX_RETRIES.
const DISHWASHER_RETRY_BUDGET = envNumber('DISHWASHER_MAX_RETRIES', DISHWASHER_MAX_RETRIES);
// How long the coffee machine gets to warm up between power-on and the brew
// press. Too short and the press lands while the machine is still rinsing —
// "it powered on but there was no coffee".
const COFFEE_POWER_ON_DELAY_MS = envNumber('COFFEE_POWER_ON_DELAY_MS', 120000);
// Gap between restoring mains (the plug reset) and the Fingerbot power press,
// so the machine has booted into standby before it is clicked.
const COFFEE_RESET_SETTLE_MS = envNumber('COFFEE_RESET_SETTLE_MS', 60000);
const REMOTE_START_WAIT_MS = envNumber('REMOTE_START_WAIT_MS', 45000);
const REMOTE_START_MAX_WAITS = envNumber('REMOTE_START_MAX_WAITS', 20);
const NO_PROGRAMS_WAIT_MS = envNumber('NO_PROGRAMS_WAIT_MS', 30000);
const NO_PROGRAMS_MAX_WAITS = envNumber('NO_PROGRAMS_MAX_WAITS', 20);
// A row created by the physical button (/api/button) is a person standing in
// the kitchen, not an unattended Shabbat schedule. Retrying it for eight hours
// means a dishwasher that refused at 19:00 because the door was open quietly
// starts at 02:00 once someone closes it. Two attempts (~15 min) is the whole
// window in which a retry is still what the press meant.
const BUTTON_RETRY_BUDGET = envNumber('BUTTON_MAX_RETRIES', 2);

async function logScheduleEvent(scheduleId, eventType, details = {}) {
  const { error } = await supabase
    .from('schedule_events')
    .insert([{ schedule_id: scheduleId, event_type: eventType, details }]);

  if (error) {
    console.warn(`Schedule event log skipped (${eventType}):`, error.message);
  }
}

// Wraps scheduleWebhook so a QStash outage/throw can never abort a coffee step
// mid-sequence. On failure we return null and rely on the reconciliation cron
// (.github/workflows/process-queue-cron.yml): the row is always left 'pending'
// at its next-step time BEFORE we get here, so a periodic re-run re-claims it
// and advances the sequence. Without this, a single lost delivery stranded the
// machine "powered on but never brewed".
async function safeScheduleWebhook(url, timeIso, body) {
  try {
    return await scheduleWebhook(url, timeIso, body);
  } catch (err) {
    console.error('QStash next-step scheduling failed (cron will recover):', err?.message || err);
    return null;
  }
}

// Fingerbot press with a per-command trace written to schedule_events
// (visible in /api/debug/last-run), including when the press throws.
async function triggerFingerbotLogged(scheduleId, step) {
  const trace = [];
  try {
    return await triggerFingerbot(trace);
  } finally {
    await logScheduleEvent(scheduleId, 'coffee.fingerbot.trace', { step, trace });
  }
}

// First step of a coffee row that has no step marker yet. A full sequence opens
// with a mains reset when the plug is configured, so the Fingerbot's toggle
// always starts from a machine that is known to be off; brew_only never touches
// power at all.
function defaultCoffeeStep(schedule) {
  if (schedule.program_key === 'coffee.brew_only') return 'PRESS';
  return isPlugConfigured() ? 'RESET' : 'POWER_ON';
}

// Force dynamic execution for this route (no caching)
export const dynamic = 'force-dynamic';

export async function POST(request) {
  return handleRequest(request);
}

export async function GET(request) {
  return handleRequest(request);
}

async function handleRequest(request) {
  // 1. Security Check
  const signature = request.headers.get("x-qstash-signature");
  const authHeader = request.headers.get('authorization');
  const cronSecret = process.env.CRON_SECRET;
  
  let isValid = false;

  // Check QStash signature if present
  if (signature && process.env.QSTASH_CURRENT_SIGNING_KEY) {
    try {
      const body = await request.text();
      isValid = await receiver.verify({
        signature,
        body,
      });
    } catch (e) {
      console.error("QStash verification failed:", e);
    }
  } 
  
  // Fallback to CRON_SECRET (for GitHub Actions)
  if (!isValid && cronSecret && authHeader === `Bearer ${cronSecret}`) {
    isValid = true;
  }

  if (!isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    // 0. Cleanup: reset stuck 'processing' rows back to 'pending'
    // (covers cases where a previous run timed out mid-step on Netlify).
    // The claim below bumps scheduled_time to the claim moment, so this only
    // catches rows claimed >2 minutes ago — NOT rows another invocation
    // claimed seconds ago whose original schedule time is old. (That race is
    // what caused the duplicate 02:00 runs.)
    const stuckCutoff = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    await supabase
      .from('schedules')
      .update({ status: 'pending' })
      .eq('status', 'processing')
      .lt('scheduled_time', stuckCutoff);

    // 1. Fetch pending schedules whose time has passed
    const now = new Date().toISOString();
    
    const { data: pendingSchedules, error: dbError } = await supabase
      .from('schedules')
      .select('*')
      .eq('status', 'pending')
      .lte('scheduled_time', now)
      .lt('retry_count', COFFEE_MAX_RETRIES);

    if (dbError) {
      console.error('Error fetching schedules:', dbError);
      return NextResponse.json({ error: 'Database error' }, { status: 500 });
    }

    if (!pendingSchedules || pendingSchedules.length === 0) {
      return NextResponse.json({ message: 'No pending schedules to process.' });
    }

    // 2. Split schedules: coffee vs dishwasher
    const coffeeSchedules = pendingSchedules.filter(s => s.appliance_id === COFFEE_ID);
    const dishwasherSchedules = pendingSchedules.filter(s => s.appliance_id !== COFFEE_ID && s.retry_count < DISHWASHER_RETRY_BUDGET);

    // 3. Fetch dishwashers only if there are dishwasher schedules
    let dishwashers = [];
    const connectivityMap = {};

    if (dishwasherSchedules.length > 0) {
      try {
        dishwashers = await getDishwashers();
      } catch (boschError) {
        console.error('Failed to connect to Bosch API:', boschError);
        // Don't bail — still process coffee schedules below
      }

      if (dishwashers && dishwashers.length > 0) {
        for (const dw of dishwashers) {
          connectivityMap[dw.haId] = dw.connected !== false;
        }
      }
    }

    const results = [];
    const allSchedules = [...coffeeSchedules, ...dishwasherSchedules];

    // 4. Process each schedule
    for (const schedule of allSchedules) {
      try {
        // Mark as processing immediately to prevent duplicate runs (atomic check).
        // scheduled_time is bumped to "now" so the stuck-row cleanup measures
        // time since the claim, not since the original schedule time.
        const { data: updated, error: updateError } = await supabase
          .from('schedules')
          .update({ status: 'processing', scheduled_time: new Date().toISOString() })
          .eq('id', schedule.id)
          .eq('status', 'pending')
          .select();

        if (updateError || !updated || updated.length === 0) {
          console.log(`Schedule ${schedule.id} already being processed or failed update. Skipping.`);
          continue;
        }

        // Find the specific dishwasher or fallback to the first one.
        // dishwashers can be empty when the Bosch fetch failed above — reading
        // [0] there threw a TypeError that looked like a device failure.
        const targetHaId = schedule.appliance_id || dishwashers[0]?.haId;
        if (!targetHaId) {
          const noDeviceErr = new Error('לא נמצא מכשיר לתזמון (רשימת המדיחים ריקה — כנראה תקלת חיבור ל-Bosch).');
          noDeviceErr.errorType = 'NO_DEVICE';
          throw noDeviceErr;
        }
        const dishwasherName = APPLIANCE_NAMES[targetHaId] || targetHaId;
        
        console.log(`Attempting to start schedule ${schedule.id} on ${dishwasherName}...`);
        await logScheduleEvent(schedule.id, 'schedule.processing', {
          appliance_id: targetHaId,
          program_key: schedule.program_key,
          scheduled_time: schedule.scheduled_time,
        });
        
        // Used by every re-scheduling path below (coffee steps and the
        // dishwasher "not ready yet" waits alike).
        const protocol = process.env.NODE_ENV === 'development' ? 'http' : 'https';
        const host = request.headers.get('host');
        const webhookUrl = `${protocol}://${host}/api/process-queue`;

        // Call the appropriate API based on the device type/ID
        if (targetHaId === COFFEE_ID) {
          const isBrewOnly = schedule.program_key === 'coffee.brew_only';
          const switchbotDeviceId = process.env.SWITCHBOT_COFFEE_DEVICE_ID || 'E8158ABAA498';

          // Determine current step from marker in last_error; default = first step.
          const stepMatch = schedule.last_error?.match(/\[COFFEE_STEP=(\w+)\]/);
          const rawStep = stepMatch ? stepMatch[1] : defaultCoffeeStep(schedule);
          let step = rawStep === 'PRESS_RETRY' ? 'PRESS' : rawStep;
          // A row left at RESET after the plug was unconfigured must not stall.
          if (step === 'RESET' && !isPlugConfigured()) step = 'POWER_ON';
          console.log(`COFFEE SEQUENCE (${isBrewOnly ? 'brew_only' : 'full'}) step=${step} for ${dishwasherName}...`);

          // IMPORTANT: persist next-step state BEFORE the slow device call,
          // so a Netlify timeout mid-call doesn't strand the row in 'processing'.
          if (step === 'RESET') {
            // Force a known state: cut and restore mains so the machine is OFF,
            // then let the next step's single Fingerbot press mean "turn on".
            // The next step is persisted first, like every other step. If power
            // is cut but cannot be restored, cycleCoffeePlug throws and the
            // catch below puts the row back at RESET for a prompt retry.
            const nextTime = new Date(Date.now() + COFFEE_RESET_SETTLE_MS).toISOString();
            const { error: rescheduleErr } = await supabase
              .from('schedules')
              .update({ status: 'pending', scheduled_time: nextTime, last_error: '[COFFEE_STEP=POWER_ON]' })
              .eq('id', schedule.id);
            if (rescheduleErr) console.error('Coffee RESET reschedule DB error:', rescheduleErr);

            const qres = await safeScheduleWebhook(webhookUrl, nextTime, { schedule_id: schedule.id, source: 'qstash' });
            console.log(`Coffee step 0: scheduled POWER_ON at ${nextTime}. QStash:`, qres ? 'scheduled' : 'skipped');
            await logScheduleEvent(schedule.id, 'coffee.reset.next_scheduled', {
              next_step: 'POWER_ON',
              next_time: nextTime,
              qstash: qres ? 'scheduled' : 'skipped_fallback_cron',
            });

            console.log('Coffee step 0: cycling the plug to force the machine off...');
            const outcome = await cycleCoffeePlug();
            if (outcome.reset) {
              await logScheduleEvent(schedule.id, 'coffee.reset.success');
            } else {
              // The plug never switched off, so the machine still has power:
              // carry on as before the plug existed rather than lose the coffee.
              console.warn('Plug reset skipped (plug unreachable):', outcome.reason);
              await logScheduleEvent(schedule.id, 'coffee.reset.skipped', { reason: outcome.reason });
            }

            results.push({ id: schedule.id, status: 'rescheduled', step: 'POWER_ON', reset: outcome.reset });
            continue;
          }

          if (step === 'POWER_ON') {
            const nextTime = new Date(Date.now() + COFFEE_POWER_ON_DELAY_MS).toISOString();
            const { error: rescheduleErr } = await supabase
              .from('schedules')
              .update({ status: 'pending', scheduled_time: nextTime, last_error: '[COFFEE_STEP=PRESS]' })
              .eq('id', schedule.id);
            if (rescheduleErr) console.error('Coffee POWER_ON reschedule DB error:', rescheduleErr);

            // Hand the PRESS step to QStash. The row is already 'pending' at
            // nextTime, so even if this delivery is lost the reconciliation
            // cron re-picks it — otherwise the machine powers on but never brews.
            const qres = await safeScheduleWebhook(webhookUrl, nextTime, { schedule_id: schedule.id, source: 'qstash' });
            console.log(`Coffee step 1: scheduled PRESS at ${nextTime}. QStash:`, qres ? 'scheduled' : 'skipped');
            await logScheduleEvent(schedule.id, 'coffee.power_on.next_scheduled', {
              next_step: 'PRESS',
              next_time: nextTime,
              qstash: qres ? 'scheduled' : 'skipped_fallback_cron',
            });

            // If a timeout cut the previous RESET step between "off" and "on",
            // the machine has no power and this press would hit a dead machine.
            if (isPlugConfigured()) await ensureCoffeePlugOn();

            console.log('Coffee step 1: Power ON via Tuya Fingerbot...');
            await triggerFingerbotLogged(schedule.id, 'power_on');
            await logScheduleEvent(schedule.id, 'coffee.power_on.success');

            results.push({ id: schedule.id, status: 'rescheduled', step: 'PRESS' });
            continue;
          }

          if (step === 'PRESS') {
            // Exactly ONE press. Every extra press = an extra (wasted) cup.
            // Persist the next step BEFORE the slow SwitchBot call so a
            // Netlify timeout or QStash retry can never trigger a second
            // press. If the API call itself fails, the catch below reverts
            // the row to PRESS for a retry.
            const powerOffTime = new Date(Date.now() + COFFEE_POWER_OFF_DELAY_MS).toISOString();
            if (!isBrewOnly) {
              const { error: preErr } = await supabase
                .from('schedules')
                .update({ status: 'pending', scheduled_time: powerOffTime, last_error: '[COFFEE_STEP=POWER_OFF]' })
                .eq('id', schedule.id);
              if (preErr) console.error('Coffee PRESS pre-persist DB error:', preErr);
            }

            console.log('Coffee step 2: single press via SwitchBot...');
            const switchbotResult = await pressBot(switchbotDeviceId);
            await logScheduleEvent(schedule.id, 'coffee.press.success', {
              device_id: switchbotDeviceId,
              switchbot_status: switchbotResult?.statusCode,
              switchbot_message: switchbotResult?.message,
            });

            if (!isBrewOnly) {
              const qres = await safeScheduleWebhook(webhookUrl, powerOffTime, { schedule_id: schedule.id, source: 'qstash' });
              console.log(`Coffee press done: scheduled POWER_OFF at ${powerOffTime}.`);
              await logScheduleEvent(schedule.id, 'coffee.power_off.next_scheduled', {
                next_step: 'POWER_OFF',
                next_time: powerOffTime,
                qstash: qres ? 'scheduled' : 'skipped_fallback_cron',
              });

              results.push({ id: schedule.id, status: 'rescheduled', step: 'POWER_OFF' });
              continue;
            }
            // brew_only: fall through to mark completed after the single press
          } else if (step === 'POWER_OFF') {
            // 3. Power OFF via Tuya Fingerbot
            console.log('Coffee step 3: Power OFF via Tuya Fingerbot...');
            await triggerFingerbotLogged(schedule.id, 'power_off');
            await logScheduleEvent(schedule.id, 'coffee.power_off.success');
            // fall through to mark completed
          }

        } else if (schedule.program_key === DISHWASHER_POWER_ON) {
          // Safety net only. /api/button powers the appliance on inline and
          // resolves the row itself; one reaches here only if that request died
          // mid-flight and the stuck-row cleanup released it.
          //
          // This branch MUST exist. `dishwasher.power_on` is not a Bosch program
          // key, so without it the row falls into the program-start path below,
          // whose "unknown program" fallback picks Eco50 or simply the first
          // available program — turning a press of a power button into a full
          // wash cycle nobody asked for.
          console.log(`Powering on ${dishwasherName} (no program)...`);
          const outcome = await powerOnDishwasher(targetHaId);
          await logScheduleEvent(schedule.id, 'dishwasher.power_on.success', {
            appliance_id: targetHaId,
            verified: outcome.verified,
            source: 'queue_recovery',
          });

        } else {
          console.log(`Starting Bosch program for ${dishwasherName}...`);

          // 1. Connectivity is a HINT, not a verdict. Bosch's `connected` flag
          // can be stale or lag behind the appliance coming back, and refusing
          // to even try on the strength of it meant a dishwasher that was
          // actually reachable never got a command. Trying costs nothing: if
          // the appliance really is offline, the call below fails on its own.
          const reportedOffline = connectivityMap[targetHaId] === false;
          if (reportedOffline) {
            console.warn(`${dishwasherName} is reported offline by Bosch — trying anyway.`);
            await logScheduleEvent(schedule.id, 'dishwasher.reported_offline', {
              appliance_id: targetHaId,
              note: 'Bosch reported the appliance as disconnected; attempting the command regardless.',
            });
          }

          // 2. Always send power-on (idempotent — safe to call even if already on)
          console.log('Step 1: Sending power-on command...');
          try {
            await setDishwasherPowerState(targetHaId, true);
          } catch (powerErr) {
            if (reportedOffline) {
              const offlineErr = new Error(`המכשיר ${dishwasherName} אינו מחובר (אופליין). לא ניתן להפעיל מרחוק.`);
              offlineErr.errorType = 'DEVICE_OFFLINE';
              throw offlineErr;
            }
            throw powerErr;
          }

          // 3. Short wait then get status (3s keeps us well under Netlify timeout)
          await sleep(3000);
          console.log('Step 2: Checking status after power-on...');
          const statusResponse = await getDishwasherStatus(targetHaId);

          if (!statusResponse) {
            const offlineErr = new Error(`המכשיר ${dishwasherName} אינו מגיב. ייתכן שהוא אופליין.`);
            offlineErr.errorType = 'DEVICE_OFFLINE';
            throw offlineErr;
          }

          const statusList = statusResponse.status || [];
          const remoteStartAllowed = statusList.find(s => s.key === 'BSH.Common.Status.RemoteControlStartAllowed')?.value;
          const doorState = statusList.find(s => s.key === 'BSH.Common.Status.DoorState')?.value;
          const operationState = statusList.find(s => s.key === 'BSH.Common.Status.OperationState')?.value;

          console.log(`Status: operation=${operationState}, remoteStart=${remoteStartAllowed}, door=${doorState}`);

          // Already running — nothing to do
          if (operationState === 'BSH.Common.EnumType.OperationState.Run') {
            console.log('Already running — marking completed.');
          } else {
            // Door check
            if (doorState === 'BSH.Common.EnumType.DoorState.Open') {
              const doorErr = new Error(`דלת ${dishwasherName} פתוחה. יש לסגור את הדלת כדי להפעיל מרחוק.`);
              doorErr.errorType = 'DOOR_OPEN';
              throw doorErr;
            }

            // Remote Start not ready yet → reschedule +45s instead of waiting inline.
            // Bounded: a dishwasher whose "remote start" button was never pressed
            // would otherwise loop here forever, silently, sending power-on every
            // cycle and never surfacing a failure.
            if (remoteStartAllowed !== true) {
              const waitAttempt = (Number(schedule.last_error?.match(/\[WAITING_REMOTE_START:(\d+)\]/)?.[1]) || 0) + 1;

              if (waitAttempt > REMOTE_START_MAX_WAITS) {
                const waitErr = new Error(`${dishwasherName}: ההפעלה מרחוק לא אושרה במכשיר (Remote Start) אחרי ${REMOTE_START_MAX_WAITS} ניסיונות. יש ללחוץ על כפתור ההפעלה מרחוק במדיח.`);
                waitErr.errorType = 'REMOTE_START_NOT_ALLOWED';
                throw waitErr;
              }

              console.warn(`Remote Start not ready (${remoteStartAllowed}). Rescheduling +45s (attempt ${waitAttempt})...`);
              const retryTime = new Date(Date.now() + REMOTE_START_WAIT_MS).toISOString();
              await supabase
                .from('schedules')
                .update({ status: 'pending', scheduled_time: retryTime, last_error: `[WAITING_REMOTE_START:${waitAttempt}] got=${remoteStartAllowed}` })
                .eq('id', schedule.id);
              // The 5-minute reconciliation cron would eventually re-pick this
              // row, but that turns a 45-second wait into a 5-minute one; hand
              // it to QStash for the fast path as well.
              await safeScheduleWebhook(webhookUrl, retryTime, { schedule_id: schedule.id, source: 'qstash_remote_start_wait' });
              await logScheduleEvent(schedule.id, 'dishwasher.waiting_remote_start', {
                attempt: waitAttempt,
                max_attempts: REMOTE_START_MAX_WAITS,
                remote_start_allowed: remoteStartAllowed,
                operation_state: operationState,
                next_time: retryTime,
              });
              results.push({ id: schedule.id, status: 'rescheduled', reason: 'waiting_remote_start', attempt: waitAttempt });
              continue;
            }

            // 4. Get available programs
            console.log('Step 3: Getting available programs...');
            const availablePrograms = await getAvailablePrograms(targetHaId);

            if (!availablePrograms || availablePrograms.length === 0) {
              const waitAttempt = (Number(schedule.last_error?.match(/\[NO_PROGRAMS:(\d+)\]/)?.[1]) || 0) + 1;

              if (waitAttempt > NO_PROGRAMS_MAX_WAITS) {
                const progErr = new Error(`${dishwasherName}: המכשיר לא מחזיר רשימת תוכניות אחרי ${NO_PROGRAMS_MAX_WAITS} ניסיונות.`);
                progErr.errorType = 'NO_PROGRAMS';
                throw progErr;
              }

              console.warn(`No programs available yet. Rescheduling +30s (attempt ${waitAttempt})...`);
              const retryTime = new Date(Date.now() + NO_PROGRAMS_WAIT_MS).toISOString();
              await supabase
                .from('schedules')
                .update({ status: 'pending', scheduled_time: retryTime, last_error: `[NO_PROGRAMS:${waitAttempt}] programs list empty` })
                .eq('id', schedule.id);
              await safeScheduleWebhook(webhookUrl, retryTime, { schedule_id: schedule.id, source: 'qstash_no_programs_wait' });
              await logScheduleEvent(schedule.id, 'dishwasher.waiting_programs', {
                attempt: waitAttempt,
                max_attempts: NO_PROGRAMS_MAX_WAITS,
                next_time: retryTime,
              });
              results.push({ id: schedule.id, status: 'rescheduled', reason: 'no_programs', attempt: waitAttempt });
              continue;
            }

            let finalProgramKey = schedule.program_key;
            const isSupported = availablePrograms.some(p => p.key === finalProgramKey);

            if (!isSupported) {
              console.warn(`Program ${finalProgramKey} not found. Finding match...`);
              const requestedBase = finalProgramKey.split('.').pop().replace(/[0-9]/g, '');
              const match = availablePrograms.find(p => p.key.includes(requestedBase));
              if (match) {
                finalProgramKey = match.key;
                console.log(`Using matched program: ${finalProgramKey}`);
              } else {
                const fallback = availablePrograms.find(p => p.key.includes('Eco50')) || availablePrograms[0];
                finalProgramKey = fallback?.key;
                console.log(`Fallback program: ${finalProgramKey}`);
              }
            }

            // 5. Start program.
            // `options` also carries row metadata (e.g. {source:'button'}), so
            // only real Home Connect option keys may be forwarded — every one
            // of those is dotted (BSH.Common.Option.*, Dishcare.Dishwasher.Option.*)
            // and an unknown key makes the whole request 400.
            const programOptions = Object.fromEntries(
              Object.entries(schedule.options || {}).filter(([key]) => key.includes('.'))
            );
            console.log(`Step 4: Starting program ${finalProgramKey}...`);
            await startDishwasherProgram(targetHaId, finalProgramKey, programOptions);
          }
        }

        // Mark as completed
        await supabase
          .from('schedules')
          .update({ status: 'completed', last_error: null })
          .eq('id', schedule.id);
        await logScheduleEvent(schedule.id, 'schedule.completed');
          
        results.push({ id: schedule.id, status: 'completed' });

      } catch (error) {
        // A failure inside this handler (a QStash throw, a Supabase hiccup)
        // used to escape the loop and skip every remaining schedule in the
        // run. Contain it: the row stays 'processing' and the stuck-row
        // cleanup at the top of the next run returns it to 'pending'.
        try {
          const errorType = error.errorType || 'UNKNOWN';
          console.error(`Failed to execute schedule ${schedule.id} [${errorType}]:`, error.message);
          await logScheduleEvent(schedule.id, 'schedule.failed', {
            error_type: errorType,
            message: error.message,
            switchbot_response: error.switchbotResponse,
          });

          const newRetryCount = schedule.retry_count + 1;
          const isCoffee = schedule.appliance_id === COFFEE_ID;
          const isButton = schedule.options?.source === 'button';
          const maxRetries = isCoffee
            ? COFFEE_MAX_RETRIES
            : (isButton ? BUTTON_RETRY_BUDGET : DISHWASHER_RETRY_BUDGET);
          // Door open / device offline are recoverable — someone may close the
          // door or the connection may return — so every dishwasher failure gets
          // the full retry budget before being marked failed.
          const newStatus = newRetryCount >= maxRetries ? 'failed' : 'pending';

          // Save structured error info to DB for dashboard display
          const logMessage = `[${new Date().toISOString()}] [${errorType}] ${error.message}`;
          const updates = {
            retry_count: newRetryCount,
            last_error: logMessage,
            status: newStatus
          };

          if (isCoffee && newStatus === 'pending') {
            // Always keep the current step marker on coffee errors — losing it
            // restarts the sequence from POWER_ON, which toggles power again.
            const currentStepMatch = schedule.last_error?.match(/\[COFFEE_STEP=(\w+)\]/);
            const currentStep = currentStepMatch ? currentStepMatch[1] : defaultCoffeeStep(schedule);
            updates.last_error = `[COFFEE_STEP=${currentStep}] ${logMessage}`;

            // Retry promptly only when the failed call provably did nothing:
            // the SwitchBot API call itself failed (no coffee was made, so a
            // re-press is safe), or the plug could not be restored (the machine
            // has no power until it is — the RESET step is safe to repeat).
            if (errorType === 'SWITCHBOT_COMMAND_FAILED' || errorType === 'PLUG_COMMAND_FAILED') {
              const retryTime = new Date(Date.now() + COFFEE_PRESS_RETRY_INTERVAL_MS).toISOString();
              updates.scheduled_time = retryTime;

              const protocol = process.env.NODE_ENV === 'development' ? 'http' : 'https';
              const host = request.headers.get('host');
              const webhookUrl = `${protocol}://${host}/api/process-queue`;
              // Must not throw: a throw here escapes the per-schedule catch, so
              // this row never got its retry/status write AND every remaining
              // schedule in the run was skipped. The row stays 'pending' at
              // retryTime either way, so the cron still recovers it.
              await safeScheduleWebhook(webhookUrl, retryTime, { schedule_id: schedule.id, source: 'qstash_switchbot_retry' });
              await logScheduleEvent(schedule.id, 'coffee.switchbot.retry_scheduled', {
                step: currentStep,
                next_time: retryTime,
                retry_count: newRetryCount,
              });
            }
          } else if (!isCoffee && newStatus === 'pending') {
            // Dishwasher retry: try again in 15 minutes (→ ~+15/+30/+45 min
            // after the original failure). Without bumping scheduled_time the
            // row would be retried on the very next queue run instead.
            const retryTime = new Date(Date.now() + DISHWASHER_RETRY_INTERVAL_MS).toISOString();
            updates.scheduled_time = retryTime;

            const protocol = process.env.NODE_ENV === 'development' ? 'http' : 'https';
            const host = request.headers.get('host');
            const webhookUrl = `${protocol}://${host}/api/process-queue`;
            // The row stays 'pending' with the retry time, so a later queue run
            // still picks it up even if QStash scheduling failed.
            await safeScheduleWebhook(webhookUrl, retryTime, { schedule_id: schedule.id, source: 'qstash_dishwasher_retry' });

            await logScheduleEvent(schedule.id, 'dishwasher.retry_scheduled', {
              error_type: errorType,
              attempt: newRetryCount,
              max_attempts: maxRetries,
              next_time: retryTime,
            });
          }

          await supabase
            .from('schedules')
            .update(updates)
            .eq('id', schedule.id);
          
          results.push({ id: schedule.id, status: newStatus, error: error.message, errorType });
        } catch (handlerError) {
          console.error(`Error handling for schedule ${schedule.id} failed; continuing with the rest of the queue:`, handlerError);
          results.push({ id: schedule.id, status: 'handler_error', error: error.message, handler_error: handlerError?.message });
        }
      }
    }

    return NextResponse.json({ message: 'Queue processed', results });

  } catch (error) {
    console.error('Process queue fatal error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
