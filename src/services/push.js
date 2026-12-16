// Phone push notifications for the Carevaa mobile app (Expo push service).
// The app registers its Expo push token after sign-in (POST /api/notifications/push-token); every in-app
// notification created by services/notify.js is also sent to the user's phones. Failures never break
// the action that caused the notification.
import User from '../models/User.js';

const EXPO_URL = 'https://exp.host/--/api/v2/push/send';
const isExpoToken = (t) => /^Expo(nent)?PushToken\[[^\]]+\]$/.test(String(t || ''));

export const validPushToken = isExpoToken;

export async function sendPush(userIds, { title, body, link, type } = {}) {
  try {
    const ids = [...new Set((userIds || []).filter(Boolean).map(String))];
    if (!ids.length || typeof fetch !== 'function') return;
    const users = await User.find({ _id: { $in: ids } }).select('+pushTokens').lean();
    const tokens = [...new Set(users.flatMap((u) => u.pushTokens || []).filter(isExpoToken))];
    if (!tokens.length) return;
    const messages = tokens.map((to) => ({
      to,
      title: String(title || 'Carevaa').slice(0, 100),
      body: String(body || '').slice(0, 240),
      sound: 'default',
      channelId: 'updates',
      priority: 'high',
      data: { link: link || '', type: type || '' },
    }));
    for (let i = 0; i < messages.length; i += 100) {
      const chunk = messages.slice(i, i + 100);
      const res = await fetch(EXPO_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(chunk),
        signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
      });
      const out = await res.json().catch(() => null);
      // forget tokens of phones that uninstalled the app / turned notifications off
      const dead = (out?.data || []).map((r, k) => (r?.details?.error === 'DeviceNotRegistered' ? chunk[k].to : null)).filter(Boolean);
      if (dead.length) await User.updateMany({ pushTokens: { $in: dead } }, { $pull: { pushTokens: { $in: dead } } });
    }
  } catch (e) {
    console.warn(`[push] ${e.message}`);
  }
}
