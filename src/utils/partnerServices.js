// Service-based partner dashboards.
//
// Every professional (doctor, nurse, caretaker, baby care, physio, lab) signs in with the same partner login
// (role "doctor"). Their registered profession + services decide which dashboard(s) they get, and every booking
// belongs to exactly one of those dashboards. Nothing here is stored separately: it is worked out from the
// Provider profile and the booking's serviceType.
// Keep in step with Frontend/src/data/partnerServices.js

import { istDay } from './slots.js';

export const DOCTOR_PROFESSIONS = ['MBBS Doctor', 'Homeopathy Doctor', 'BHMS', 'Ayurveda Doctor'];

export const PARTNER_SERVICES = {
  doctor: {
    key: 'doctor',
    label: 'Doctor Consultations',
    short: 'Doctor',
    // bookings of these service types belong here, plus any booking that has no service type
    serviceTypes: ['home-doctor', 'doctor-visit', 'ayurveda', 'homeopathy'],
    careTypes: [],
    // doctors can mark "reached" / "left" on home visits only (clinic and online stay as they are)
    attendance: true,
    attendanceVisits: ['home'],
  },
  'nurse-care': {
    key: 'nurse-care',
    label: 'Nurse Care',
    short: 'Nurse Care',
    serviceTypes: ['nurse-care'],
    careTypes: ['12 Hours Nursing Care', '24 Hours Nursing Care', 'Hourly Nursing Care', 'Day Shift Nursing', 'Night Shift Nursing'],
    attendance: true,
  },
  'care-taker': {
    key: 'care-taker',
    label: 'Caretaker',
    short: 'Caretaker',
    serviceTypes: ['care-taker'],
    careTypes: ['Hourly Care', '12 Hours Care', '24 Hours Care', 'Daily Care', 'Weekly Care', 'Monthly Care'],
    attendance: true,
  },
  'baby-care': {
    key: 'baby-care',
    label: 'Baby Care',
    short: 'Baby Care',
    serviceTypes: ['baby-care'],
    careTypes: ['Hourly Baby Care', '12 Hours Baby Care', '24 Hours Baby Care', 'Day Shift Baby Care', 'Night Shift Baby Care'],
    attendance: true,
  },
  physiotherapy: {
    key: 'physiotherapy',
    label: 'Physiotherapy',
    short: 'Physio',
    serviceTypes: ['physiotherapy'],
    careTypes: [],
    // check-in / check-out for home sessions only
    attendance: true,
    attendanceVisits: ['home'],
  },
  'lab-tests': {
    key: 'lab-tests',
    label: 'Lab Tests',
    short: 'Lab',
    serviceTypes: ['lab-tests'],
    careTypes: [],
    attendance: false,
  },
};

// the dashboard a profession gets first
const PRIMARY = { Nurse: 'nurse-care', Caretaker: 'care-taker', Physiotherapist: 'physiotherapy', 'Lab Centre': 'lab-tests' };

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
// registered service names / keys -> dashboard key
const NAME_TO_SERVICE = {
  nursecare: 'nurse-care', nursing: 'nurse-care',
  caretaker: 'care-taker', eldercare: 'care-taker',
  babycare: 'baby-care',
  physiotherapy: 'physiotherapy',
  labtests: 'lab-tests',
  homedoctor: 'doctor', doctorvisit: 'doctor', generalmedicine: 'doctor', ayurveda: 'doctor', homeopathy: 'doctor',
};

// Which dashboards this professional may open, primary first.
// The services they registered decide it; a profile without registered services gets its profession's dashboard.
// does this booking use check-in / check-out? (care duty always; doctor & physio only on home visits)
export function usesAttendance(svc, appt) {
  if (!svc?.attendance) return false;
  if (!svc.attendanceVisits) return true;
  return svc.attendanceVisits.includes(appt?.consultationType || '');
}

export function partnerServicesOf(provider) {
  if (!provider) return [];
  const natural = PRIMARY[provider.profession] || 'doctor';
  const isDoctor = DOCTOR_PROFESSIONS.includes(provider.profession) || !PRIMARY[provider.profession];
  const registered = [
    ...(provider.services || []).flatMap((s) => [s?.serviceKey, s?.name]),
    ...(provider.servicesOffered || []),
  ];
  const keys = [];
  for (const r of registered) {
    const k = NAME_TO_SERVICE[norm(r)];
    if (!k || keys.includes(k)) continue;
    if (k === 'doctor' && !isDoctor) continue; // the doctor dashboard is for doctors only
    keys.push(k);
  }
  if (!keys.length) return [natural];
  // the profession's own dashboard comes first when it is registered
  return keys.includes(natural) ? [natural, ...keys.filter((k) => k !== natural)] : keys;
}

// Mongo filter on Appointment.serviceType for one of the professional's dashboards.
// The primary dashboard also gets bookings with no (or an unknown) service type.
export function serviceTypeFilter(services, key) {
  const [primary] = services;
  const own = PARTNER_SERVICES[key]?.serviceTypes || [];
  if (key !== primary) return { serviceType: { $in: own } };
  const others = services.filter((k) => k !== key).flatMap((k) => PARTNER_SERVICES[k]?.serviceTypes || []);
  return others.length ? { serviceType: { $nin: others } } : {};
}

// The dashboard one booking belongs to
export function serviceOfAppointment(appt, services) {
  const st = appt?.serviceType;
  const hit = services.find((k) => (PARTNER_SERVICES[k]?.serviceTypes || []).includes(st));
  return hit || services[0] || 'doctor';
}

const hoursOf = (duration) => {
  const m = String(duration || '').match(/(\d+(\.\d+)?)/);
  return m ? Number(m[1]) : null;
};
const DAY_MS = 24 * 3600 * 1000;

// Care plan of a booking: what kind of care, which shift, how many hours a day, from / to and the hourly rate.
// Values the care team saved win; otherwise they are worked out from the booking.
export function carePlanOf(appt) {
  const saved = appt?.carePlan || {};
  const st = appt?.serviceType;
  const hoursPerDay = saved.hoursPerDay || hoursOf(appt?.duration) || null;
  const start = appt?.scheduledAt ? new Date(appt.scheduledAt) : null;
  const end = saved.endDate ? new Date(saved.endDate) : null;
  const days = start && end ? Math.max(1, Math.round((new Date(istDay(end)) - new Date(istDay(start))) / DAY_MS) + 1) : 1;
  // a shift that starts between 6 AM and 6 PM (India time) is a day shift
  const startHour = start ? Number(start.toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false })) : 9;
  const shift = saved.shift || (hoursPerDay && hoursPerDay >= 24 ? '24 Hours' : startHour >= 6 && startHour < 18 ? 'Day' : 'Night');

  let careType = saved.careType || '';
  if (!careType) {
    if (st === 'nurse-care') {
      careType = hoursPerDay >= 24 ? '24 Hours Nursing Care' : hoursPerDay >= 12 ? '12 Hours Nursing Care' : hoursPerDay ? 'Hourly Nursing Care' : shift === 'Night' ? 'Night Shift Nursing' : 'Day Shift Nursing';
    } else if (st === 'care-taker') {
      careType = days >= 28 ? 'Monthly Care' : days >= 7 ? 'Weekly Care' : days > 1 ? 'Daily Care' : hoursPerDay >= 24 ? '24 Hours Care' : hoursPerDay >= 12 ? '12 Hours Care' : 'Hourly Care';
    } else if (st === 'baby-care') {
      careType = hoursPerDay >= 24 ? '24 Hours Baby Care' : hoursPerDay >= 12 ? '12 Hours Baby Care' : hoursPerDay ? 'Hourly Baby Care' : shift === 'Night' ? 'Night Shift Baby Care' : 'Day Shift Baby Care';
    }
  }
  const fee = Number(appt?.fee || 0);
  const hourlyRate = saved.hourlyRate || (hoursPerDay && fee ? Math.round(fee / (hoursPerDay * days)) : null);
  return {
    careType: careType || null,
    shift: hoursPerDay && hoursPerDay >= 24 ? '24 Hours' : shift,
    hoursPerDay,
    startDate: start,
    endDate: end || start,
    days,
    hourlyRate,
    saved: !!(saved.careType || saved.endDate || saved.hourlyRate || saved.shift || saved.hoursPerDay),
  };
}

// Attendance summary for a booking (minutes are whole numbers)
export function attendanceSummary(appt) {
  const list = appt?.attendance || [];
  const plan = carePlanOf(appt);
  const plannedMin = plan.hoursPerDay ? plan.hoursPerDay * 60 : null;
  let worked = 0;
  let extra = 0;
  const entries = list.map((a) => {
    const end = a.checkOutAt ? new Date(a.checkOutAt) : null;
    const minutes = end ? Math.max(0, Math.round((end - new Date(a.checkInAt)) / 60000)) : null;
    const extraMinutes = minutes != null && plannedMin ? Math.max(0, minutes - plannedMin) : 0;
    if (minutes != null) worked += minutes;
    extra += extraMinutes;
    return {
      id: a._id?.toString(),
      date: a.date,
      checkInAt: a.checkInAt,
      checkOutAt: a.checkOutAt || null,
      minutes,
      extraMinutes,
      note: a.note || '',
      handover: a.handover || '',
    };
  });
  const open = entries.find((e) => !e.checkOutAt) || null;
  return {
    entries,
    open,
    daysPresent: new Set(entries.map((e) => e.date)).size,
    workedMinutes: worked,
    extraMinutes: extra,
    extraCharge: plan.hourlyRate ? Math.round((extra / 60) * plan.hourlyRate) : 0,
    lastHandover: [...entries].reverse().find((e) => e.handover)?.handover || '',
  };
}

// Ongoing = confirmed and either checked in now, or a multi-day booking whose dates include today
export function isOngoing(appt, now = new Date()) {
  if (appt?.status !== 'Confirmed') return false;
  if ((appt.attendance || []).some((a) => !a.checkOutAt)) return true;
  const plan = carePlanOf(appt);
  if (plan.days > 1 && plan.startDate && plan.endDate) {
    const today = istDay(now);
    return istDay(plan.startDate) <= today && today <= istDay(plan.endDate);
  }
  return false;
}
