import { supabaseAdmin as supabase } from './supabase-admin';
import { COFFEE_ID } from './constants';

const MIN_GAP_MS = 5 * 60 * 1000; // 5 minutes, for every appliance

/**
 * Returns an error message if an active schedule for the same appliance
 * already exists within 5 minutes of `scheduledTime` — blocks both the coffee
 * power-toggle conflicts and duplicate dishwasher schedules (same device+time).
 * excludeId allows skipping the row being edited.
 *
 * Shared by the scheduling UI (/api/schedule) and the physical button
 * (/api/button): a double press on a physical button is exactly the duplicate
 * this guard exists to stop.
 */
export async function checkScheduleConflict(applianceId, scheduledTime, excludeId = null) {
  const target = new Date(scheduledTime).getTime();
  const windowStart = new Date(target - MIN_GAP_MS).toISOString();
  const windowEnd = new Date(target + MIN_GAP_MS).toISOString();

  let query = supabase
    .from('schedules')
    .select('id, scheduled_time')
    .eq('appliance_id', applianceId)
    .in('status', ['pending', 'processing'])
    .gte('scheduled_time', windowStart)
    .lte('scheduled_time', windowEnd);

  if (excludeId) query = query.neq('id', excludeId);

  const { data, error } = await query;
  if (error) {
    console.error('Schedule conflict check failed:', error.message);
    return null; // don't block scheduling on a failed check
  }
  if (data && data.length > 0) {
    const conflict = new Date(data[0].scheduled_time).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' });
    if (applianceId === COFFEE_ID) {
      return `יש כבר תזמון קפה בשעה ${conflict}. חובה להשאיר לפחות 5 דקות בין תזמונים (כדי שהמכונה תספיק להידלק, להכין ולהיכבות).`;
    }
    return `יש כבר תזמון פעיל למכשיר הזה בשעה ${conflict}. כדי למנוע הפעלות כפולות לא ניתן ליצור תזמון נוסף באותו חלון זמן.`;
  }
  return null;
}
