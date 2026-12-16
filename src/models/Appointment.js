import mongoose from 'mongoose';
import { nextCode } from './Counter.js';
import { dateLabel, shortDate, STATUS_COLORS } from '../utils/format.js';
import { carePlanOf, attendanceSummary, isOngoing } from '../utils/partnerServices.js';

// Nurse / caretaker / baby care duty: one entry per check-in (date is the India-time day, YYYY-MM-DD)
const attendanceSchema = new mongoose.Schema(
  {
    date: String,
    checkInAt: { type: Date, required: true },
    checkOutAt: Date,
    note: { type: String, maxlength: 1000 }, // work done during the shift
    handover: { type: String, maxlength: 1000 }, // shift handover for the next professional / family
  },
  { _id: true }
);

const appointmentSchema = new mongoose.Schema(
  {
    code: { type: String, unique: true }, // APT-0001
    patientUser: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    patientName: { type: String, default: 'Guest Patient' },
    patientPhone: String,
    patientEmail: String,
    reason: String,
    provider: { type: mongoose.Schema.Types.ObjectId, ref: 'Provider', required: true },
    providerName: String,
    providerSpec: String,
    scheduledAt: { type: Date, required: true },
    timeSlot: { type: String, required: true }, // "09:00 AM"
    duration: String, // "12 Hours" for care services
    consultationType: { type: String, enum: ['online', 'clinic', 'home'], default: 'online' },
    serviceType: String, // physiotherapy, home-doctor, ...
    title: String,
    location: String,
    fee: { type: Number, default: 0 },
    status: { type: String, enum: ['Waiting', 'Confirmed', 'Completed', 'Cancelled'], default: 'Waiting' },
    paymentStatus: { type: String, enum: ['Paid', 'Pending', 'Refunded'], default: 'Pending' },
    paymentMethod: String,
    rescheduled: { type: Boolean, default: false },
    visitNotes: {
      symptoms: String,
      prescription: String,
      bloodPressure: String, // e.g. "120/80"
      weight: Number, // kg
      completedAt: Date,
    },
    cancelledBy: String,
    noShow: { type: Boolean, default: undefined }, // the patient was not available at the visit time
    meetingLink: String, // online consultation: the professional's own video link (else the Carevaa room below)
    waitingAlertAt: Date, // care team alerted that the professional has not answered yet
    enquiry: { type: mongoose.Schema.Types.ObjectId, ref: 'Enquiry' }, // created from a website request
    assignedBy: String, // 'admin' (care team assigned) | 'provider' (professional accepted an open request)
    reviewed: { type: Boolean, default: false },
    // care services: set by the care team when they arrange the booking (worked out from the booking when empty)
    carePlan: {
      careType: String, // '12 Hours Nursing Care', 'Weekly Care' …
      shift: { type: String, enum: ['Day', 'Night', '24 Hours', null], default: undefined },
      hoursPerDay: Number,
      endDate: Date, // last day of a multi-day booking
      hourlyRate: Number,
    },
    attendance: { type: [attendanceSchema], default: undefined },
  },
  { timestamps: true }
);

// a cancelled booking never keeps an open check-in (the professional could not check in anywhere else)
appointmentSchema.pre('save', function closeAttendanceOnCancel(next) {
  if (this.status === 'Cancelled' && (this.attendance || []).some((a) => !a.checkOutAt)) {
    this.attendance.forEach((a) => { if (!a.checkOutAt) { a.checkOutAt = new Date(); if (!a.note) a.note = 'Booking cancelled'; } });
    this.markModified('attendance');
  }
  next();
});

appointmentSchema.pre('save', async function assignCode(next) {
  if (this.code) return next();
  this.code = await nextCode('appointment', 'APPT', 3);
  next();
});

const TYPE_LABEL = { online: 'Online', clinic: 'In-Clinic', home: 'Home Visit' };

// Online consultations get a private video room (Jitsi Meet, free, works in the browser and the Jitsi app)
// unless the professional set their own link (Google Meet / Zoom …).
export const videoRoomOf = (a) => `https://meet.jit.si/Carevaa-${a.code || 'Visit'}-${String(a._id).slice(-8)}`;
const videoLinkOf = (a) => (a.consultationType === 'online' && a.status === 'Confirmed' ? a.meetingLink || videoRoomOf(a) : null);

appointmentSchema.set('toJSON', {
  virtuals: true,
  transform: (_doc, ret) => {
    const id = ret._id.toString();
    const provider = ret.provider && typeof ret.provider === 'object' && ret.provider._id ? ret.provider : null;
    return {
      id,
      code: ret.code,
      appointmentNumber: ret.code,
      // fields used by doctor & patient dashboards
      date: dateLabel(ret.scheduledAt),
      time: ret.rescheduled
        ? `${ret.timeSlot} - Rescheduled`
        : ret.duration
          ? `${ret.timeSlot} (${ret.duration})`
          : ret.timeSlot,
      title: ret.title,
      status: ret.status,
      statusColor: STATUS_COLORS[ret.status] || 'gray',
      patient: ret.patientName,
      phone: ret.patientPhone || '-',
      location: ret.location,
      // extra fields used by the admin panel
      patientId: ret.patientUser ? ret.patientUser.toString() : null,
      patientEmail: ret.patientEmail,
      providerId: provider ? provider._id.toString() : ret.provider?.toString(),
      provider: ret.providerName,
      providerImg: provider?.img,
      specialization: ret.providerSpec,
      shortDate: shortDate(ret.scheduledAt),
      scheduledAt: ret.scheduledAt,
      timeSlot: ret.timeSlot,
      duration: ret.duration,
      consultationType: ret.consultationType,
      type: TYPE_LABEL[ret.consultationType] || ret.consultationType,
      serviceType: ret.serviceType,
      fee: ret.fee,
      payment: `₹${ret.fee || 0}`,
      paymentStatus: ret.paymentStatus,
      paymentMethod: ret.paymentMethod,
      rescheduled: ret.rescheduled,
      videoLink: videoLinkOf(ret),
      ownVideoLink: !!ret.meetingLink,
      noShow: !!ret.noShow,
      cancelledBy: ret.cancelledBy,
      reason: ret.reason,
      fromRequest: !!ret.enquiry,
      enquiryId: ret.enquiry ? ret.enquiry.toString() : null,
      assignedBy: ret.assignedBy,
      visitNotes: ret.visitNotes,
      reviewed: !!ret.reviewed,
      carePlan: carePlanOf(ret),
      attendance: attendanceSummary(ret),
      ongoing: isOngoing(ret),
      reason: ret.reason,
      createdAt: ret.createdAt,
    };
  },
});

export default mongoose.model('Appointment', appointmentSchema);
