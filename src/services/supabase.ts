import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AppData, TaskTemplate, DayLog } from '../types';

let cachedClient: SupabaseClient | null = null;
let currentUrl: string | null = null;
let currentKey: string | null = null;

export function getSupabaseClient(url?: string, key?: string): SupabaseClient | null {
  const envUrl = (import.meta as any).env?.VITE_SUPABASE_URL;
  const envKey = (import.meta as any).env?.VITE_SUPABASE_ANON_KEY;

  const targetUrl = url || envUrl;
  const targetKey = key || envKey;

  if (!targetUrl || !targetKey) {
    return null;
  }

  if (cachedClient && currentUrl === targetUrl && currentKey === targetKey) {
    return cachedClient;
  }

  try {
    cachedClient = createClient(targetUrl, targetKey);
    currentUrl = targetUrl;
    currentKey = targetKey;
    return cachedClient;
  } catch (err) {
    console.error('Error initializing Supabase client:', err);
    return null;
  }
}

export function parseTimestamp(ts?: string | null): number {
  if (!ts) return 0;
  const time = new Date(ts).getTime();
  return isNaN(time) ? 0 : time;
}

/**
 * Returns the partition key for user_routines table in Supabase
 * e.g. "user@example.com#planner" so it shares the same Supabase database seamlessly with Ежедневки!
 */
export function getPlannerCloudEmail(email: string): string {
  const clean = (email || 'default@planner.app').trim();
  if (clean.endsWith('#planner')) return clean;
  return `${clean}#planner`;
}

/**
 * Safe Conflict-Free (LWW) merge of remote and local application state
 */
export function mergeAppData(remote: AppData, local: AppData): AppData {
  const allDeletedTaskIds = new Set([
    ...(remote.deletedTaskIds || []),
    ...(local.deletedTaskIds || []),
  ]);

  const allDeletedCats = new Set([
    ...(remote.deletedCategories || []),
    ...(local.deletedCategories || []),
  ]);

  // Merge tasks: include non-deleted tasks
  const taskMap = new Map<string, TaskTemplate>();
  (remote.tasks || []).forEach((t) => {
    if (!allDeletedTaskIds.has(t.id)) {
      taskMap.set(t.id, t);
    }
  });
  (local.tasks || []).forEach((t) => {
    if (!allDeletedTaskIds.has(t.id)) {
      taskMap.set(t.id, t);
    }
  });

  // Merge categories
  const localCats = Array.isArray(local.categories) ? local.categories : [];
  const remoteCats = Array.isArray(remote.categories) ? remote.categories : [];
  const mergedCatsSet = new Set<string>();
  localCats.forEach((c) => {
    if (!allDeletedCats.has(c)) mergedCatsSet.add(c);
  });
  remoteCats.forEach((c) => {
    if (!allDeletedCats.has(c)) mergedCatsSet.add(c);
  });
  const mergedCategories = Array.from(mergedCatsSet);

  // Merge day history
  const allDates = new Set([
    ...Object.keys(remote.history || {}),
    ...Object.keys(local.history || {}),
  ]);
  const mergedHistory: Record<string, DayLog> = {};

  allDates.forEach((dateStr) => {
    const rLog = remote.history?.[dateStr];
    const lLog = local.history?.[dateStr];

    if (!rLog) {
      mergedHistory[dateStr] = lLog!;
      return;
    }
    if (!lLog) {
      mergedHistory[dateStr] = rLog;
      return;
    }

    // ---- LWW (Last-Write-Wins) merge of task progress and completion across devices ----
    const getProgressTimestamp = (p?: import('../types').TaskProgressState): number => {
      if (!p) return 0;
      return p.updatedAt || p.pausedTimestamp || p.lastStartedTimestamp || 0;
    };

    const allProgressTaskIds = new Set([
      ...Object.keys(rLog.progress || {}),
      ...Object.keys(lLog.progress || {}),
    ]);

    const mergedProgress: Record<string, import('../types').TaskProgressState> = {};
    const mergedCompletedTaskIdsSet = new Set<string>();

    allProgressTaskIds.forEach((taskId) => {
      const rProg = (rLog.progress || {})[taskId];
      const lProg = (lLog.progress || {})[taskId];
      if (!rProg) {
        mergedProgress[taskId] = lProg!;
        if (lProg!.status === 'completed') mergedCompletedTaskIdsSet.add(taskId);
        return;
      }
      if (!lProg) {
        mergedProgress[taskId] = rProg;
        if (rProg.status === 'completed') mergedCompletedTaskIdsSet.add(taskId);
        return;
      }

      // Pick the most recently updated progress record (Last-Write-Wins)
      const tLocal = getProgressTimestamp(lProg);
      const tRemote = getProgressTimestamp(rProg);
      const winner = tLocal >= tRemote ? lProg : rProg;
      mergedProgress[taskId] = winner;

      if (winner.status === 'completed') {
        mergedCompletedTaskIdsSet.add(taskId);
      }
    });

    // Also include any tasks in completedTaskIds that have no explicit progress record
    (lLog.completedTaskIds || []).forEach((id) => {
      if (mergedProgress[id] && mergedProgress[id].status !== 'completed') return;
      mergedCompletedTaskIdsSet.add(id);
    });
    (rLog.completedTaskIds || []).forEach((id) => {
      if (mergedProgress[id] && mergedProgress[id].status !== 'completed') return;
      mergedCompletedTaskIdsSet.add(id);
    });

    const mergedCompletedAt: Record<string, string> = {
      ...(rLog.completedAt || {}),
      ...(lLog.completedAt || {}),
    };
    for (const id in mergedCompletedAt) {
      if (!mergedCompletedTaskIdsSet.has(id)) {
        delete mergedCompletedAt[id];
      }
    }

    const allExcluded = new Set([
      ...(rLog.excludedTaskIds || []),
      ...(lLog.excludedTaskIds || []),
    ]);

    // Merge day overrides with LWW awareness so reset tasks do not have obsolete overrides resurrected
    const mergedOverrides: Record<string, import('../types').DayTaskOverride> = {};
    const allOverrideTaskIds = new Set([
      ...Object.keys(rLog.overrides || {}),
      ...Object.keys(lLog.overrides || {}),
    ]);

    allOverrideTaskIds.forEach((taskId) => {
      const lOv = lLog.overrides?.[taskId];
      const rOv = rLog.overrides?.[taskId];
      const lProg = lLog.progress?.[taskId];
      const rProg = rLog.progress?.[taskId];
      const tLocal = getProgressTimestamp(lProg);
      const tRemote = getProgressTimestamp(rProg);

      // If local explicitly reset this task to idle more recently than remote, do not resurrect remote override
      if (tLocal > tRemote && lProg?.status === 'idle') {
        if (lOv) {
          mergedOverrides[taskId] = lOv;
        }
      } else if (tRemote > tLocal && rProg?.status === 'idle') {
        if (rOv) {
          mergedOverrides[taskId] = rOv;
        }
      } else if (tLocal >= tRemote) {
        if (lOv) mergedOverrides[taskId] = lOv;
        else if (rOv) mergedOverrides[taskId] = rOv;
      } else {
        if (rOv) mergedOverrides[taskId] = rOv;
        else if (lOv) mergedOverrides[taskId] = lOv;
      }
    });

    mergedHistory[dateStr] = {
      completedTaskIds: Array.from(mergedCompletedTaskIdsSet).filter((id) => !allDeletedTaskIds.has(id)),
      excludedTaskIds: Array.from(allExcluded).filter((id) => !allDeletedTaskIds.has(id)),
      completedAt: mergedCompletedAt,
      overrides: mergedOverrides,
      progress: mergedProgress,
    };
  });

  // Merge Web Push subscriptions across devices by endpoint
  const pushSubMap = new Map<string, import('../types').PushSubscriptionRecord>();
  [...(remote.pushSubscriptions || []), ...(local.pushSubscriptions || [])].forEach((sub) => {
    if (!sub || !sub.endpoint) return;
    const existing = pushSubMap.get(sub.endpoint);
    if (!existing || (sub.updatedAt || 0) >= (existing.updatedAt || 0)) {
      pushSubMap.set(sub.endpoint, sub);
    }
  });

  return {
    ...local,
    tasks: Array.from(taskMap.values()),
    deletedTaskIds: Array.from(allDeletedTaskIds),
    categories: mergedCategories,
    deletedCategories: Array.from(allDeletedCats),
    history: mergedHistory,
    pushSubscriptions: Array.from(pushSubMap.values()).slice(-10),
  };
}

/**
 * Push local data to Supabase with automatic merge
 */
export async function pushToCloud(
  appData: AppData,
  url?: string,
  key?: string
): Promise<{ success: boolean; data?: AppData; updatedAt?: string; message?: string }> {
  const client = getSupabaseClient(url, key);
  if (!client) return { success: false, message: 'Supabase не настроен' };

  const cloudEmail = getPlannerCloudEmail(appData?.account?.email);
  const now = new Date().toISOString();

  try {
    const { data: remoteRecord } = await client
      .from('user_routines')
      .select('data, updated_at')
      .eq('user_email', cloudEmail)
      .maybeSingle();

    let dataToPush = appData;
    if (remoteRecord && remoteRecord.data) {
      dataToPush = mergeAppData(remoteRecord.data as AppData, appData);
    }

    const { error } = await client.from('user_routines').upsert({
      user_email: cloudEmail,
      data: dataToPush,
      updated_at: now,
    });

    if (error) {
      console.warn('Push error to Supabase:', error);
      return { success: false, message: error.message };
    }
    return { success: true, data: dataToPush, updatedAt: now };
  } catch (err: any) {
    return { success: false, message: err?.message || 'Ошибка отправки' };
  }
}

/**
 * Fast fetch remote data from Supabase
 */
export async function fetchFromCloud(
  url?: string,
  key?: string,
  email = 'user@planner.app'
): Promise<{ success: boolean; data?: AppData; updatedAt?: string }> {
  const client = getSupabaseClient(url, key);
  if (!client) return { success: false };

  const cloudEmail = getPlannerCloudEmail(email);

  try {
    const { data: remoteRecord, error } = await client
      .from('user_routines')
      .select('data, updated_at')
      .eq('user_email', cloudEmail)
      .maybeSingle();

    if (error) {
      return { success: false };
    }

    if (remoteRecord && remoteRecord.data) {
      return {
        success: true,
        data: remoteRecord.data as AppData,
        updatedAt: remoteRecord.updated_at,
      };
    }
    return { success: false };
  } catch {
    return { success: false };
  }
}

/**
 * Manual sync button trigger
 */
export async function syncWithCloud(
  appData: AppData,
  url?: string,
  key?: string
): Promise<{ success: boolean; data?: AppData; updatedAt?: string; message?: string }> {
  const client = getSupabaseClient(url, key);
  if (!client) {
    return {
      success: false,
      message: 'Supabase не настроен: укажите URL и Anon Key в настройках аккаунта',
    };
  }

  const cloudEmail = getPlannerCloudEmail(appData?.account?.email);

  try {
    const { data: remoteRecord } = await client
      .from('user_routines')
      .select('data, updated_at')
      .eq('user_email', cloudEmail)
      .maybeSingle();

    const now = new Date().toISOString();

    if (remoteRecord && remoteRecord.data) {
      const remoteData = remoteRecord.data as AppData;
      const mergedData = mergeAppData(remoteData, appData);

      await client.from('user_routines').upsert({
        user_email: cloudEmail,
        data: mergedData,
        updated_at: now,
      });

      return {
        success: true,
        data: mergedData,
        updatedAt: now,
        message: 'Данные успешно синхронизированы с облаком!',
      };
    } else {
      const { error: upsertError } = await client.from('user_routines').upsert({
        user_email: cloudEmail,
        data: appData,
        updated_at: now,
      });

      if (upsertError) {
        return { success: false, message: `Ошибка сохранения в облако: ${upsertError.message}` };
      }

      return {
        success: true,
        data: appData,
        updatedAt: now,
        message: 'Данные сохранены в облаке!',
      };
    }
  } catch (error: any) {
    return { success: false, message: error?.message || 'Ошибка подключения к облаку' };
  }
}
