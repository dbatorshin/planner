import type { PushSubscriptionRecord } from '../types';

export const VAPID_PUBLIC_KEY =
  'BCXB1-fwZL5BbeZmOmzIZyZziAhOX535_30pFydoAd1Fyeu65ohvZDGNLoqZPKB2IA25r1j56jO0mKBA3jWTcGk';

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export function isPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

export function isIosStandaloneRequired(): boolean {
  if (typeof window === 'undefined') return false;
  const ua = window.navigator.userAgent || '';
  const isIos = /iPad|iPhone|iPod/.test(ua) || (ua.includes('Mac') && 'ontouchend' in document);
  if (!isIos) return false;
  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (window.navigator as any).standalone === true;
  return !isStandalone;
}

function getDeviceHint(): string {
  if (typeof navigator === 'undefined') return 'device';
  const ua = navigator.userAgent || '';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Mac/i.test(ua)) return 'Mac';
  return 'Browser';
}

export async function subscribeToWebPush(): Promise<{
  ok: boolean;
  subscription?: PushSubscriptionRecord;
  reason?: string;
}> {
  if (!isPushSupported()) {
    return {
      ok: false,
      reason: isIosStandaloneRequired() ? 'ios_add_to_home' : 'unsupported',
    };
  }

  if (Notification.permission !== 'granted') {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      return { ok: false, reason: 'permission_denied' };
    }
  }

  try {
    const registration = await navigator.serviceWorker.ready;
    let sub = await registration.pushManager.getSubscription();
    if (!sub) {
      sub = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY) as BufferSource,
      });
    }

    const json = sub.toJSON();
    if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
      return { ok: false, reason: 'invalid_subscription' };
    }

    return {
      ok: true,
      subscription: {
        endpoint: json.endpoint,
        keys: {
          p256dh: json.keys.p256dh,
          auth: json.keys.auth,
        },
        updatedAt: Date.now(),
        deviceHint: getDeviceHint(),
      },
    };
  } catch (err) {
    console.warn('Web Push subscription error:', err);
    return { ok: false, reason: 'subscribe_failed' };
  }
}

export async function getExistingPushSubscription(): Promise<PushSubscriptionRecord | null> {
  if (!isPushSupported() || Notification.permission !== 'granted') return null;
  try {
    const registration = await navigator.serviceWorker.ready;
    const sub = await registration.pushManager.getSubscription();
    if (!sub) return null;
    const json = sub.toJSON();
    if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) return null;
    return {
      endpoint: json.endpoint,
      keys: {
        p256dh: json.keys.p256dh,
        auth: json.keys.auth,
      },
      updatedAt: Date.now(),
      deviceHint: getDeviceHint(),
    };
  } catch {
    return null;
  }
}
