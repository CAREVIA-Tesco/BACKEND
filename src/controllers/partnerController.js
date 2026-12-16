// Partner dashboard API (doctors, nurses, caretakers, baby care, physio and lab partners).
// Every route here works on the signed-in professional's own profile and bookings only.
import Provider from '../models/Provider.js';
import Appointment from '../models/Appointment.js';
import Payment from '../models/Payment.js';
import Enquiry from '../models/Enquiry.js';
import Review from '../models/Review.js';
import { ApiError, asyncHandler } from '../middleware/error.js';
import { notifyAdmins, notifyProvider, notifyAppointment, notifyUser, LINKS } from '../services/notify.js';
import { PARTNER_SERVICES, partnerServicesOf, serviceTypeFilter, serviceOfAppointment, isOngoing, carePlanOf, DOCTOR_PROFESSIONS, usesAttendance } from '../utils/partnerServices.js';
import { istDay, offersOf } from '../utils/slots.js';
import { shortDate } from '../utils/format.js';
import { COMMISSION, settle, isCash } from '../utils/settlement.js';

const ACTIVE = ['Waiting', 'Confirmed'];
const clean = (v, max = 500) => String(v ?? '').trim().slice(0, max);

// The signed-in professional and the dashboards they may open
export async function loadPartner(req, select = '') {
  const provider = await Provider.findOne({ user: req.user._id }).select(select);
  if (!provider) throw new ApiError(404, 'Please complete your professional profile first');
  return { provider, services: partnerServicesOf(provider) };
}

// ?service=… must be one of the professional's own dashboards
export function pickService(services, requested) {
  if (!requested) return services[0];
  if (!services.includes(requested)) throw new ApiError(403, 'This service is not part of your registration');
  return requested;
}

// what each dashboard shows (menu + sections); the frontend builds the menu from this list
function serviceInfo(key, provider) {
  const s = PARTNER_SERVICES[key];
  const offers = offersOf(provider);
  const info = { key, label: s.label, short: s.short, careTypes: s.careTypes, attendance: s.attendance, attendanceVisits: s.attendanceVisits || null };
  if (key === 'doctor') {
    // only the consultations this doctor registered for
    info.consultations = [
      offers.clinic && 'General Consultation (Clinic)',
      offers.online && 'Online Consultation',
      offers.home && 'Home Visit',
      'Follow-up Visits',
    ].filter(Boolean);
    info.offers = offers;
  }
  return info;
}

const sum = (list, f) => list.reduce((t, x) => t + (Number(f(x)) || 0), 0);

// money for the whole account (payouts are not split by service) + gross per booking
async function moneyOf(provider) {
  const payments = await Payment.find({ provider: provider._id }).select('appointment amount type status paidAt createdAt note method txnId appointmentCode patientName').sort({ createdAt: -1 }).lean();
  // cash collected at the visit stays with the professional – see utils/settlement.js
  return { payments, ...settle(payments) };
}

// GET /api/partner/overview?service=nurse-care
export const overview = asyncHandler(async (req, res) => {
  const { provider, services } = await loadPartner(req);
  const key = pickService(services, req.query.service);
  const appts = await Appointment.find({ provider: provider._id, ...serviceTypeFilter(services, key) }).sort({ scheduledAt: 1 });
  const now = new Date();
  const today = istDay(now);
  const ongoing = appts.filter((a) => isOngoing(a, now));
  const ongoingIds = new Set(ongoing.map((a) => a.id));
  const upcoming = appts.filter((a) => ACTIVE.includes(a.status) && !ongoingIds.has(a.id));
  const completed = appts.filter((a) => a.status === 'Completed');
  const cancelled = appts.filter((a) => a.status === 'Cancelled');

  // follow-ups: a patient who already had a completed visit with this professional
  const seen = new Map();
  let followUps = 0;
  [...appts].sort((a, b) => a.scheduledAt - b.scheduledAt).forEach((a) => {
    const who = a.patientUser?.toString() || String(a.patientPhone || a.patientName || '').replace(/\D/g, '').slice(-10) || a.patientName;
    if (seen.get(who) && ACTIVE.includes(a.status)) followUps += 1;
    if (a.status === 'Completed') seen.set(who, true);
  });

  const careTypeCounts = {};
  appts.filter((a) => a.status !== 'Cancelled').forEach((a) => {
    const t = carePlanOf(a).careType;
    if (t) careTypeCounts[t] = (careTypeCounts[t] || 0) + 1;
  });

  const money = await moneyOf(provider);
  const ids = new Set(appts.map((a) => a.id));
  const serviceGross = sum(money.payments.filter((p) => p.type === 'Payment' && p.status === 'Success' && ids.has(p.appointment?.toString())), (p) => p.amount);
  const openShift = appts.find((a) => (a.attendance || []).some((x) => !x.checkOutAt));

  res.json({
    success: true,
    services: services.map((k) => serviceInfo(k, provider)),
    service: serviceInfo(key, provider),
    availability: { online: !!provider.availability?.online, updatedAt: provider.availability?.updatedAt || null },
    profileStatus: provider.status,
    stats: {
      total: appts.length,
      upcoming: upcoming.length,
      ongoing: ongoing.length,
      completed: completed.length,
      cancelled: cancelled.length,
      waiting: appts.filter((a) => a.status === 'Waiting').length,
      today: appts.filter((a) => ACTIVE.includes(a.status) && istDay(a.scheduledAt) === today).length + ongoing.filter((a) => istDay(a.scheduledAt) !== today).length,
      followUps,
      patients: new Set(appts.map((a) => a.patientUser?.toString() || a.patientPhone || a.patientName)).size,
    },
    careTypeCounts,
    earnings: {
      service: { gross: serviceGross, net: serviceGross - Math.round(serviceGross * COMMISSION) },
      total: money.net,
      gross: money.gross,
      commission: money.commission,
      paidOut: money.paidOut,
      pendingPayout: money.pendingPayout,
      available: money.available,
      cashCollected: money.cashCollected,
      commissionDue: money.commissionDue,
    },
    rating: { average: provider.reviews ? Number(provider.rating || 0).toFixed(1) : null, count: provider.reviews || 0 },
    checkedIn: openShift ? { appointmentId: openShift.id, code: openShift.code, patient: openShift.patientName, since: openShift.attendance.find((x) => !x.checkOutAt).checkInAt } : null,
  });
});

// PATCH /api/partner/availability  { online: true|false }
export const setAvailability = asyncHandler(async (req, res) => {
  const { provider } = await loadPartner(req);
  if (typeof req.body?.online !== 'boolean') throw new ApiError(400, 'Choose online or offline');
  if (req.body.online && provider.status !== 'ACTIVE') throw new ApiError(400, 'You can go online once the Carevaa team approves your profile');
  provider.availability = { online: req.body.online, updatedAt: new Date() };
  await provider.save();
  res.json({ success: true, availability: provider.availability, message: req.body.online ? 'You are online – the care team can send you bookings' : 'You are offline' });
});

// GET /api/partner/customers?service=  – patient / customer history built from the professional's own bookings
export const customers = asyncHandler(async (req, res) => {
  const { provider, services } = await loadPartner(req);
  const key = pickService(services, req.query.service);
  const appts = await Appointment.find({ provider: provider._id, ...serviceTypeFilter(services, key) }).sort({ scheduledAt: -1 });
  const map = new Map();
  for (const a of appts) {
    const id = a.patientUser?.toString() || `p:${String(a.patientPhone || '').replace(/\D/g, '').slice(-10) || a.patientName}`;
    const row = map.get(id) || { id, name: a.patientName, phone: null, visits: 0, completed: 0, cancelled: 0, upcoming: 0, spent: 0, lastVisit: null, nextVisit: null, location: '', bookings: [] };
    row.visits += 1;
    if (a.status === 'Completed') { row.completed += 1; if (a.paymentStatus === 'Paid') row.spent += a.fee || 0; if (!row.lastVisit || a.scheduledAt > row.lastVisit) row.lastVisit = a.scheduledAt; }
    if (a.status === 'Cancelled') row.cancelled += 1;
    if (ACTIVE.includes(a.status)) { row.upcoming += 1; if (!row.nextVisit || a.scheduledAt < row.nextVisit) row.nextVisit = a.scheduledAt; }
    // contact details only once the professional has confirmed a booking with this person
    if (a.status !== 'Waiting' && a.patientPhone) row.phone = a.patientPhone;
    if (!row.location && a.consultationType === 'home') row.location = a.location;
    row.bookings.push({ id: a.id, code: a.code, date: shortDate(a.scheduledAt), time: a.timeSlot, status: a.status, type: a.consultationType, careType: carePlanOf(a).careType, fee: a.fee, notes: a.status === 'Completed' ? a.visitNotes || null : null });
    map.set(id, row);
  }
  const list = [...map.values()].map((r) => ({ ...r, lastVisitLabel: r.lastVisit ? shortDate(r.lastVisit) : '-', nextVisitLabel: r.nextVisit ? shortDate(r.nextVisit) : '-' }));
  res.json({ success: true, customers: list });
});

// GET /api/partner/earnings  – earnings, payout balance, payout history and bank account
export const earnings = asyncHandler(async (req, res) => {
  const { provider, services } = await loadPartner(req);
  const money = await moneyOf(provider);
  const appts = await Appointment.find({ provider: provider._id }).select('code serviceType patientName scheduledAt fee status paymentStatus duration carePlan consultationType').lean();
  const byId = new Map(appts.map((a) => [a._id.toString(), a]));
  const ledger = money.payments.filter((p) => p.type !== 'Payout').map((p) => {
    const a = byId.get(p.appointment?.toString());
    return {
      id: p._id.toString(),
      txnId: p.txnId,
      code: p.appointmentCode || a?.code,
      patient: p.patientName,
      service: a ? PARTNER_SERVICES[serviceOfAppointment(a, services)]?.label : '',
      careType: a ? carePlanOf(a).careType : null,
      date: shortDate(p.paidAt || p.createdAt),
      amount: p.amount,
      net: p.type === 'Payment' && p.status === 'Success' ? p.amount - Math.round(p.amount * COMMISSION) : 0,
      type: p.type,
      status: p.status,
      // who holds the money: cash is collected by the professional at the visit
      collectedBy: p.type === 'Payment' ? (isCash(p) ? 'you' : 'carevaa') : null,
    };
  });
  const payouts = money.payments.filter((p) => p.type === 'Payout').map((p) => ({ id: p._id.toString(), txnId: p.txnId, amount: p.amount, status: p.status === 'Success' ? 'Paid' : p.status === 'Pending' ? 'Requested' : p.status, note: p.note, date: shortDate(p.paidAt || p.createdAt) }));
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  const thisMonth = sum(money.payments.filter((p) => p.type === 'Payment' && p.status === 'Success' && new Date(p.paidAt || p.createdAt) >= monthStart), (p) => p.amount);
  res.json({
    success: true,
    summary: {
      gross: money.gross, commission: money.commission, net: money.net, commissionRate: COMMISSION * 100,
      paidOut: money.paidOut, pendingPayout: money.pendingPayout, available: money.available,
      // cash the professional collected at visits (already with them) and the Carevaa commission they owe on it
      cashCollected: money.cashCollected, onlineGross: money.onlineGross, commissionDue: money.commissionDue, commissionPaid: money.commissionPaid,
      thisMonth: thisMonth - Math.round(thisMonth * COMMISSION),
      unpaidBookings: sum(appts.filter((a) => a.status !== 'Cancelled' && a.paymentStatus === 'Pending'), (a) => a.fee),
    },
    ledger,
    payouts,
    bank: { holderName: provider.bank?.holderName || '', bankName: provider.bank?.bankName || '', accountLast4: provider.bank?.accountLast4 || '', ifsc: provider.bank?.ifsc || '' },
  });
});

// POST /api/partner/payouts  – ask the Carevaa team to transfer the available balance
export const requestPayout = asyncHandler(async (req, res) => {
  const { provider } = await loadPartner(req);
  if (provider.status !== 'ACTIVE') throw new ApiError(400, 'Payouts start once your profile is approved');
  if (!provider.bank?.accountLast4 || !provider.bank?.ifsc) throw new ApiError(400, 'Please add your bank account before requesting a payout');
  const money = await moneyOf(provider);
  if (money.pendingPayout > 0) throw new ApiError(409, 'You already have a payout request in progress');
  if (money.available < 1) throw new ApiError(400, 'There is no balance available for payout yet');
  const asked = req.body?.amount === undefined || req.body?.amount === '' ? money.available : Math.round(Number(req.body.amount));
  if (!Number.isFinite(asked) || asked < 1) throw new ApiError(400, 'Enter a valid amount');
  if (asked > money.available) throw new ApiError(400, `You can request up to ₹${money.available.toLocaleString('en-IN')}`);
  const payout = await Payment.create({
    provider: provider._id,
    providerName: provider.name,
    amount: asked,
    method: 'bank',
    status: 'Pending',
    type: 'Payout',
    note: `Payout requested to A/C ••••${provider.bank.accountLast4}`,
  });
  await notifyAdmins({ type: 'payment', title: 'Payout requested', body: `${provider.name} requested a payout of ₹${asked.toLocaleString('en-IN')}.`, link: '/admin/payouts' });
  res.status(201).json({ success: true, message: 'Payout requested – the Carevaa team will transfer it to your bank account', payout: payout.toJSON() });
});

// PUT /api/partner/bank  { holderName, bankName, accountNumber, ifsc }
export const updateBank = asyncHandler(async (req, res) => {
  const { provider } = await loadPartner(req);
  const b = req.body || {};
  const holderName = clean(b.holderName, 100);
  const bankName = clean(b.bankName, 100);
  const ifsc = clean(b.ifsc, 20).toUpperCase();
  const acc = String(b.accountNumber || '').replace(/\s/g, '');
  if (!holderName || !bankName || !ifsc) throw new ApiError(400, 'Please fill in the account holder name, bank name and IFSC code');
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw new ApiError(400, 'Please enter a valid IFSC code (e.g. SBIN0001234)');
  if (!acc && !provider.bank?.accountLast4) throw new ApiError(400, 'Please enter your account number');
  if (acc && !/^\d{9,18}$/.test(acc)) throw new ApiError(400, 'Account number should be 9 to 18 digits');
  if (acc && b.confirmAccountNumber !== undefined && String(b.confirmAccountNumber).replace(/\s/g, '') !== acc) throw new ApiError(400, 'The account numbers do not match');
  provider.set('bank.holderName', holderName);
  provider.set('bank.bankName', bankName);
  provider.set('bank.ifsc', ifsc);
  if (acc) { provider.set('bank.accountNumber', acc); provider.set('bank.accountLast4', acc.slice(-4)); }
  await provider.save();
  await notifyAdmins({ type: 'account', title: 'Bank details updated', body: `${provider.name} updated their bank account (••••${provider.bank.accountLast4}).`, link: `/admin/providers/${provider._id}` });
  res.json({ success: true, message: 'Bank account saved', bank: { holderName, bankName, ifsc, accountLast4: provider.bank.accountLast4 } });
});

// ---- Help & Support tickets (stored with the website requests, type 'support') ----
const TICKET_CATEGORIES = ['Booking', 'Payment & Payout', 'Profile & Verification', 'App / Website problem', 'Patient / Customer', 'Other'];
const ticketView = (e) => ({
  id: e._id.toString(), code: e.code, subject: e.subject, category: e.ticketCategory, booking: e.relatedBooking, message: e.message,
  status: e.status, created: shortDate(e.createdAt), createdAt: e.createdAt,
  replies: (e.timeline || []).slice(1).map((t) => ({ status: t.status, note: t.note, at: t.at })),
});

export const listTickets = asyncHandler(async (req, res) => {
  const { provider } = await loadPartner(req);
  const list = await Enquiry.find({ type: 'support', raisedBy: provider._id }).sort({ createdAt: -1 }).limit(100);
  res.json({ success: true, categories: TICKET_CATEGORIES, tickets: list.map(ticketView) });
});

export const createTicket = asyncHandler(async (req, res) => {
  const { provider } = await loadPartner(req);
  const subject = clean(req.body?.subject, 120);
  const message = clean(req.body?.message, 2000);
  const category = TICKET_CATEGORIES.includes(req.body?.category) ? req.body.category : 'Other';
  if (subject.length < 3) throw new ApiError(400, 'Please enter a subject');
  if (message.length < 10) throw new ApiError(400, 'Please describe the problem (at least 10 characters)');
  let booking = clean(req.body?.booking, 20).toUpperCase();
  if (booking) {
    const appt = await Appointment.findOne({ code: booking, provider: provider._id }).select('_id');
    if (!appt) throw new ApiError(400, `Booking ${booking} was not found in your bookings`);
  }
  const ticket = await Enquiry.create({
    type: 'support',
    name: provider.name,
    phone: provider.phone || req.user.phone || '-',
    email: provider.email || req.user.email,
    city: provider.city,
    subject,
    message,
    ticketCategory: category,
    relatedBooking: booking || undefined,
    raisedBy: provider._id,
    source: 'Partner dashboard',
    timeline: [{ status: 'New', note: 'Ticket received – our support team will reply here.' }],
  });
  await notifyAdmins({ type: 'request', title: `Support ticket ${ticket.code}`, body: `${provider.name}: ${subject}`, link: `/admin/enquiries?q=${ticket.code}` });
  res.status(201).json({ success: true, message: `Ticket ${ticket.code} raised – we will reply here and by notification`, ticket: ticketView(ticket) });
});

// ---- Document verification ----
const REQUIRED_DOCS = {
  doctor: ['Medical registration certificate', 'Degree certificate'],
  Nurse: ['Nursing council registration', 'Nursing degree / diploma'],
  Caretaker: ['Training certificate', 'Police verification certificate'],
  Physiotherapist: ['Degree certificate', 'Registration certificate'],
  'Lab Centre': ['Laboratory licence', 'Accreditation certificate'],
};
export const DOC_KINDS = ['Medical registration certificate', 'Degree certificate', 'Nursing council registration', 'Nursing degree / diploma', 'Training certificate', 'Police verification certificate', 'Registration certificate', 'Laboratory licence', 'Accreditation certificate', 'Experience certificate', 'Address proof', 'Other'];
const requiredFor = (p) => REQUIRED_DOCS[DOCTOR_PROFESSIONS.includes(p.profession) ? 'doctor' : p.profession] || REQUIRED_DOCS.doctor;

function verificationOf(provider) {
  const docs = provider.documents || [];
  const latest = (kind) => [...docs].reverse().find((d) => d.kind === kind);
  const approved = provider.status === 'ACTIVE';
  const items = [
    { kind: 'Aadhaar / ID proof', required: true, status: provider.aadhaar?.photoUploaded ? (approved ? 'Verified' : 'Submitted') : 'Missing', fromProfile: true },
    { kind: 'Registration number', required: !['Caretaker'].includes(provider.profession), status: provider.registrationNumber ? (approved ? 'Verified' : 'Submitted') : 'Missing', fromProfile: true, detail: provider.registrationNumber || '' },
    { kind: 'Bank account', required: false, status: provider.bank?.accountLast4 ? 'Submitted' : 'Missing', fromProfile: true, detail: provider.bank?.accountLast4 ? `••••${provider.bank.accountLast4}` : 'Optional – add it in Earnings & Payouts to receive payouts' },
    ...requiredFor(provider).map((kind) => {
      const d = latest(kind);
      return { kind, required: true, status: d ? (d.status === 'Pending' ? 'Submitted' : d.status) : 'Missing', note: d?.status === 'Rejected' ? d.note : '' };
    }),
  ];
  return { items, complete: items.filter((i) => i.required).every((i) => i.status === 'Submitted' || i.status === 'Verified'), profileStatus: provider.status, verifiedAt: provider.verifiedAt };
}

export const listDocuments = asyncHandler(async (req, res) => {
  const { provider } = await loadPartner(req);
  res.json({ success: true, kinds: DOC_KINDS, documents: provider.toJSON().documents || [], verification: verificationOf(provider) });
});

const FILE_RX = /^data:(image\/(jpeg|png|webp)|application\/pdf);base64,[A-Za-z0-9+/=]+$/;
export const uploadDocument = asyncHandler(async (req, res) => {
  const { provider } = await loadPartner(req);
  const kind = DOC_KINDS.includes(req.body?.kind) ? req.body.kind : null;
  if (!kind) throw new ApiError(400, 'Please choose the document type');
  const file = String(req.body?.file || '');
  if (!FILE_RX.test(file)) throw new ApiError(400, 'Please upload a JPG, PNG, WebP or PDF file');
  if (file.length > 2900000) throw new ApiError(400, 'The file is too large – please upload a file under 2 MB');
  if ((provider.documents || []).length >= 20) throw new ApiError(400, 'You have uploaded the maximum number of documents. Please remove an old one first.');
  provider.documents.push({ kind, fileName: clean(req.body?.fileName, 120) || kind, file, mime: file.slice(5, file.indexOf(';')), status: 'Pending' });
  await provider.save();
  await notifyAdmins({ type: 'account', title: 'Document uploaded for verification', body: `${provider.name} uploaded: ${kind}.`, link: `/admin/providers/${provider._id}` });
  res.status(201).json({ success: true, message: 'Document uploaded – the Carevaa team will verify it', documents: provider.toJSON().documents, verification: verificationOf(provider) });
});

export const deleteDocument = asyncHandler(async (req, res) => {
  const { provider } = await loadPartner(req);
  const doc = provider.documents.id(req.params.docId);
  if (!doc) throw new ApiError(404, 'Document not found');
  if (doc.status === 'Verified') throw new ApiError(400, 'A verified document cannot be removed. Contact support to replace it.');
  doc.deleteOne();
  await provider.save();
  res.json({ success: true, documents: provider.toJSON().documents, verification: verificationOf(provider) });
});

async function sendFile(provider, docId, res) {
  const doc = provider.documents.id(docId);
  if (!doc || !doc.file) throw new ApiError(404, 'Document not found');
  res.json({ success: true, file: doc.file, fileName: doc.fileName, mime: doc.mime });
}
export const documentFile = asyncHandler(async (req, res) => {
  const { provider } = await loadPartner(req, '+documents.file');
  await sendFile(provider, req.params.docId, res);
});

// admin: view and verify a professional's uploaded documents
export const adminDocumentFile = asyncHandler(async (req, res) => {
  const provider = await Provider.findById(req.params.id).select('+documents.file');
  if (!provider) throw new ApiError(404, 'Provider not found');
  await sendFile(provider, req.params.docId, res);
});
export const adminReviewDocument = asyncHandler(async (req, res) => {
  const provider = await Provider.findById(req.params.id);
  if (!provider) throw new ApiError(404, 'Provider not found');
  const doc = provider.documents.id(req.params.docId);
  if (!doc) throw new ApiError(404, 'Document not found');
  const status = req.body?.status;
  if (!['Verified', 'Rejected', 'Pending'].includes(status)) throw new ApiError(400, 'Invalid status');
  if (status === 'Rejected' && !clean(req.body?.note, 300)) throw new ApiError(400, 'Please give a reason so the professional can upload the right document');
  doc.status = status;
  doc.note = status === 'Rejected' ? clean(req.body.note, 300) : undefined;
  doc.reviewedAt = new Date();
  await provider.save();
  if (status !== 'Pending') {
    await notifyProvider(provider, { type: 'account', title: status === 'Verified' ? `${doc.kind} verified` : `${doc.kind} not accepted`, body: status === 'Verified' ? 'Your document has been verified by the Carevaa team.' : `Reason: ${doc.note}. Please upload it again.`, link: LINKS.doctor('Documents') });
  }
  res.json({ success: true, documents: provider.toJSON().documents });
});

// ---- Check-in / check-out (nurse, caretaker, baby care, physio duty) ----
async function ownBooking(req) {
  const { provider, services } = await loadPartner(req);
  const appt = await Appointment.findById(req.params.id).catch(() => null);
  if (!appt || !appt.provider?.equals(provider._id)) throw new ApiError(404, 'Booking not found');
  return { provider, services, appt };
}

// POST /api/appointments/:id/check-in  { note }
export const checkIn = asyncHandler(async (req, res) => {
  const { provider, services, appt } = await ownBooking(req);
  const svc = PARTNER_SERVICES[serviceOfAppointment(appt, services)];
  if (!usesAttendance(svc, appt)) throw new ApiError(400, 'Check-in is used for home visits and care duty bookings only');
  if (appt.status !== 'Confirmed') throw new ApiError(400, appt.status === 'Waiting' ? 'Please accept the booking before checking in' : `This booking is ${appt.status.toLowerCase()}`);
  const plan = carePlanOf(appt);
  const today = istDay(new Date());
  if (today < istDay(plan.startDate)) throw new ApiError(400, `This booking starts on ${shortDate(plan.startDate)}`);
  if (today > istDay(plan.endDate) && !(plan.hoursPerDay >= 24 && today <= istDay(new Date(plan.endDate.getTime() + 864e5)))) throw new ApiError(400, 'This booking has ended – please complete it');
  const other = await Appointment.findOne({ provider: provider._id, _id: { $ne: appt._id }, attendance: { $elemMatch: { checkOutAt: null } } }).select('code');
  if (other) throw new ApiError(409, `You are still checked in on booking ${other.code}. Please check out there first.`);
  if ((appt.attendance || []).some((a) => !a.checkOutAt)) throw new ApiError(409, 'You are already checked in');
  if (!appt.attendance) appt.attendance = [];
  appt.attendance.push({ date: today, checkInAt: new Date(), note: clean(req.body?.note, 1000) || undefined });
  await appt.save();
  await notifyAppointment(appt, 'CheckedIn', 'doctor');
  res.json({ success: true, message: 'Checked in – have a good shift', appointment: appt });
});

// POST /api/appointments/:id/check-out  { note, handover }
export const checkOut = asyncHandler(async (req, res) => {
  const { appt } = await ownBooking(req);
  const open = (appt.attendance || []).find((a) => !a.checkOutAt);
  if (!open) throw new ApiError(400, 'You are not checked in on this booking');
  open.checkOutAt = new Date();
  if (clean(req.body?.note, 1000)) open.note = clean(req.body.note, 1000);
  if (clean(req.body?.handover, 1000)) open.handover = clean(req.body.handover, 1000);
  appt.markModified('attendance');
  await appt.save();
  await notifyAppointment(appt, 'CheckedOut', 'doctor');
  res.json({ success: true, message: 'Checked out – attendance saved', appointment: appt });
});

// PATCH /api/appointments/:id/no-show  – the professional reached / waited but the patient was not available
export const markNoShow = asyncHandler(async (req, res) => {
  const { appt } = await ownBooking(req);
  if (appt.status !== 'Confirmed') throw new ApiError(400, appt.status === 'Waiting' ? 'Accept or decline this booking instead' : `This booking is ${appt.status.toLowerCase()}`);
  if (new Date(appt.scheduledAt).getTime() > Date.now()) throw new ApiError(400, 'You can mark a missed visit only after its start time');
  appt.status = 'Cancelled';
  appt.cancelledBy = 'doctor';
  appt.noShow = true;
  await appt.save(); // also closes an open check-in
  await Payment.updateMany({ appointment: appt._id, status: 'Pending' }, { status: 'Failed' });
  if (appt.enquiry) {
    const enquiry = await Enquiry.findById(appt.enquiry);
    if (enquiry && String(enquiry.appointment) === String(appt._id) && !['Converted', 'Closed'].includes(enquiry.status)) {
      enquiry.status = 'Closed';
      enquiry.closedReason = 'Patient not available at the visit time';
      enquiry.timeline.push({ status: 'Closed', note: `${appt.providerName} could not meet you at the visit time. Please book again or call us.` });
      await enquiry.save();
    }
  }
  await notifyAppointment(appt, 'NoShow', 'doctor');
  res.json({ success: true, message: 'Marked as missed – the patient and the care team are told', appointment: appt });
});

// PATCH /api/appointments/:id/video-link  { link }  – online consultation: use my own Meet / Zoom link
// (empty link = back to the Carevaa video room)
export const setVideoLink = asyncHandler(async (req, res) => {
  const { appt } = await ownBooking(req);
  if (appt.consultationType !== 'online') throw new ApiError(400, 'A video link is only used for online consultations');
  if (!['Waiting', 'Confirmed'].includes(appt.status)) throw new ApiError(400, `This booking is ${appt.status.toLowerCase()}`);
  const link = clean(req.body?.link, 300);
  if (link && !/^https:\/\/[^\s/$.?#].[^\s]*$/i.test(link)) throw new ApiError(400, 'Enter a full https:// link (Google Meet, Zoom …)');
  appt.meetingLink = link || undefined;
  await appt.save();
  if (appt.status === 'Confirmed') await notifyUserOfLink(appt);
  res.json({ success: true, message: link ? 'Video link saved – the patient sees it in their appointment' : 'Using the Carevaa video room', appointment: appt });
});
async function notifyUserOfLink(appt) {
  if (appt.patientUser) await notifyUser(appt.patientUser, { type: 'appointment', title: 'Video call link updated', body: `${appt.providerName} updated the video link for ${appt.code}. Join from your appointment at the visit time.`, link: LINKS.patient('Appointments') });
}

// PATCH /api/appointments/:id/care-plan  (admin)  { careType, shift, hoursPerDay, endDate, hourlyRate }
export const updateCarePlan = asyncHandler(async (req, res) => {
  const appt = await Appointment.findById(req.params.id).catch(() => null);
  if (!appt) throw new ApiError(404, 'Appointment not found');
  const b = req.body || {};
  const plan = {};
  const allTypes = Object.values(PARTNER_SERVICES).flatMap((s) => s.careTypes);
  if (b.careType) { if (!allTypes.includes(b.careType)) throw new ApiError(400, 'Unknown care type'); plan.careType = b.careType; }
  if (b.shift) { if (!['Day', 'Night', '24 Hours'].includes(b.shift)) throw new ApiError(400, 'Shift must be Day, Night or 24 Hours'); plan.shift = b.shift; }
  const h = Number(b.hoursPerDay);
  if (b.hoursPerDay !== undefined && b.hoursPerDay !== '') { if (!(h > 0 && h <= 24)) throw new ApiError(400, 'Hours per day must be between 1 and 24'); plan.hoursPerDay = h; }
  const r = Number(b.hourlyRate);
  if (b.hourlyRate !== undefined && b.hourlyRate !== '') { if (!(r >= 0)) throw new ApiError(400, 'Enter a valid hourly rate'); plan.hourlyRate = Math.round(r); }
  if (b.endDate) {
    const end = new Date(/^\d{4}-\d{2}-\d{2}$/.test(b.endDate) ? `${b.endDate}T23:00:00+05:30` : b.endDate);
    if (Number.isNaN(end.getTime())) throw new ApiError(400, 'Invalid end date');
    if (istDay(end) < istDay(appt.scheduledAt)) throw new ApiError(400, 'The end date cannot be before the start date');
    plan.endDate = end;
  }
  appt.carePlan = plan;
  if (plan.hoursPerDay) appt.duration = `${plan.hoursPerDay} Hours`;
  await appt.save();
  await notifyProvider(appt.provider, { type: 'appointment', title: `Care plan updated – ${appt.code}`, body: [plan.careType, plan.shift && `${plan.shift} shift`, plan.endDate && `until ${shortDate(plan.endDate)}`].filter(Boolean).join(' · ') || 'The care team updated this booking.', link: LINKS.doctor('Bookings') });
  res.json({ success: true, appointment: appt });
});

// GET /api/partner/reviews/summary – rating breakdown for the Ratings & Reviews section
export const reviewSummary = asyncHandler(async (req, res) => {
  const { provider } = await loadPartner(req);
  const reviews = await Review.find({ provider: provider._id }).select('rating').lean().catch(() => []);
  const breakdown = [5, 4, 3, 2, 1].map((n) => ({ stars: n, count: reviews.filter((r) => Math.round(r.rating) === n).length }));
  res.json({ success: true, average: provider.reviews ? Number(provider.rating || 0).toFixed(1) : null, count: provider.reviews || 0, breakdown });
});
