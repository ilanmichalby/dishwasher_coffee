'use client';

import { useState, useEffect } from 'react';
import { supabase } from '@/lib/supabase';
import { APPLIANCE_NAMES } from '@/lib/constants';
import { fetchUpcomingShabbat, type ShabbatTimes } from '@/lib/shabbat-times';
import { DashboardHeader } from "@/components/dashboard/dashboard-header";
import { SummaryCards } from "@/components/dashboard/summary-cards";
import { DishwasherCard } from "@/components/dashboard/dishwasher-card";
import { CoffeeMachineCard } from "@/components/dashboard/coffee-machine-card";
import { ScheduleSheet } from "@/components/dashboard/schedule-sheet";
import { ControlSheet } from "@/components/dashboard/control-sheet";
import { ScheduleTable } from "@/components/dashboard/schedule-table";
import { RecentActivity } from "@/components/dashboard/recent-activity";
import { FloatingNav } from "@/components/dashboard/floating-nav";
import { AutomationHealthCheck } from "@/components/dashboard/automation-health-check";
import { CheckAndPrint } from "@/components/dashboard/check-and-print";
import { Button } from "@/components/ui/button";
import { RefreshCw, Power } from 'lucide-react';
import { VoiceCommandBar } from "@/components/dashboard/voice-command-bar";
import { israelToISO } from "@/lib/israel-time";

export interface Appliance {
  haId: string;
  name: string;
  nameHe?: string;
  type: string;
  status: string;
  program?: string;
  progress?: number;
  remainingTime?: string;
  powerUsage?: number;
  waterLevel?: number;
}

export interface ActivityLog {
  id: string;
  appliance_id: string;
  applianceName?: string;
  action?: string;
  program_key: string;
  status: string;
  success?: boolean;
  scheduled_time: string;
  timestamp?: string;
  completed_at?: string;
  last_error?: string;
}

export interface ScheduledTask {
  id: string;
  appliance_id?: string;
  applianceId?: string;
  applianceName?: string;
  program_key?: string;
  program?: string;
  status?: string;
  scheduled_time?: string;
  date?: string;
  time?: string;
  rawDate?: string;
  isShabbat?: boolean;
  retry_count?: number;
  last_error?: string;
  events?: ScheduleEvent[];
}

export interface ScheduleEvent {
  id: string;
  schedule_id: string;
  event_type: string;
  details?: Record<string, any>;
  created_at: string;
}

export default function SmartHomeDashboard() {
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [schedules, setSchedules] = useState([]);
  const [scheduleEvents, setScheduleEvents] = useState([]);
  const [dishwashers, setDishwashers] = useState([]);
  const [error, setError] = useState(null);
  const [isProcessing, setIsProcessing] = useState(false);
  
  const [scheduleSheetOpen, setScheduleSheetOpen] = useState(false);
  const [controlSheetOpen, setControlSheetOpen] = useState(false);
  const [selectedAppliance, setSelectedAppliance] = useState(null);
  const [editingSchedule, setEditingSchedule] = useState(null);
  const [shabbat, setShabbat] = useState<ShabbatTimes | null>(null);

  useEffect(() => {
    checkAuth();
    fetchData();
    fetchDishwashers();
    // Loaded up front, not on print: the print dialog opens 100ms after the
    // health check and would not wait for a network round trip.
    fetchUpcomingShabbat().then(setShabbat);
  }, []);

  const checkAuth = async () => {
    // bosch_auth is locked behind RLS — connection status comes from the server.
    try {
      const res = await fetch('/api/auth/bosch/status');
      const data = res.ok ? await res.json() : null;
      setIsAuthenticated(!!data?.connected);
    } catch {
      setIsAuthenticated(false);
    } finally {
      setIsLoading(false);
    }
  };

  const fetchData = async () => {
    const { data: scheduleData } = await supabase
      .from('schedules')
      .select('*')
      .order('scheduled_time', { ascending: true });

    const { data: eventData } = await supabase
      .from('schedule_events')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(500);
      
    if (scheduleData) setSchedules(scheduleData);
    if (eventData) setScheduleEvents(eventData);
  };

  const fetchDishwashers = async () => {
    try {
      setError(null);
      const res = await fetch('/api/dishwashers');
      if (res.ok) {
        const data = await res.json();
        const allAppliances = [
          ...(data.dishwashers || []),
          {
            haId: '9103117a-3163-4aa6-a4fb-b0a50acf832a',
            name: 'מכונת קפה',
            type: 'CoffeeMaker'
          }
        ];
        setDishwashers(allAppliances);
      } else {
        const errData = await res.json().catch(() => ({}));
        setError(errData.error || 'נכשל במשיכת מכשירים');
      }
    } catch (error) {
      setError('שגיאת תקשורת בחיפוש מכשירים');
    }
  };

  const handleOpenSchedule = (appliance) => {
    setSelectedAppliance(appliance);
    setScheduleSheetOpen(true);
  };

  const handleOpenControl = (appliance) => {
    setSelectedAppliance(appliance);
    setControlSheetOpen(true);
  };

  const handleAddSchedule = async (scheduleData) => {
    try {
      const response = await fetch('/api/schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scheduled_time: israelToISO(scheduleData.date, scheduleData.time),
          program_key: scheduleData.program,
          appliance_id: selectedAppliance.haId
        })
      });

      if (!response.ok) {
        const errData = await response.json();
        throw new Error(errData.error || 'נכשל בתזמון');
      }
      
      setScheduleSheetOpen(false);
      fetchData();
    } catch (error) {
      alert('שגיאה בתזמון: ' + error.message);
    }
  };

  const handleDeleteSchedule = async (id) => {
    try {
      const response = await fetch('/api/schedule', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id })
      });

      if (!response.ok) {
        const errData = await response.json();
        throw new Error(errData.error || 'נכשל במחיקה');
      }
      
      fetchData();
    } catch (error) {
      alert('שגיאה במחיקה: ' + error.message);
    }
  };

  const handleUpdateSchedule = async (id, scheduleData) => {
    try {
      const response = await fetch('/api/schedule', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id,
          scheduled_time: israelToISO(scheduleData.date, scheduleData.time),
          program_key: scheduleData.program
        })
      });

      if (!response.ok) {
        const errData = await response.json();
        throw new Error(errData.error || 'נכשל בעדכון');
      }
      
      setEditingSchedule(null);
      setScheduleSheetOpen(false);
      fetchData();
    } catch (error) {
      alert('שגיאה בעדכון: ' + error.message);
    }
  };

  const handleControlAction = async (actionName) => {
    try {
      const response = await fetch('/api/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: actionName,
          applianceId: selectedAppliance.haId
        })
      });

      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'הפעולה נכשלה');
      
      setControlSheetOpen(false);
      fetchDishwashers();
    } catch (error) {
      alert('שגיאה בשליחת הפקודה: ' + error.message);
    }
  };

  const handleTriggerQueue = async () => {
    setIsProcessing(true);
    try {
      const response = await fetch('/api/process-queue', {
        method: 'POST',
        headers: { 
          'Authorization': `Bearer ${process.env.NEXT_PUBLIC_CRON_SECRET}` 
        }
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'נכשלה הפעלת התור');
      alert('התור עובד! ' + (data.results?.length || 0) + ' תזמונים עובדו.');
      fetchData();
      fetchDishwashers();
    } catch (error) {
      alert('שגיאה בהפעלת התור: ' + error.message);
    } finally {
      setIsProcessing(false);
    }
  };

  const getMappedStatus = (d) => {
    if (!d.status) return "ready";
    const opState = d.status.status?.find(s => s.key === 'BSH.Common.Status.OperationState')?.value;
    if (opState === 'BSH.Common.EnumType.OperationState.Run') return "running";
    if (opState === 'BSH.Common.EnumType.OperationState.Finished') return "finished";
    return "ready";
  };

  const getRemainingTime = (d) => {
    const active = d.status?.activeProgram;
    const remaining = active?.options?.find(o => o.key === 'BSH.Common.Option.RemainingProgramTime')?.value;
    if (remaining) {
      const mins = Math.round(remaining / 60);
      return `${mins} דקות`;
    }
    return null;
  };

  const getProgress = (d) => {
    const active = d.status?.activeProgram;
    const progress = active?.options?.find(o => o.key === 'BSH.Common.Option.ProgramProgress')?.value;
    return progress || 0;
  };

  const mappedDishwashers = dishwashers
    .filter(d => d.type !== 'CoffeeMaker')
    .map(d => ({
      id: d.haId,
      haId: d.haId,
      name: d.name,
      nameHe: APPLIANCE_NAMES[d.haId] || d.name,
      type: APPLIANCE_NAMES[d.haId]?.includes('חלבי') ? 'dairy' : 'meaty',
      status: getMappedStatus(d),
      progress: getProgress(d),
      remainingTime: getRemainingTime(d),
      program: d.status?.activeProgram?.key?.split('.').pop() || 'Eco 50°C',
      // Next upcoming pending schedule for this appliance
      nextScheduledTime: schedules
        .filter(s => s.appliance_id === d.haId && s.status === 'pending' && new Date(s.scheduled_time) > new Date())
        .sort((a, b) => new Date(a.scheduled_time).getTime() - new Date(b.scheduled_time).getTime())[0]?.scheduled_time || null
    }));

  const mappedSchedules = schedules.map(s => ({
    id: s.id,
    applianceId: s.appliance_id,
    applianceName: APPLIANCE_NAMES[s.appliance_id] || 'מכשיר',
    date: new Date(s.scheduled_time).toLocaleDateString('he-IL', { weekday: 'long', day: 'numeric', month: 'numeric', timeZone: 'Asia/Jerusalem' }),
    time: new Date(s.scheduled_time).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jerusalem' }),
    rawDate: s.scheduled_time,
    status: s.status || 'pending',
    last_error: s.last_error,
    retry_count: s.retry_count,
    events: scheduleEvents
      .filter(e => e.schedule_id === s.id)
      .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()),
    program: s.program_key === 'coffee.full' ? 'קפה (מלא)' : s.program_key === 'coffee.brew_only' ? 'קפה (הכנה בלבד)' : s.program_key === 'dishwasher.power_on' ? 'הדלקה' : s.program_key.split('.').pop(),
    program_key: s.program_key,
    isShabbat: (() => {
      const d = new Date(s.scheduled_time);
      const day = d.getDay();
      return day === 5 || day === 6;
    })()
  }));

  const mappedActivity = schedules
    .filter(s => s.status === 'completed' || s.status === 'failed')
    // Sort newest first (latest to earliest)
    .sort((a, b) => new Date(b.scheduled_time).getTime() - new Date(a.scheduled_time).getTime())
    .slice(0, 5)
    .map(s => ({
      id: s.id,
      appliance_id: s.appliance_id,
      applianceName: APPLIANCE_NAMES[s.appliance_id] || 'מכשיר',
      action: s.program_key === 'dishwasher.power_on' ? 'הדלקה' : s.program_key?.split('.').pop() || 'הפעלה',
      success: s.status === 'completed',
      status: s.status,
      program_key: s.program_key,
      scheduled_time: s.scheduled_time,
      last_error: s.last_error,
      timestamp: `${new Date(s.scheduled_time).toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric', timeZone: 'Asia/Jerusalem' })} ${new Date(s.scheduled_time).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jerusalem' })}`
    }));

  const now = new Date();
  const threeDaysLater = new Date();
  threeDaysLater.setDate(now.getDate() + 3);

  const printSchedules = schedules
    .filter(s => {
      const sDate = new Date(s.scheduled_time);
      return sDate >= now && sDate <= threeDaysLater && s.status === 'pending';
    })
    .sort((a, b) => new Date(a.scheduled_time).getTime() - new Date(b.scheduled_time).getTime());

  // --- the sheet that goes on the fridge -----------------------------------
  // Read across the room, on Shabbat, by someone who cannot touch a phone. So:
  // the time is the biggest thing on the row, days are grouped under a heading,
  // and the raw program keys become words.
  const PROGRAM_LABELS: Record<string, string> = {
    'Dishcare.Dishwasher.Program.Quick65': 'מהיר 65°',
    'Dishcare.Dishwasher.Program.Intensiv70': 'אינטנסיבי 70°',
    'Dishcare.Dishwasher.Program.Eco50': 'חסכוני 50°',
    'Dishcare.Dishwasher.Program.Auto2': 'אוטומטי',
    'coffee.full': 'הדלקה, הכנה וכיבוי',
    'coffee.brew_only': 'הכנה בלבד',
  };

  const programLabel = (key?: string) =>
    (key && PROGRAM_LABELS[key]) || key?.split('.').pop() || '—';

  const printGroups = printSchedules.reduce((acc: { label: string; items: typeof printSchedules }[], s) => {
    const label = new Date(s.scheduled_time).toLocaleDateString('he-IL', {
      weekday: 'long', day: 'numeric', month: 'numeric', timeZone: 'Asia/Jerusalem',
    });
    const group = acc.find(g => g.label === label);
    if (group) group.items.push(s);
    else acc.push({ label, items: [s] });
    return acc;
  }, []);

  if (isLoading) {
    return (
      <div className="flex justify-center items-center h-screen bg-slate-950">
        <RefreshCw className="animate-spin text-indigo-500" size={48} />
      </div>
    );
  }

  if (!isAuthenticated) {
    return (
      <main className="min-h-screen bg-slate-950 flex flex-col items-center justify-center p-6 text-white text-center" dir="rtl">
        <div className="w-20 h-20 bg-indigo-500/20 rounded-3xl flex items-center justify-center text-indigo-500 mb-8">
          <Power size={40} />
        </div>
        <h1 className="text-4xl font-bold mb-4">הבית החכם</h1>
        <p className="text-slate-400 mb-8 max-w-md">אנא התחבר לחשבון ה-Home Connect שלך כדי לשלוט במכשירים.</p>
        <a href="/api/auth/bosch/login" className="bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-4 px-8 rounded-2xl transition-all shadow-xl shadow-indigo-500/20 flex items-center gap-3">
          <RefreshCw size={20} />
          התחבר לחשבון המעודכן
        </a>
      </main>
    );
  }

  return (
    <div className="min-h-screen bg-transparent text-white pb-24 rtl" dir="rtl">
      <div className="fixed inset-0 bg-gradient-to-br from-indigo-950 via-slate-950 to-indigo-900 pointer-events-none" />
      
      <div className="relative z-10 container mx-auto px-6 py-10 max-w-screen-2xl">
        <DashboardHeader />
        
        <SummaryCards 
          activeDevices={mappedDishwashers.filter(d => d.status === 'running').length}
          upcomingSchedules={mappedSchedules.length}
        />

        <div className="mt-8">
          <VoiceCommandBar onScheduleSuccess={fetchData} />
        </div>

        {/* Top toolbar. "בדוק והדפס" lives here because it is the last thing
            done before Shabbat, and hunting for it at the bottom of a long
            dashboard is exactly when it gets skipped. */}
        <div className="flex flex-wrap items-start justify-end gap-3 mt-6 print:hidden">
          <CheckAndPrint />
          <Button 
            variant="outline" 
            size="sm" 
            onClick={handleTriggerQueue} 
            disabled={isProcessing}
            className="bg-white/5 border-white/10 text-slate-300 hover:text-white"
          >
            <RefreshCw className={`ml-2 h-4 w-4 ${isProcessing ? 'animate-spin' : ''}`} />
            הפעל תזמונים ממתינים כעת
          </Button>
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-12 gap-12 mt-8">
          {/* Main Content Area */}
          <div className="xl:col-span-8 space-y-12">
            <section>
              <h2 className="text-2xl font-bold mb-6 text-white tracking-tight flex items-center gap-2">
                <span className="w-1.5 h-6 bg-indigo-500 rounded-full" />
                מכשירי חשמל
              </h2>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {mappedDishwashers.map((dishwasher) => (
                  <DishwasherCard
                    key={dishwasher.id}
                    appliance={dishwasher}
                    onSchedule={() => handleOpenSchedule(dishwasher)}
                    onControl={() => handleOpenControl(dishwasher)}
                    nextScheduledTime={dishwasher.nextScheduledTime}
                  />
                ))}
                <CoffeeMachineCard
                  nextStep={(() => {
                    const COFFEE_ID = '9103117a-3163-4aa6-a4fb-b0a50acf832a';
                    const upcoming = schedules
                      .filter(s => s.appliance_id === COFFEE_ID && (s.status === 'pending' || s.status === 'processing'))
                      .sort((a, b) => new Date(a.scheduled_time).getTime() - new Date(b.scheduled_time).getTime())[0];
                    if (!upcoming) return null;
                    const m = upcoming.last_error?.match(/\[COFFEE_STEP=(\w+)\]/);
                    // RESET (mains cycle) is the invisible lead-in to power-on.
                    const stepName = !m || m[1] === 'RESET' ? 'POWER_ON' : m[1];
                    if (stepName !== 'POWER_ON' && stepName !== 'PRESS' && stepName !== 'PRESS_RETRY' && stepName !== 'POWER_OFF') return null;
                    return { step: stepName as 'POWER_ON' | 'PRESS' | 'PRESS_RETRY' | 'POWER_OFF', targetTime: upcoming.scheduled_time };
                  })()}
                  onSchedule={() => handleOpenSchedule({
                    haId: '9103117a-3163-4aa6-a4fb-b0a50acf832a',
                    name: 'מכונת קפה',
                    nameHe: 'מכונת קפה',
                    type: 'CoffeeMaker',
                    status: 'ready'
                  })}
                />
              </div>
            </section>

            <section>
              <h2 className="text-2xl font-bold mb-6 text-white tracking-tight flex items-center gap-2">
                <span className="w-1.5 h-6 bg-emerald-500 rounded-full" />
                לוח זמנים מתוזמן
              </h2>
              <ScheduleTable 
                schedules={mappedSchedules} 
                onDelete={handleDeleteSchedule}
                onEdit={(schedule) => {
                  setEditingSchedule(schedule);
                  setScheduleSheetOpen(true);
                }}
              />
            </section>
          </div>

          {/* Sidebar Area */}
          <div className="xl:col-span-4 space-y-12">
            <section>
              <h2 className="text-2xl font-bold mb-6 text-white tracking-tight flex items-center gap-2">
                <span className="w-1.5 h-6 bg-purple-500 rounded-full" />
                בדיקת אוטומציות
              </h2>
              <AutomationHealthCheck />
            </section>

            <section>
              <h2 className="text-2xl font-bold mb-6 text-white tracking-tight flex items-center gap-2">
                <span className="w-1.5 h-6 bg-amber-500 rounded-full" />
                פעילות אחרונה
              </h2>
              <RecentActivity activity={mappedActivity} />
            </section>
          </div>
        </div>

        {/* The sheet for the fridge. See globals.css for why this is the only
            thing that survives @media print. */}
        <div className="print-only hidden">
          <header className="print-head">
            <h1>לוח הפעלות</h1>
            <p className="print-sub">
              {printGroups.length > 0
                ? `${printGroups[0].label} — ${printGroups[printGroups.length - 1].label}`
                : 'אין תזמונים קרובים'}
            </p>
          </header>

          {shabbat && (
            <div className="print-shabbat">
              <div className="print-shabbat-parsha">{shabbat.parsha}</div>
              <div className="print-shabbat-row">
                <div className="print-shabbat-cell">
                  <span className="print-shabbat-label">כניסת שבת</span>
                  <span className="print-shabbat-time">{shabbat.candleLighting}</span>
                </div>
                {shabbat.sunset && (
                  <div className="print-shabbat-cell">
                    <span className="print-shabbat-label">שקיעה</span>
                    <span className="print-shabbat-time">{shabbat.sunset}</span>
                  </div>
                )}
                <div className="print-shabbat-cell">
                  <span className="print-shabbat-label">צאת השבת</span>
                  <span className="print-shabbat-time">{shabbat.havdalah}</span>
                </div>
              </div>
            </div>
          )}

          {printSchedules.length === 0 ? (
            <p className="print-empty">אין תזמונים ל-3 הימים הקרובים.</p>
          ) : (
            printGroups.map(group => (
              <section key={group.label} className="print-day">
                <h2>{group.label}</h2>
                <table>
                  <tbody>
                    {group.items.map(schedule => (
                      <tr key={schedule.id}>
                        <td className="print-time">
                          {new Date(schedule.scheduled_time).toLocaleTimeString('he-IL', {
                            hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jerusalem',
                          })}
                        </td>
                        <td className="print-appliance">
                          {APPLIANCE_NAMES[schedule.appliance_id] || 'מכשיר'}
                        </td>
                        <td className="print-program">{programLabel(schedule.program_key)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            ))
          )}

          <footer className="print-foot">
            הופק {new Date().toLocaleString('he-IL', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jerusalem' })}
          </footer>
        </div>
      </div>

      <FloatingNav />

      <ScheduleSheet
        open={scheduleSheetOpen}
        onOpenChange={(open) => {
          setScheduleSheetOpen(open);
          if (!open) setEditingSchedule(null); // Clear editing state on close
        }}
        appliance={selectedAppliance}
        onAddSchedule={handleAddSchedule}
        editingSchedule={editingSchedule}
        onUpdateSchedule={handleUpdateSchedule}
      />
      
      <ControlSheet
        open={controlSheetOpen}
        onOpenChange={setControlSheetOpen}
        appliance={selectedAppliance}
        onAction={handleControlAction}
      />
    </div>
  );
}
