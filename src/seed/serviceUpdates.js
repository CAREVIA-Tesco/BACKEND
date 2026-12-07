// Service list changes (Nov 2026). Runs on every start-up; each step only changes what still needs it.
//  - removes BHS, Neuro Rehab Test and Diagnostic Rehab from the website services
//  - renames "Doctor Visit" to "General Medicine"
//  - BHS professionals become BHMS (homeopathy) and are listed under Homeopathy
//  - professionals keep only the visit types their profession allows
//    (nurses, care takers, lab centres: home visits; homeopathy: clinic and online)
import { Service } from '../models/Catalog.js';
import Provider from '../models/Provider.js';
import SiteContent from '../models/SiteContent.js';
import Counter from '../models/Counter.js';
import { isRemovedService, RENAMED_SERVICES, PROFESSION_VISIT_TYPES, visitTypesForService, DUTY_HOURS, DUTY_HOUR_SERVICES } from '../utils/serviceRules.js';

const TYPES = ['home', 'clinic', 'online'];

export async function applyServiceUpdates() {
  // never stop the server from starting because of this clean-up
  try { await run(); } catch (err) { console.error('[services] update skipped:', err.message); }
}

async function run() {
  const done = [];

  // 1. removed services (once: an admin may add a service with one of these names again later)
  const once = !(await Counter.exists({ _id: 'migration:services-2026-11' }));
  const removed = once ? (await Service.find()).filter(isRemovedService) : [];
  if (removed.length) {
    await Service.deleteMany({ _id: { $in: removed.map((s) => s._id) } });
    done.push(`removed ${removed.map((s) => s.name).join(', ')}`);
  }
  const removedNames = removed.map((s) => s.name);

  // 2. renamed services
  for (const [from, to] of Object.entries(once ? RENAMED_SERVICES : {})) {
    if (await Service.exists({ name: to })) continue;
    const r = await Service.updateOne({ name: from }, { $set: { name: to } });
    if (r.modifiedCount) done.push(`renamed ${from} to ${to}`);
  }
  if (once) await Service.updateOne({ key: 'doctor-visit', short: 'Online & clinic consults' }, { $set: { short: 'Consult a general physician' } });

  // homeopathy is offered by Homeopathy Doctors and BHMS professionals, at the clinic or online
  const homeo = await Service.findOne({ key: 'homeopathy' });
  if (homeo && once) {
    let mod = false;
    if (!(homeo.professions || []).includes('BHMS')) { homeo.professions = [...(homeo.professions || ['Homeopathy Doctor']), 'BHMS']; mod = true; }
    if (/at home or online/.test(homeo.desc || '')) { homeo.desc = homeo.desc.replace('at home or online', 'at the clinic or online'); mod = true; }
    if (mod) await homeo.save();
  }

  // visit types / duty hours are set per service in Admin → Services; services saved before that get the defaults
  for (const svc of await Service.find({ $or: [{ visitTypes: { $exists: false } }, { dutyHours: { $exists: false } }] }).select('key visitTypes dutyHours').lean()) {
    const set = {};
    if (!Array.isArray(svc.visitTypes)) set.visitTypes = visitTypesForService(svc.key);
    if (!Array.isArray(svc.dutyHours)) set.dutyHours = DUTY_HOUR_SERVICES.includes(svc.key) ? [...DUTY_HOURS] : [];
    if (Object.keys(set).length) await Service.updateOne({ _id: svc._id }, { $set: set });
  }

  // 3. BHS professionals -> BHMS (homeopathy)
  const bhs = await Provider.updateMany({ profession: 'BHS' }, { $set: { profession: 'BHMS', spec: 'Homeopathy Doctor', isDoctor: true } });
  if (bhs.modifiedCount) done.push(`${bhs.modifiedCount} BHS professional(s) moved to BHMS`);
  await Provider.updateMany({ spec: 'BHS' }, { $set: { spec: 'Homeopathy Doctor' } });
  // removed services are taken off professionals' service lists
  // and renamed ones get their new name (done per profile, so it works on every MongoDB-compatible server)
  const gone = (n) => removedNames.includes(n) || isRemovedService({ name: n });
  const old = (n) => gone(n) || !!RENAMED_SERVICES[n];
  const rename = (n) => RENAMED_SERVICES[n] || n;
  for (const p of once ? await Provider.find().select('servicesOffered services').lean() : []) {
    const set = {};
    if ((p.servicesOffered || []).some(old)) set.servicesOffered = [...new Set(p.servicesOffered.filter((n) => !gone(n)).map(rename))];
    if ((p.services || []).some((x) => old(x?.name))) set.services = p.services.filter((x) => !gone(x?.name)).map((x) => ({ ...x, name: rename(x.name) }));
    if (Object.keys(set).length) await Provider.updateOne({ _id: p._id }, { $set: set });
  }

  // 4. visit types allowed per profession
  let fixed = 0;
  for (const [profession, allowed] of Object.entries(PROFESSION_VISIT_TYPES)) {
    for (const p of await Provider.find({ profession })) {
      const ct = p.consultTypes || {};
      if (!TYPES.some((t) => typeof ct[t] === 'boolean')) continue; // older profile: limited when read
      if (!TYPES.some((t) => ct[t] && !allowed.includes(t))) continue;
      const next = Object.fromEntries(TYPES.map((t) => [t, !!ct[t] && allowed.includes(t)]));
      if (!TYPES.some((t) => next[t])) next[allowed.includes('online') ? 'online' : allowed[0]] = true;
      await Provider.updateOne({ _id: p._id }, { $set: { consultTypes: next } });
      fixed += 1;
    }
  }
  if (fixed) done.push(`visit types limited for ${fixed} professional(s)`);

  // 5. website text saved in the database
  const jobs = await SiteContent.findOne({ key: 'jobs' });
  if (jobs && jobs.items.some((j) => j?.category === 'BHS' || j?.category === 'Doctor Visit')) {
    jobs.items = jobs.items.filter((j) => j?.category !== 'BHS').map((j) => (j?.category === 'Doctor Visit' ? { ...j, category: 'General Medicine', title: j.title === 'Doctor Visit Specialist' ? 'General Medicine Doctor' : j.title } : j));
    jobs.markModified('items'); await jobs.save();
  }
  const faqs = await SiteContent.findOne({ key: 'faqs' });
  const oldFaq = 'baby care, Ayurveda and basic health services (BHS) such as vitals checks and sample collection.';
  if (faqs && faqs.items.some((f) => String(f?.a || '').includes(oldFaq))) {
    faqs.items = faqs.items.map((f) => (String(f?.a || '').includes(oldFaq) ? { ...f, a: f.a.replace(oldFaq, 'baby care, Ayurveda, Homeopathy and lab tests with home sample collection.') } : f));
    faqs.markModified('items'); await faqs.save();
  }

  // 6. Carevaa contact number and email (Dec 2026) – replaces only the old placeholder values, once,
  //    so anything the admin saves later in Admin → Website content → Contact is never overwritten
  if (!(await Counter.exists({ _id: 'migration:contact-2026-12' }))) {
    const contact = await SiteContent.findOne({ key: 'contact' });
    const c = contact?.items?.[0];
    if (c) {
      const PHONE = '+91 94440 84294';
      const EMAIL = 'carevaadigital@gmail.com';
      const next = { ...c };
      if (!c.phone || /^1800[-\s]?123[-\s]?4567$/.test(String(c.phone).trim())) next.phone = PHONE;
      if (!c.email || /^hello@carevi?aa?\.com$/i.test(String(c.email).trim())) next.email = EMAIL;
      if (!c.whatsapp) next.whatsapp = PHONE;
      if (!c.careersEmail || /^careers@carevi?aa?\.com$/i.test(String(c.careersEmail).trim())) next.careersEmail = EMAIL;
      if (JSON.stringify(next) !== JSON.stringify(c)) {
        contact.items = [next, ...contact.items.slice(1)];
        contact.markModified('items');
        await contact.save();
        done.push('contact number and email updated');
      }
    }
    await Counter.updateOne({ _id: 'migration:contact-2026-12' }, { $set: { seq: 1 } }, { upsert: true });
  }

  // 7. careers phone number (Dec 2026) – replaces only the old placeholder, once
  if (!(await Counter.exists({ _id: 'migration:careers-phone-2026-12' }))) {
    const contact = await SiteContent.findOne({ key: 'contact' });
    const c = contact?.items?.[0];
    if (c && (!c.careersPhone || String(c.careersPhone).replace(/\D/g, '').endsWith('9800028229'))) {
      contact.items = [{ ...c, careersPhone: '+91 94440 84294' }, ...contact.items.slice(1)];
      contact.markModified('items');
      await contact.save();
      done.push('careers phone number updated');
    }
    await Counter.updateOne({ _id: 'migration:careers-phone-2026-12' }, { $set: { seq: 1 } }, { upsert: true });
  }

  // 8. old placeholder phone numbers / emails anywhere in the website text (FAQs, pages, careers …) –
  //    replaced once with the real Carevaa contact; careers uses the main email
  if (!(await Counter.exists({ _id: 'migration:contact-text-2026-12' }))) {
    const PHONE = '+91 94440 84294';
    const EMAIL = 'carevaadigital@gmail.com';
    const swaps = [
      [/1800[-\s]?123[-\s]?4567/g, PHONE],
      [/(\+91[-\s]?)?98000[-\s]?28229/g, PHONE],
      [/\b(hello|careers|info|support|contact|care)@carevi?aa?\.com\b/gi, EMAIL],
    ];
    const fix = (v) => {
      if (typeof v === 'string') return swaps.reduce((s, [re, to]) => s.replace(re, to), v);
      if (Array.isArray(v)) return v.map(fix);
      if (v && typeof v === 'object' && !(v instanceof Date)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fix(x)]));
      return v;
    };
    let changed = 0;
    for (const doc of await SiteContent.find()) {
      let items = fix(JSON.parse(JSON.stringify(doc.items || [])));
      if (doc.key === 'contact' && items[0]) items = [{ ...items[0], careersEmail: items[0].email || EMAIL }, ...items.slice(1)];
      if (JSON.stringify(items) !== JSON.stringify(doc.items || [])) { doc.items = items; doc.markModified('items'); await doc.save(); changed += 1; }
    }
    if (changed) done.push(`contact details updated in ${changed} website section(s)`);
    await Counter.updateOne({ _id: 'migration:contact-text-2026-12' }, { $set: { seq: 1 } }, { upsert: true });
  }

  // 9. Carevaa Instagram page (Dec 2026) – added to the contact details once; an Instagram link
  //    already saved by the admin is kept as it is
  if (!(await Counter.exists({ _id: 'migration:instagram-2026-12' }))) {
    const doc = await SiteContent.findOne({ key: 'contact' });
    const first = doc?.items?.[0];
    if (doc && first && typeof first === 'object' && !String(first.instagram || '').trim()) {
      doc.items = [{ ...first, instagram: 'https://www.instagram.com/carevaadigital' }, ...doc.items.slice(1)];
      doc.markModified('items'); await doc.save();
      done.push('Instagram page added to contact details');
    }
    await Counter.updateOne({ _id: 'migration:instagram-2026-12' }, { $set: { seq: 1 } }, { upsert: true });
  }

  // 10. service photos that match the service (Dec 2026) – Ayurveda, Lab Tests, Baby Care and Homeopathy
  //     used borrowed photos (physiotherapy / elderly care). Only the old default pictures are replaced;
  //     a photo the admin uploaded is kept.
  if (!(await Counter.exists({ _id: 'migration:service-photos-2026-12' }))) {
    const OLD = ['', '/hero.png', '/service-homecare.png', '/homecare-hero.png', '/homecare-section.jpg'];
    const NEW = { ayurveda: '/service-ayurveda.jpg', 'lab-tests': '/service-lab-tests.jpg', 'baby-care': '/service-baby-care.jpg', homeopathy: '/service-homeopathy.jpg' };
    let n = 0;
    for (const [key, image] of Object.entries(NEW)) {
      const r = await Service.updateOne({ key, $or: [{ image: { $in: OLD } }, { image: null }, { image: { $exists: false } }] }, { $set: { image } });
      n += r.modifiedCount || 0;
    }
    if (n) done.push(`${n} service photo(s) updated`);
    await Counter.updateOne({ _id: 'migration:service-photos-2026-12' }, { $set: { seq: 1 } }, { upsert: true });
  }

  if (once) await Counter.updateOne({ _id: 'migration:services-2026-11' }, { $set: { seq: 1 } }, { upsert: true });
  if (done.length) console.log(`[services] ${done.join('; ')}`);
}
