// Money between Carevaa and a professional.
//
// - "Pay at visit" (cash) bookings: the professional collects the full fee from the patient, so Carevaa
//   owes them nothing for these – instead the professional owes Carevaa its commission.
// - Bookings paid to Carevaa (UPI / online): Carevaa holds the money and pays the professional the fee
//   minus commission.
// The two are netted: balance = (online fees – commission) – commission on cash visits
//                              – payouts sent/requested + commission already paid by the professional.
// balance > 0 → Carevaa pays the professional (payout); balance < 0 → the professional owes Carevaa.

export const COMMISSION = 0.1;

const sum = (list) => list.reduce((t, p) => t + (Number(p.amount) || 0), 0);
export const isCash = (p) => String(p.method || '').toLowerCase() === 'cash' || p.method === 'Pay at Visit';

export function settle(payments) {
  const paid = payments.filter((p) => p.type === 'Payment' && p.status === 'Success');
  const gross = sum(paid);
  const cashCollected = sum(paid.filter(isCash));
  const onlineGross = gross - cashCollected;
  const commission = Math.round(gross * COMMISSION);
  const net = gross - commission;
  const cashCommission = Math.round(cashCollected * COMMISSION);
  const onlineNet = onlineGross - Math.round(onlineGross * COMMISSION);
  const paidOut = sum(payments.filter((p) => p.type === 'Payout' && p.status === 'Success'));
  const pendingPayout = sum(payments.filter((p) => p.type === 'Payout' && p.status === 'Pending'));
  const commissionPaid = sum(payments.filter((p) => p.type === 'Commission' && p.status === 'Success'));
  const balance = onlineNet - cashCommission - paidOut - pendingPayout + commissionPaid;
  return {
    gross, commission, net, cashCollected, onlineGross, cashCommission, onlineNet,
    paidOut, pendingPayout, commissionPaid,
    available: Math.max(balance, 0), // Carevaa can pay this out
    commissionDue: Math.max(-balance, 0), // the professional owes this to Carevaa
  };
}
