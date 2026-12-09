import mongoose from 'mongoose';
import { nextCode } from './Counter.js';
import { shortDate } from '../utils/format.js';

// Leads from the public website: "Request a callback", care-plan enquiries,
// "Post your requirement", Contact Us and Partner With Us forms, and the 2-step "Book Now" request.
export const ENQUIRY_TYPES = ['booking', 'callback', 'plan', 'requirement', 'contact', 'partner', 'referral', 'support'];
export const ENQUIRY_STATUSES = ['New', 'Contacted', 'Scheduled', 'Converted', 'Closed'];

const timelineSchema = new mongoose.Schema(
  {
    status: String,
    note: String, // shown to the customer on the tracking page
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const noteSchema = new mongoose.Schema(
  {
    text: { type: String, required: true },
    by: String,
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const enquirySchema = new mongoose.Schema(
  {
    code: { type: String, unique: true },
    type: { type: String, enum: ENQUIRY_TYPES, default: 'callback' },
    name: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true },
    email: { type: String, trim: true, lowercase: true },
    city: { type: String, trim: true },
    pincode: { type: String, trim: true },
    district: { type: String, trim: true },
    state: { type: String, trim: true },
    locality: { type: String, trim: true }, // post office / area picked from the PIN code lookup
    address: { type: String, trim: true }, // house / street for home visits
    visitType: { type: String, enum: ['home', 'online', 'clinic', null], default: null }, // asked in Book Now
    service: { type: String, trim: true },
    dutyHours: { type: String, trim: true }, // Nurse Care / Care Taker / Baby Care: 24, 12 or 6 hours
    labTests: [{ type: String, trim: true }], // Lab Tests: tests picked in Book Now
    // a specific doctor the patient asked for ("Book" on a doctor's card) – the care team arranges it
    requestedProvider: { type: mongoose.Schema.Types.ObjectId, ref: 'Provider' },
    requestedProviderName: String,
    requestedProviderSpec: String,
    plan: { type: String, trim: true },
    subject: { type: String, trim: true },
    organisation: { type: String, trim: true },
    referrer: { name: { type: String, trim: true }, phone: { type: String, trim: true } }, // 'Refer a friend'
    preferredDate: Date,
    preferredTime: { type: String, trim: true },
    message: { type: String, trim: true, maxlength: 2000 },
    source: { type: String, trim: true },
    patientUser: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    status: { type: String, enum: ENQUIRY_STATUSES, default: 'New' },
    timeline: [timelineSchema],
    notes: [noteSchema], // internal, admin only
    provider: { type: mongoose.Schema.Types.ObjectId, ref: 'Provider' },
    providerName: String,
    appointment: { type: mongoose.Schema.Types.ObjectId, ref: 'Appointment' },
    appointmentCode: String,
    followUpAt: Date,
    broadcast: { type: Boolean, default: false }, // visible to matching professionals as an open request
    broadcastAt: Date,
    declinedBy: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Provider' }],
    closedReason: String,
    // 'support': a ticket raised from the partner dashboard (Help & Support -> Raise a ticket)
    raisedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Provider' },
    ticketCategory: { type: String, trim: true },
    relatedBooking: { type: String, trim: true }, // booking code the ticket is about
  },
  { timestamps: true }
);

enquirySchema.index({ phone: 1, createdAt: -1 });

enquirySchema.pre('save', async function assignCode(next) {
  if (this.code) return next();
  this.code = await nextCode('enquiry', 'ENQ'); // ENQ-0001, ENQ-0002 …
  next();
});

const STATUS_TEXT = {
  New: 'Request received – a care advisor will call you shortly.',
  Contacted: 'Our care advisor has spoken with you.',
  Scheduled: 'Your care visit has been scheduled.',
  Converted: 'Booking confirmed.',
  Closed: 'Request closed.',
};
export const statusText = (s) => STATUS_TEXT[s] || s;

const VISIT_LABEL = { home: 'Home visit', online: 'Online consultation', clinic: 'Clinic visit' };
const base = (ret) => ({
  id: ret._id.toString(),
  code: ret.code,
  type: ret.type,
  name: ret.name,
  phone: ret.phone,
  email: ret.email,
  city: ret.city,
  pincode: ret.pincode,
  district: ret.district,
  state: ret.state,
  locality: ret.locality,
  address: ret.address,
  visitType: ret.visitType,
  visitTypeLabel: VISIT_LABEL[ret.visitType] || '',
  service: ret.service,
  dutyHours: ret.dutyHours,
  labTests: ret.labTests || [],
  requestedProviderId: ret.requestedProvider?.toString(),
  requestedProvider: ret.requestedProviderName,
  requestedProviderSpec: ret.requestedProviderSpec,
  plan: ret.plan,
  subject: ret.subject,
  organisation: ret.organisation,
  preferredDate: ret.preferredDate,
  preferredDateLabel: ret.preferredDate ? shortDate(ret.preferredDate) : '',
  preferredTime: ret.preferredTime,
  message: ret.message,
  status: ret.status,
  statusText: statusText(ret.status),
  timeline: (ret.timeline || []).map((t) => ({ status: t.status, note: t.note, at: t.at })),
  provider: ret.providerName,
  providerId: ret.provider?.toString(),
  appointmentCode: ret.appointmentCode,
  closedReason: ret.closedReason,
  referrerName: ret.referrer?.name,
  raisedById: ret.raisedBy?.toString(),
  ticketCategory: ret.ticketCategory,
  relatedBooking: ret.relatedBooking,
  createdAt: ret.createdAt,
  createdLabel: shortDate(ret.createdAt),
});

enquirySchema.set('toJSON', {
  transform: (_doc, ret) => ({
    ...base(ret),
    source: ret.source,
    referrerPhone: ret.referrer?.phone,
    broadcast: !!ret.broadcast,
    declinedCount: (ret.declinedBy || []).length,
    followUpAt: ret.followUpAt,
    notes: (ret.notes || []).map((n) => ({ text: n.text, by: n.by, at: n.at })),
    patientUser: ret.patientUser?.toString(),
    updatedAt: ret.updatedAt,
  }),
});

// What a customer may see (no internal notes)
enquirySchema.methods.toPublic = function toPublic() {
  return base(this.toObject());
};

export default mongoose.model('Enquiry', enquirySchema);
