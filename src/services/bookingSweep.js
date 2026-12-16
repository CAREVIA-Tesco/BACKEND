// Bookings a professional never answered.
// - A "Waiting" booking that has not been accepted when its time is 1 hour past is expired: the slot is
//   released, the patient is told, and a booking made from a care request goes back to the care team.
// - A "Waiting" booking that is still unanswered after a while is flagged once to the professional and the
//   care team (sooner when the visit is close).
// Runs every 15 minutes while the API is up (and once at start-up).
import Appointment from '../models/Appointment.js';
import Payment from '../models/Payment.js';
import { notifyAppointment } from './notify.js';
import { syncEnquiryFromAppointment } from './requestFlow.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

export async function sweepBookings(now = new Date()) {
  const t = now.getTime();
  let expired = 0;
  let alerted = 0;

  const stale = await Appointment.find({ status: 'Waiting', scheduledAt: { $lt: new Date(t - HOUR) } }).limit(200);
  for (const appt of stale) {
    appt.status = 'Cancelled';
    appt.cancelledBy = 'system';
    await appt.save();
    await Payment.updateMany({ appointment: appt._id, status: 'Pending' }, { status: 'Failed' });
    await syncEnquiryFromAppointment(appt, 'Cancelled', 'system');
    await notifyAppointment(appt, 'Expired', 'system');
    expired += 1;
  }

  const unanswered = await Appointment.find({
    status: 'Waiting',
    waitingAlertAt: null,
    scheduledAt: { $gte: new Date(t - HOUR) },
    $or: [
      { updatedAt: { $lt: new Date(t - 6 * HOUR) } }, // 6 hours without an answer
      { scheduledAt: { $lt: new Date(t + 3 * HOUR) }, updatedAt: { $lt: new Date(t - 30 * MIN) } }, // visit soon
    ],
  }).limit(200);
  for (const appt of unanswered) {
    appt.waitingAlertAt = now;
    await appt.save();
    await notifyAppointment(appt, 'NotAnswered', 'system');
    alerted += 1;
  }
  if (expired || alerted) console.log(`[sweep] ${expired} unanswered booking(s) expired, ${alerted} reminder(s) sent`);
  return { expired, alerted };
}

let timer = null;
let running = false;
export function startBookingSweep(everyMs = 15 * MIN) {
  if (timer) return;
  const run = async () => {
    if (running) return;
    running = true;
    try { await sweepBookings(); } catch (e) { console.warn(`[sweep] ${e.message}`); } finally { running = false; }
  };
  setTimeout(run, 20 * 1000);
  timer = setInterval(run, everyMs);
  timer.unref?.();
}
