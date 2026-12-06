import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const VAPID_PUBLIC_KEY = Deno.env.get('VAPID_PUBLIC_KEY') ?? '';
const VAPID_PRIVATE_KEY = Deno.env.get('VAPID_PRIVATE_KEY') ?? '';
const VAPID_SUBJECT = Deno.env.get('VAPID_SUBJECT') ?? 'mailto:planner@example.com';

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

Deno.serve(async (_req) => {
  try {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
      return new Response(
        JSON.stringify({ error: 'Missing required environment variables' }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const { data: rows, error } = await supabase
      .from('user_routines')
      .select('email, data')
      .like('email', '%#planner');

    if (error) {
      return new Response(JSON.stringify({ error: error.message }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const now = Date.now();
    let notificationsSent = 0;
    let usersUpdated = 0;

    for (const row of rows || []) {
      const appData = row.data;
      if (!appData || !appData.history || !Array.isArray(appData.pushSubscriptions)) {
        continue;
      }
      if (appData.pushSubscriptions.length === 0) {
        continue;
      }

      let modified = false;
      const deadEndpoints = new Set<string>();

      for (const dateStr of Object.keys(appData.history)) {
        const dayLog = appData.history[dateStr];
        if (!dayLog || !dayLog.progress) continue;

        for (const taskId of Object.keys(dayLog.progress)) {
          const prog = dayLog.progress[taskId];
          if (!prog || prog.status !== 'running' || prog.alarmFired || !prog.lastStartedTimestamp) {
            continue;
          }

          const elapsedSec = Math.max(0, (now - prog.lastStartedTimestamp) / 1000);
          const totalWorked = (prog.workedSeconds || 0) + elapsedSec;
          const plannedSec = prog.plannedDurationSeconds || 0;

          if (plannedSec > 0 && totalWorked >= plannedSec) {
            const task = (appData.tasks || []).find((t: { id: string; title?: string }) => t.id === taskId);
            const title = task?.title ? `Время вышло: «${task.title}»` : 'Время задачи вышло';
            const totalMin = Math.round(plannedSec / 60);
            const hours = Math.floor(totalMin / 60);
            const mins = totalMin % 60;
            const durationText =
              hours > 0 && mins > 0
                ? `${hours} ч ${mins} мин`
                : hours > 0
                  ? `${hours} ч`
                  : `${mins} мин`;

            const payload = JSON.stringify({
              title,
              body: `Запланированное время ${durationText} полностью отработано!`,
              tag: `task_alarm_${taskId}`,
              url: './',
            });

            for (const sub of appData.pushSubscriptions) {
              if (!sub?.endpoint || deadEndpoints.has(sub.endpoint)) continue;
              try {
                await webpush.sendNotification(
                  {
                    endpoint: sub.endpoint,
                    keys: sub.keys,
                  },
                  payload
                );
                notificationsSent += 1;
              } catch (pushErr: any) {
                if (pushErr?.statusCode === 404 || pushErr?.statusCode === 410) {
                  deadEndpoints.add(sub.endpoint);
                } else {
                  console.error('Push send error:', pushErr?.message || pushErr);
                }
              }
            }

            // Mark alarm as fired and freeze task so neither server nor client re-fires it
            dayLog.progress[taskId] = {
              ...prog,
              status: 'paused',
              workedSeconds: plannedSec,
              lastStartedTimestamp: null,
              pausedTimestamp: now,
              alarmFired: true,
              updatedAt: now,
            };
            modified = true;
          }
        }
      }

      if (deadEndpoints.size > 0) {
        appData.pushSubscriptions = appData.pushSubscriptions.filter(
          (s: { endpoint: string }) => !deadEndpoints.has(s.endpoint)
        );
        modified = true;
      }

      if (modified) {
        const { error: updateErr } = await supabase
          .from('user_routines')
          .update({
            data: appData,
            updated_at: new Date().toISOString(),
          })
          .eq('email', row.email);

        if (!updateErr) {
          usersUpdated += 1;
        }
      }
    }

    return new Response(
      JSON.stringify({ ok: true, notificationsSent, usersUpdated }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err?.message || 'Internal error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
});
