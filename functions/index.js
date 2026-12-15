// Server part of VECTOR. Runs in Cloud Functions for Firebase; the API keys live in Secret Manager
// and never reach the browser or the repository.
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { setGlobalOptions } = require('firebase-functions/v2');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');
const lib = require('./lib');

admin.initializeApp();
setGlobalOptions({ region: 'europe-west1', maxInstances: 5 });

const ANTHROPIC_API_KEY = defineSecret('ANTHROPIC_API_KEY');
const OPENAI_API_KEY = defineSecret('OPENAI_API_KEY');

const db = () => admin.firestore();
const param = async (id) => { if (!id) return {}; const s = await db().collection('params').doc(String(id)).get(); return s.exists ? s.data() : {}; };

// A daily cap per person, so that a mistake or a stuck button cannot spend the balance.
async function countUse(uid, field, limit) {
  const ref = db().collection('usage').doc(`${uid}_${new Date().toISOString().slice(0, 10)}`);
  await db().runTransaction(async (tx) => {
    const n = ((await tx.get(ref)).data() || {})[field] || 0;
    if (n >= limit) throw new HttpsError('resource-exhausted', 'Daily AI limit reached. It resets tomorrow.');
    tx.set(ref, { [field]: n + 1, at: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
  });
}

// Only people the admin approved, and only for vectors they have access to. Returns the vector.
async function guard(req) {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const uid = req.auth.uid, d = req.data || {};
  const [user, meta, vec] = await Promise.all([db().collection('users').doc(uid).get(), db().collection('meta').doc('app').get(), db().collection('vectors').doc(String(d.vid || '-')).get()]);
  if (!user.exists || !['admin', 'user'].includes(user.data().role)) throw new HttpsError('permission-denied', 'Your access is not approved yet.');
  if (!vec.exists) throw new HttpsError('not-found', 'The vector is not saved yet. Try again in a few seconds.');
  const v = vec.data(), superAdmin = meta.exists && meta.data().adminUid === uid;
  if (!superAdmin && !(v.acl || []).includes(uid)) throw new HttpsError('permission-denied', 'You have no access to this vector.');
  return { uid, d, v };
}

// ai({ op, engine, vid, step, ui, letter, first, card }) -> a letter, or a review with a corrected letter.
exports.ai = onCall({ secrets: [ANTHROPIC_API_KEY, OPENAI_API_KEY], timeoutSeconds: 120, memory: '256MiB' }, async (req) => {
  const { uid, d, v } = await guard(req);
  if (!['draft', 'polish', 'review', 'revise'].includes(d.op) || !['claude', 'gpt'].includes(d.engine)) throw new HttpsError('invalid-argument', 'Unknown request.');

  await countUse(uid, 'n', lib.LIMITS.perUserPerDay);
  const [company, direction, audience, topic, shared] = await Promise.all([param(v.company), param(v.direction), param(v.audience), param(v.topic), db().collection('workspace').doc('shared').get()]);
  // Library materials of this company (and the ones not tied to any company), most important first.
  const docs = ((shared.exists && shared.data().docs) || []).filter((x) => !x.company || x.company === v.company).sort((a, b) => (a.priority || 9) - (b.priority || 9));
  const letter = d.letter || {}, first = d.first || {}, card = d.card || {};
  const ctx = { op: d.op, engine: d.engine, comment: d.comment, step: Math.max(0, Math.min(4, +d.step || 0)), ui: d.ui === 'uk' ? 'uk' : 'en', company, direction, audience, topic, docs, letter, first,
    card: { title: card.title, notes: card.notes, type: card.type, jobTitle: card.jobTitle, company: card.company, who: card.who, checkQ: card.checkQ } };
  if (d.op !== 'draft' && !String(letter.body || '').trim()) throw new HttpsError('invalid-argument', 'The letter is empty.');
  if (d.op === 'revise' && !String(d.comment || '').trim()) throw new HttpsError('invalid-argument', 'Write a comment first.');
  if (d.op === 'draft' && ctx.step > 0 && !String(first.body || '').trim()) throw new HttpsError('failed-precondition', 'Write the first letter of this variant before its reminders.');

  try {
    return await lib.run(fetch, { claude: ANTHROPIC_API_KEY.value().trim(), gpt: OPENAI_API_KEY.value().trim() }, ctx);
  } catch (e) {
    console.error('ai failed', d.op, d.engine, e.message);
    throw new HttpsError('internal', e.message.slice(0, 300));
  }
});

const vectorCtx = async (v) => { const [company, direction, audience, topic] = await Promise.all([param(v.company), param(v.direction), param(v.audience), param(v.topic)]); return { company, direction, audience, topic }; };

// criterion({ vid }) or criterion({ topic }) -> { criterion, tag, terms }: what must be true of a company, taken from the topic brief.
exports.criterion = onCall({ secrets: [ANTHROPIC_API_KEY], timeoutSeconds: 60, memory: '256MiB' }, async (req) => {
  let uid, ctx;
  if (req.data && req.data.topic) {
    // Called from the topic settings: there may be no vector yet, so access is checked on the topic itself.
    if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
    uid = req.auth.uid;
    const [user, meta, tp] = await Promise.all([db().collection('users').doc(uid).get(), db().collection('meta').doc('app').get(), db().collection('params').doc(String(req.data.topic)).get()]);
    if (!user.exists || !['admin', 'user'].includes(user.data().role)) throw new HttpsError('permission-denied', 'Your access is not approved yet.');
    if (!tp.exists || tp.data().zone !== 'topic') throw new HttpsError('not-found', 'The topic is not saved yet. Try again in a few seconds.');
    const acl = tp.data().acl || [], superAdmin = meta.exists && meta.data().adminUid === uid;
    if (!superAdmin && !acl.includes(uid) && !acl.includes('*')) throw new HttpsError('permission-denied', 'You have no access to this topic.');
    ctx = { topic: tp.data(), card: {} };
  } else {
    const g = await guard(req); uid = g.uid; ctx = Object.assign(await vectorCtx(g.v), { card: {} });
  }
  await countUse(uid, 'n', lib.LIMITS.perUserPerDay);
  try { return await lib.criterion(fetch, ANTHROPIC_API_KEY.value().trim(), ctx); }
  catch (e) { console.error('criterion failed', e.message); throw new HttpsError('internal', e.message.slice(0, 300)); }
});

// research({ vid, website, company, criterion, terms }) -> { s: yes | no | unsure, ev, proj, url, by }.
exports.research = onCall({ secrets: [ANTHROPIC_API_KEY, OPENAI_API_KEY], timeoutSeconds: 240, memory: '256MiB' }, async (req) => {
  const { uid, d } = await guard(req);
  await countUse(uid, 'r', lib.LIMITS.researchPerUserPerDay);
  try {
    return await lib.research(fetch, { claude: ANTHROPIC_API_KEY.value().trim(), gpt: OPENAI_API_KEY.value().trim() }, { website: d.website, company: d.company, criterion: d.criterion, terms: d.terms });
  } catch (e) {
    console.error('research failed', d.website, e.message);
    return { s: 'unsure', ev: ('The check failed: ' + e.message).slice(0, 240), proj: '', url: '', by: '' };
  }
});

// find({ vid, request, n, skip }) -> { companies: [{ company, website, country, why, emails }] }.
exports.find = onCall({ secrets: [ANTHROPIC_API_KEY], timeoutSeconds: 300, memory: '256MiB' }, async (req) => {
  const { uid, d, v } = await guard(req);
  if (!String(d.request || '').trim()) throw new HttpsError('invalid-argument', 'Describe which companies to look for.');
  await countUse(uid, 'f', 20);
  try { return await lib.find(fetch, { claude: ANTHROPIC_API_KEY.value().trim() }, Object.assign(await vectorCtx(v), { card: {}, request: d.request, n: d.n, skip: Array.isArray(d.skip) ? d.skip.slice(0, 200) : [] })); }
  catch (e) { console.error('find failed', e.message); throw new HttpsError('internal', e.message.slice(0, 300)); }
});

// mailTest({ company, email }) -> sends one test letter from that mailbox to the caller's own sign-in address.
// It proves that the mail connection works for a mailbox; it cannot be used to write to anyone else.
exports.mailTest = onCall({ timeoutSeconds: 60, memory: '256MiB' }, async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const uid = req.auth.uid, to = req.auth.token.email, d = req.data || {};
  if (!to) throw new HttpsError('failed-precondition', 'Your sign-in has no email address.');
  const [user, meta, co] = await Promise.all([db().collection('users').doc(uid).get(), db().collection('meta').doc('app').get(), db().collection('params').doc(String(d.company || '-')).get()]);
  if (!user.exists || !['admin', 'user'].includes(user.data().role)) throw new HttpsError('permission-denied', 'Your access is not approved yet.');
  const box = co.exists ? ((co.data().s || {}).mailboxes || []).find((m) => m.email === d.email) : null;
  if (!box) throw new HttpsError('not-found', 'This mailbox is not in the company settings (save the settings and try again).');
  const superAdmin = meta.exists && meta.data().adminUid === uid;
  if (!superAdmin && box.owner !== uid) throw new HttpsError('permission-denied', 'You can test only your own mailboxes.');
  await countUse(uid, 'm', 30);
  const sg = lib.sigPick(box, d.sig), sig = sg.sig;
  try {
    const r = await lib.sendMail(fetch, { from: box.email, fromName: box.name || (user.data() || {}).name || '', to, sigHtml: sg.sigHtml, subject: 'VECTOR: test letter from ' + box.email,
      sig, body: 'This is a test letter from VECTOR.\n\nIf you are reading it, the program can send mail from ' + box.email + '.\nЦе тестовий лист із VECTOR: надсилання з цієї скриньки працює.' });
    return { ok: true, to, id: r.id };
  } catch (e) {
    console.error('mailTest failed', box.email, e.message);
    throw new HttpsError('internal', e.message.slice(0, 400));
  }
});

// ---------- Campaign run ----------
// runs/{cardId}: one record per running campaign (mailbox, signature, pace, the queue of first letters).
// sends/{cardId_leadId}: one record per recipient (ready letters, how many went out, the thread, the state).
// mailstate/{mailbox}: when the mailbox last sent and how many new letters it sent today.
// None of these collections can be read or written from the browser.

async function cardGuard(req) {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const uid = req.auth.uid, d = req.data || {};
  const [user, meta, card] = await Promise.all([db().collection('users').doc(uid).get(), db().collection('meta').doc('app').get(), db().collection('cards').doc(String(d.cardId || '-')).get()]);
  if (!user.exists || !['admin', 'user'].includes(user.data().role)) throw new HttpsError('permission-denied', 'Your access is not approved yet.');
  if (!card.exists) throw new HttpsError('not-found', 'The card is not saved yet. Try again in a few seconds.');
  const superAdmin = meta.exists && meta.data().adminUid === uid;
  if (!superAdmin && !(card.data().acl || []).includes(uid)) throw new HttpsError('permission-denied', 'You have no access to this card.');
  return { uid, d, card: card.data(), superAdmin, user: user.data() };
}
// The admin's forbidden list for one person: exact addresses and whole domains.
const forbiddenFor = async (uid) => { const g = await db().collection('guards').doc(String(uid || '-')).get(); return ((g.exists && g.data().list) || []).map((x) => String(x).trim().toLowerCase().replace(/^@/, '')).filter(Boolean); };
const isForbidden = (list, email) => { const e = String(email || '').trim().toLowerCase(); return list.some((g) => e === g || e.endsWith('@' + g)); };
const sendsOf = (cardId) => db().collection('sends').where('cid', '==', cardId).get();
const rulesNow = async () => { const s = await db().collection('workspace').doc('shared').get(); return Object.assign({ start: 3, step: 2, cap: 10, gapMin: 10, gapMax: 20, from: 9, to: 17, workdays: true, holidays: true, coldSecondary: true, perDomain: 2, bounce: 3 }, (s.exists && s.data().send) || {}); };
const inChunks = async (items, n, fn) => { for (let i = 0; i < items.length; i += n) await Promise.all(items.slice(i, i + n).map(fn)); };

// campaignStart({ cardId, tz }) -> { queued, already, from }.
// Starting again adds only people who have not been written to yet: nobody gets the first letter twice.
// A contact card is the smallest campaign: one person, one chain (variant A), the same sending rules.
const contactAsLead = (card, id) => { const parts = String(card.title || '').trim().split(/\s+/).filter((x) => x && x !== '-'), f = Object.assign({}, card.f || {});
  f.firstName = f.firstName || parts[0] || ''; f.lastName = f.lastName || parts.slice(1).join(' '); return { id, f, off: false, blocked: card.blocked || '', tags: card.tags || [] }; };
const startHandler = async (req) => {
  const { uid, d, card, superAdmin, user } = await cardGuard(req), solo = card.type === 'contact';
  if (card.type !== 'campaign' && !solo) throw new HttpsError('failed-precondition', 'Letters are sent from a campaign or a contact card.');
  if (solo && !String((card.f || {}).email || '').trim()) throw new HttpsError('failed-precondition', 'This contact has no email address.');
  if (solo) card.seq = Object.assign({}, card.seq || {}, { alt: {}, split: 'even' });
  const [old, vec, leadSnap, rules] = await Promise.all([sendsOf(d.cardId), db().collection('vectors').doc(String(card.vid)).get(), solo ? { docs: [{ data: () => contactAsLead(card, d.cardId) }] } : db().collection('leads').where('cid', '==', d.cardId).get(), rulesNow()]);
  if (!vec.exists) throw new HttpsError('not-found', 'The vector of this card was not found.');
  const v = vec.data(), co = await param(v.company), boxes = (co.s || {}).mailboxes || [];
  const mine = boxes.filter((m) => superAdmin || m.owner === uid), want = (card.seq || {}).from;
  const box = mine.find((m) => m.email === want) || mine.find((m) => m.primary) || mine[0];
  if (!box) throw new HttpsError('failed-precondition', 'Add your mailbox in the company settings first.');
  if (rules.coldSecondary && box.primary) throw new HttpsError('failed-precondition', `RULE_PRIMARY ${box.email}`);
  const unitMs = lib.UNIT[(card.seq || {}).unit] || lib.UNIT.d;
  let plan;
  try { plan = lib.planRun({ card, leads: leadSnap.docs.map((x) => x.data()), myName: (box && box.name) || user.name || '', unitMs }); } catch (e) { throw new HttpsError('failed-precondition', e.message); }
  // The admin's forbidden list for this person is checked here too, not only on the screen; one address gets one chain.
  const banned = await forbiddenFor(uid), total = plan.length, seenTo = {};
  old.docs.forEach((x) => { const o = x.data(); if (o.status !== 'queued') seenTo[String(o.to || '').toLowerCase()] = x.id; });
  let forbidden = 0, dupes = 0;
  plan = plan.filter((p) => { const e = String(p.to).trim().toLowerCase(), id = `${d.cardId}_${p.lead}`;
    if (isForbidden(banned, e)) { forbidden++; return false; }
    if (seenTo[e] && seenTo[e] !== id) { dupes++; return false; }
    seenTo[e] = id; return true; });
  const have = {}; old.docs.forEach((x) => { if (x.data().status !== 'queued') have[x.id] = 1; });
  const fresh = plan.filter((p) => !have[`${d.cardId}_${p.lead}`]);
  // A field that is empty for some recipients would leave a hole in the sentence ("I noticed that  has been...").
  const holes = {}; fresh.forEach((p) => (p.holes || []).forEach((h) => { holes[h] = (holes[h] || 0) + 1; }));
  if (Object.keys(holes).length) throw new HttpsError('failed-precondition', 'EMPTY_FIELDS ' + Object.keys(holes).map((h) => h + '|' + holes[h]).join(','));
  fresh.forEach((p) => { delete p.holes; });
  // Letters that stopped on an error (no access to the mailbox, for example) get another try.
  const broken = old.docs.filter((x) => x.data().status === 'error');
  if (broken.length) { const b = db().batch(); broken.forEach((x) => b.update(x.ref, { status: 'active', errs: 0, err: '', due: Date.now() })); await b.commit(); await db().collection('runs').doc(d.cardId).set({ status: 'active', updatedAt: Date.now() }, { merge: true }); }
  // A campaign paused because of bounced letters goes on when the person presses the button again: they have seen the warning.
  const before = await db().collection('runs').doc(d.cardId).get(), wasPaused = before.exists && before.data().paused;
  if (wasPaused) {
    await before.ref.update({ paused: null, bounceAck: old.docs.filter((x) => x.data().status === 'bounced').length, updatedAt: Date.now() });
    await db().collection('cards').doc(d.cardId).update({ alert: null }).catch(() => {});
  }
  if (!fresh.length && (broken.length || wasPaused)) return { queued: 0, already: plan.length, revived: broken.length, resumed: !!wasPaused, from: box.email, forbidden, dupes };
  if (!fresh.length) throw new HttpsError('failed-precondition', plan.length ? 'Everyone on the list has already been written to.' : total ? `NOBODY_LEFT ${forbidden}|${dupes}` : 'There is no recipient with an address.');
  // Before anything is queued: can the server really send from this mailbox?
  try { await lib.mailToken(fetch, box.email, 'https://www.googleapis.com/auth/gmail.send'); }
  catch (e) { throw new HttpsError('failed-precondition', 'MAIL_ACCESS ' + e.message.slice(0, 300)); }
  // ...and read it? Without reading, replies stay unseen and reminders would go to people who already answered.
  try { await lib.mailToken(fetch, box.email, lib.READ); }
  catch (e) { throw new HttpsError('failed-precondition', 'MAIL_READ ' + e.message.slice(0, 300)); }
  await countUse(uid, 'm', 30);
  const now = Date.now(), ids = fresh.map((p) => `${d.cardId}_${p.lead}`);
  for (let i = 0; i < fresh.length; i += 400) {
    const batch = db().batch();
    fresh.slice(i, i + 400).forEach((p) => batch.set(db().collection('sends').doc(`${d.cardId}_${p.lead}`), Object.assign(p, { cid: d.cardId, status: 'queued', i: 0, due: lib.FAR, errs: 0, queuedAt: now })));
    await batch.commit();
  }
  const sgn = lib.sigPick(box, (card.seq || {}).sigId); // the signature this card asked for, or the main one of the mailbox
  // Letters in English must not go out under a Cyrillic sender name or signature (the Google account name is often Cyrillic).
  const cyr = lib.cyrillicIn({ lang: (card.seq || {}).lang, fromName: box.name || user.name || '', sig: sgn.sig, sigHtml: sgn.sigHtml, foot: lib.footOf(sgn, v, card) });
  if (cyr.length) throw new HttpsError('failed-precondition', `CYRILLIC ${cyr.join(',')}|${box.email}|${box.name ? '' : 'account'}`);
  const runRef = db().collection('runs').doc(d.cardId), prev = await runRef.get();
  const queue = (prev.exists && prev.data().status === 'active' ? (prev.data().queue || []).filter((x) => !ids.includes(x)) : []).concat(ids);
  const meta = {}, pm = (prev.exists && prev.data().meta) || {}; queue.forEach((id) => { if (pm[id]) meta[id] = pm[id]; }); fresh.forEach((p) => { meta[`${d.cardId}_${p.lead}`] = `${p.tz || ''}|${p.dom || ''}`; });
  await runRef.set({ kind: solo ? 'contact' : 'campaign', meta, bounceAck: (prev.exists && prev.data().bounceAck) || 0, cid: d.cardId, vid: card.vid, owner: uid, acl: card.acl || [], cardTitle: card.title || '', cardVec: card.vec || {}, from: box.email, fromName: box.name || user.name || '', sig: sgn.sig, sigHtml: sgn.sigHtml, sigId: sgn.id,
    foot: lib.footOf(sgn, v, card), tz: String(d.tz || 'UTC').slice(0, 60), unitMs, status: 'active', startedAt: prev.exists ? prev.data().startedAt || now : now, updatedAt: now, queue });
  return { queued: fresh.length, already: plan.length - fresh.length, from: box.email, forbidden, dupes };
};
exports.campaignStart = onCall({ timeoutSeconds: 120, memory: '512MiB' }, startHandler);

// campaignStatus({ cardId }) -> { run, counts, rows, box } for the progress table.
// The statistics of a campaign: one function for the card in the program and for Claude, so the numbers never differ.
async function statsOfCard(cardId, sends, run, rules) {
  const now = Date.now(), leads = (await db().collection('leads').where('cid', '==', cardId).get()).docs.map((x) => x.data());
  // The card made from a reply is noted on the person (and, for a contact card run, on the send itself).
  const cardOfLead = {}; leads.forEach((l) => { if (l.card) cardOfLead[l.id] = l.card; }); sends = sends.map((x) => (x.card || !cardOfLead[x.lead] ? x : Object.assign({}, x, { card: cardOfLead[x.lead] })));
  const ids = sends.filter((x) => x.status === 'replied' && x.card).map((x) => x.card), replies = {};
  for (let i = 0; i < ids.length; i += 50) await Promise.all(ids.slice(i, i + 50).map(async (id) => { const c = await db().collection('cards').doc(id).get(); if (c.exists) replies[id] = { stage: c.data().stage, replyCat: c.data().replyCat || '' }; }));
  let firstAt = 0; if (run) { const ms = await db().collection('mailstate').doc(String(run.from)).get(); firstAt = ms.exists ? ms.data().firstAt || 0 : 0; }
  // The calendar of most recipients decides the weekends and holidays of the estimate.
  const zc = {}; sends.forEach((x) => { if (x.tz) zc[x.tz] = (zc[x.tz] || 0) + 1; }); const tz = Object.keys(zc).sort((a, b) => zc[b] - zc[a])[0] || (run && run.tz) || 'UTC';
  return lib.campaignStats({ leads, sends, replies, rules, firstAt, tz, now });
}
exports.campaignStatus = onCall({ timeoutSeconds: 30, memory: '256MiB' }, async (req) => {
  const { d } = await cardGuard(req);
  const [snap, run, rules] = await Promise.all([sendsOf(d.cardId), db().collection('runs').doc(d.cardId).get(), rulesNow()]);
  const all = snap.docs.map((x) => x.data()), counts = {}; let letters = 0;
  all.forEach((x) => { counts[x.status] = (counts[x.status] || 0) + 1; letters += x.i || 0; });
  const r = run.exists ? run.data() : null, now = Date.now(); let box = null;
  if (r) { const ms = await db().collection('mailstate').doc(r.from).get(), m = ms.exists ? ms.data() : {}, day = lib.localParts(now, r.tz).day;
    // Can the server read this mailbox? If not, replies cannot be seen: say so instead of silently waiting.
    let readErr = ''; try { await lib.mailToken(fetch, r.from, lib.READ); } catch (e) { readErr = e.message.slice(0, 240); }
    box = { readErr, from: r.from, nextAt: m.nextAt || 0, newToday: m.day === day ? m.newToday || 0 : 0, capToday: lib.capFor(rules, m.firstAt, now), open: lib.inWindow(rules, now, r.tz) };
    // Why people in the queue are not being written to right now: their working day is off, or their company had its share today.
    const doms = m.day === day ? JSON.parse(m.doms || '{}') : {}, perDom = +rules.perDomain || 0, meta = r.meta || {}; let hours = 0, company = 0; const off = { n: 0, why: '', until: '' };
    // A day off for the person (a holiday of their country or the winter break) is told apart from plain night hours.
    const dayOff = (z) => { const w = lib.dayOffWhy(rules, lib.localParts(now, z).day, z); if (!w) return false; off.n++; off.why = off.why || w; const u = lib.nextOpenDay(rules, now, z); if (u > off.until) off.until = u; return true; };
    (r.queue || []).forEach((id) => { const [z, dom] = String(meta[id] || '|').split('|'); if (dayOff(z || r.tz)) return; if (!lib.inWindow(rules, now, z || r.tz)) hours++; else if (perDom && dom && (doms[dom] || 0) >= perDom) company++; });
    all.forEach((x) => { if (x.status === 'active' && x.i < x.steps.length && x.due <= now && !dayOff(x.tz || r.tz) && !lib.inWindow(rules, now, x.tz || r.tz)) hours++; });
    box.wait = { hours, company, off, perDomain: perDom, from: rules.from, to: rules.to }; }
  const order = { replied: 0, error: 1, bounced: 2, active: 3, queued: 4, done: 5, stopped: 6 };
  const rows = all.sort((a, b) => (order[a.status] - order[b.status]) || ((b.sentAt || []).slice(-1)[0] || 0) - ((a.sentAt || []).slice(-1)[0] || 0)).slice(0, 300)
    .map((x) => ({ to: x.to, name: x.name, variant: x.variant, sent: x.i, of: x.steps.length, status: x.status, tz: x.tz || '', kind: x.kind || '', next: x.status === 'active' && x.i < x.steps.length ? x.due : 0, err: x.err || '' }));
  const nextDue = Math.min(...all.filter((x) => x.status === 'active' && x.i < x.steps.length).map((x) => x.due).concat([lib.FAR]));
  return { now, nextDue: nextDue < lib.FAR ? nextDue : 0, run: r ? { status: r.status, from: r.from, tz: r.tz, paused: r.paused || null, queue: (r.queue || []).length, startedAt: r.startedAt } : null, counts, letters, total: all.length, rows, box, stats: await statsOfCard(d.cardId, all, r, rules).catch((e) => { console.error('stats failed', e.message); return null; }) };
});

// campaignStop({ cardId }) -> { stopped }. Nothing more goes out; letters already sent stay as they are.
const stopHandler = async (req) => {
  const { d } = await cardGuard(req);
  const snap = await sendsOf(d.cardId), live = snap.docs.filter((x) => ['active', 'queued'].includes(x.data().status)), now = Date.now();
  for (let i = 0; i < live.length; i += 400) { const batch = db().batch(); // People who already got a letter may still answer: their reply check stays on.
    live.slice(i, i + 400).forEach((x) => batch.update(x.ref, Object.assign({ status: 'stopped', due: lib.FAR, endedAt: now }, (x.data().sentAt || []).length ? { chk: now } : { chk: lib.FAR }))); await batch.commit(); }
  await db().collection('runs').doc(d.cardId).set({ status: 'stopped', queue: [], updatedAt: now }, { merge: true });
  return { stopped: live.length };
};
exports.campaignStop = onCall({ timeoutSeconds: 60 }, stopHandler);

// convo({ cardId, op }) works with the conversation behind a contact card.
//   op 'read'  -> { box, to, messages }        the letters exchanged with this person
//   op 'draft' -> { body } or { need }         AI writes an answer to their last letter ({ engine, comment, draft, ui })
//   op 'send'  -> { ok, at }                   sends { body } as an answer in the same thread, from the same mailbox
// Only the owner of the mailbox (or the super admin) can read and answer: it is their correspondence.
const convoHandler = async (req) => {
  const { uid, d, card, superAdmin, user } = await cardGuard(req);
  if (!['read', 'draft', 'send', 'rsvp'].includes(d.op)) throw new HttpsError('invalid-argument', 'Unknown request.');
  const to = String((card.f || {}).email || '').trim().toLowerCase();
  if (card.type !== 'contact' || !to) throw new HttpsError('failed-precondition', 'NO_CONVO');
  let m = card.mail && card.mail.box ? card.mail : null;
  if (!m && card.parent) {
    const [snap, run] = await Promise.all([sendsOf(card.parent), db().collection('runs').doc(card.parent).get()]);
    const s = snap.docs.map((x) => x.data()).find((x) => String(x.to || '').toLowerCase() === to && (x.sentAt || []).length);
    if (s && run.exists) m = { box: run.data().from, sig: run.data().sigId || '', threads: (s.threads || []).concat(s.threadId || []).filter((x, i, a) => x && a.indexOf(x) === i), since: s.sentAt[0] };
  }
  if (!m) throw new HttpsError('failed-precondition', 'NO_CONVO');
  const vec = await db().collection('vectors').doc(String(card.vid || '-')).get(), v = vec.exists ? vec.data() : {}, co = await param(v.company);
  const box = (((co.s || {}).mailboxes) || []).find((x) => x.email === m.box);
  if (!box) throw new HttpsError('failed-precondition', `The mailbox ${m.box} is no longer in the company settings.`);
  if (!superAdmin && box.owner !== uid) throw new HttpsError('permission-denied', `CONVO_OWNER ${m.box}`);
  const tokens = {};
  let messages;
  try { messages = await lib.convo(fetch, tokens, m.box, to, m.since, m.threads); }
  catch (e) { console.error('convo read failed', e.message); throw new HttpsError('failed-precondition', (/unauthorized_client|access_denied/.test(e.message) ? 'MAIL_READ ' : '') + e.message.slice(0, 300)); }
  const view = messages.map((x) => ({ me: x.me, from: x.from, at: x.at, subject: x.subject, text: x.text, mid: x.invite ? x.mid : '', invite: x.invite || null }));
  // Answered from the mail program instead of the card: the last letter is ours, so the card stops asking and the
  // server watches for the person's next letter, exactly as after an answer sent from here.
  const lastM = messages[messages.length - 1];
  let awaiting = !!card.awaiting;
  if (awaiting && lastM && lastM.me) {
    awaiting = false;
    await db().collection('cards').doc(d.cardId).update(Object.assign({ awaiting: false }, (card.next || {}).text === 'Answer the reply' ? { next: { text: '', date: '' } } : {})).catch(() => {});
    await db().collection('convos').doc(d.cardId).set({ cid: d.cardId, box: m.box, to, since: lastM.at + 120000, due: Date.now() + 10 * 60000, until: Date.now() + 30 * 86400000 }).catch(() => {});
  }
  if (d.op === 'read') return { box: m.box, to, messages: view, awaiting };

  // The answer to a meeting invitation: the organiser's calendar gets it the way it gets one from any calendar.
  if (d.op === 'rsvp') {
    const msg = messages.find((x) => x.mid === d.mid && x.invite), answer = String(d.answer || '');
    if (!msg || !['accepted', 'declined', 'tentative'].includes(answer)) throw new HttpsError('invalid-argument', 'NO_INVITE');
    await countUse(uid, 'r', 100);
    let out;
    try { out = await lib.answerInvite(fetch, tokens, { mailbox: m.box, fromName: box.name || user.name || '', mid: msg.mid, answer }); }
    catch (e) { console.error('rsvp failed', e.message); throw new HttpsError('failed-precondition', (/unauthorized_client|access_denied/.test(e.message) ? 'MAIL_ACCESS ' : '') + e.message.slice(0, 300)); }
    const iv = lib.inviteView(out.invite), now = Date.now(), tz = user.tz || 'UTC';
    const meet = { mid: msg.mid, title: iv.title, start: iv.start, end: iv.end, local: iv.local, tzid: iv.tzid, link: iv.link, organizer: (iv.organizer || {}).email || '', answer, at: now };
    const up = { meet, awaiting: false };
    // An accepted meeting moves the card on and becomes its next step; the reply counts as "interested" unless already sorted.
    if (answer === 'accepted') {
      if (['new', 'contacted', 'replied'].includes(card.stage)) up.stage = 'meeting';
      if (!card.replyCat) up.replyCat = 'interested';
      up.next = { text: 'Meeting: ' + iv.title, date: iv.start ? lib.localParts(iv.start, tz).day : (iv.local || '').slice(0, 10) };
    } else if ((card.next || {}).text === 'Answer the reply') up.next = { text: '', date: '' };
    await db().collection('cards').doc(d.cardId).update(up).catch((e) => console.error('rsvp card update failed', e.message));
    return { ok: true, at: now, card: up };
  }

  if (d.op === 'draft') {
    if (!messages.some((x) => !x.me)) throw new HttpsError('failed-precondition', 'There is no letter from this person to answer yet.');
    await countUse(uid, 'n', lib.LIMITS.perUserPerDay);
    const [direction, audience, topic, shared] = await Promise.all([param(v.direction), param(v.audience), param(v.topic), db().collection('workspace').doc('shared').get()]);
    const docs = ((shared.exists && shared.data().docs) || []).filter((x) => !x.company || x.company === v.company).sort((a, b) => (a.priority || 9) - (b.priority || 9));
    try {
      return await lib.reply(fetch, { claude: ANTHROPIC_API_KEY.value().trim(), gpt: OPENAI_API_KEY.value().trim() }, { engine: d.engine === 'gpt' ? 'gpt' : 'claude', ui: d.ui === 'uk' ? 'uk' : 'en', company: co, direction, audience, topic, docs,
        card: { title: '', notes: card.notes }, person: { name: card.title, jobTitle: (card.f || {}).jobTitle, company: (card.f || {}).company }, myName: box.name || user.name || '', messages: messages.slice(-10), comment: d.comment, draft: d.draft });
    } catch (e) { console.error('convo draft failed', e.message); throw new HttpsError('internal', e.message.slice(0, 300)); }
  }

  const body = String(d.body || '').replace(/\r/g, '').trim();
  if (!body) throw new HttpsError('invalid-argument', 'The letter is empty.');
  if (body.length > 8000) throw new HttpsError('invalid-argument', 'The letter is too long.');
  if (/\{\{\s*\w+\s*\}\}|\[\[/.test(body)) throw new HttpsError('invalid-argument', 'CONVO_VARS');
  await countUse(uid, 'r', 100);
  // The answer goes under the person's last letter; if they have not written yet, under our last one.
  const last = messages.filter((x) => !x.me).slice(-1)[0] || messages.slice(-1)[0], now = Date.now();
  const subject = last ? 'Re: ' + String(last.subject || '').replace(/^(\s*(re|fwd?|aw|wg)\s*:\s*)+/i, '') : String(d.subject || '').trim();
  if (!subject) throw new HttpsError('invalid-argument', 'The subject is empty.');
  let sent;
  try { sent = await lib.sendMail(fetch, { from: m.box, fromName: box.name || user.name || '', to, subject, body, sig: lib.sigPick(box, m.sig).sig, sigHtml: lib.sigPick(box, m.sig).sigHtml, threadId: last ? last.thread : undefined, replyTo: last ? last.msgId || undefined : undefined }, tokens); }
  catch (e) { console.error('convo send failed', e.message); throw new HttpsError('failed-precondition', (/unauthorized_client|access_denied/.test(e.message) ? 'MAIL_ACCESS ' : '') + e.message.slice(0, 300)); }
  const threads = (m.threads || []).concat(last ? last.thread : [], sent.threadId || []).filter((x, i, a) => x && a.indexOf(x) === i);
  await db().collection('cards').doc(d.cardId).update(Object.assign({ mail: { box: m.box, sig: m.sig || '', threads, since: m.since || now }, awaiting: false, reply: '' }, (card.next || {}).text === 'Answer the reply' ? { next: { text: '', date: '' } } : {})).catch(() => {});
  // From now on the server watches for their next letter and raises the flag on the card.
  await db().collection('convos').doc(d.cardId).set({ cid: d.cardId, box: m.box, to, since: now, due: now + 10 * 60000, until: now + 30 * 86400000 });
  return { ok: true, at: now, mail: { box: m.box, sig: m.sig || '', threads, since: m.since || now } };
};
exports.convo = onCall({ secrets: [ANTHROPIC_API_KEY, OPENAI_API_KEY], timeoutSeconds: 120, memory: '256MiB' }, convoHandler);

// A reply turns the recipient into a contact card on the board, in the Replied column, linked to its campaign.
async function replyCard(d, run, ref, kind) {
  if (run.kind === 'contact') { // the person already has a card: it moves to "replied" and asks for an answer
    const cref = db().collection('cards').doc(d.cid), c = (await cref.get()).data(); if (!c) return;
    await cref.update({ awaiting: true, stage: ['new', 'contacted'].includes(c.stage) ? 'replied' : c.stage, next: { text: 'Answer the reply', date: new Date().toISOString().slice(0, 10) }, replyKind: kind || 'human',
      tags: (c.tags || []).filter((x) => x !== 'auto-reply').concat(kind === 'auto' ? ['auto-reply'] : []), mail: { box: run.from, sig: run.sigId || '', threads: (d.threads || []).concat(d.threadId || []).filter((x, i, a) => x && a.indexOf(x) === i), since: (d.sentAt || [])[0] || Date.now() } });
    await ref.update({ card: d.cid }); await watchOurs(d.cid, run.from, d.to); return;
  }
  const id = 'k' + ref.id.replace(/[^a-zA-Z0-9]/g, '').slice(-14) + Date.now().toString(36);
  await db().collection('cards').doc(id).set({ id, vid: run.vid, owner: run.owner, acl: run.acl || [], ord: Date.now(), type: 'contact', stage: 'replied', title: d.name || d.company || d.to, vec: run.cardVec || {}, parent: d.cid,
    f: { jobTitle: d.jobTitle || '', company: d.company || '', email: d.to, phone: '', linkedin: '' }, next: { text: 'Answer the reply', date: new Date().toISOString().slice(0, 10) }, awaiting: true,
    auto: { follow: false, reply: false, notify: true, draft: true }, notes: `${kind === 'auto' ? 'Automatic answer (out of office or similar) to' : 'Replied to'} the campaign "${run.cardTitle}" (variant ${d.variant}, after letter ${d.i}).`, photo: '', blocked: '', okEmail: d.to,
    tags: (d.tags || []).concat(kind === 'auto' ? ['auto-reply'] : []), replyKind: kind || 'human',
    mail: { box: run.from, sig: run.sigId || '', threads: (d.threads || []).concat(d.threadId || []).filter((x, i, a) => x && a.indexOf(x) === i), since: (d.sentAt || [])[0] || Date.now() } });
  await db().collection('leads').doc(d.lead).update({ card: id, replied: true }).catch(() => {});
  await watchOurs(id, run.from, d.to);
}
// A card asks for an answer. People often answer from their mail program, so the server also looks into the Sent folder:
// once a letter to this person has left the mailbox, the card stops asking and the watch turns to their next letter.
const watchOurs = (cid, box, to) => { const now = Date.now(); return db().collection('convos').doc(cid).set({ cid, box, to: String(to || '').toLowerCase(), ours: true, since: now + 120000, due: now + 10 * 60000, until: now + 30 * 86400000 }).catch(() => {}); };

// Every two minutes: look for replies, then let each mailbox send at most one letter if the sending rules allow it.
exports.tick = onSchedule({ schedule: 'every 1 minutes', timeoutSeconds: 110, memory: '512MiB', maxInstances: 1, concurrency: 1 }, async () => {
  // Runs every minute and may take most of a minute (letters wait a few random seconds). Two runs must never work at once.
  if (db().runTransaction) {
    const lease = db().collection('meta').doc('tick'), mine = await db().runTransaction(async (t) => { const d = await t.get(lease), until = (d.exists && d.data().until) || 0; if (Date.now() < until) return false; t.set(lease, { until: Date.now() + 100000 }); return true; });
    if (!mine) { console.log('tick skipped: the previous run is still working'); return; }
  }
  try { await tickBody(); } finally { if (db().runTransaction) await db().collection('meta').doc('tick').set({ until: 0 }).catch(() => {}); }
});
async function tickBody() {
  const now = Date.now(), tokens = {}, runs = {}, rules = await rulesNow();
  const runOf = async (cid) => { if (!(cid in runs)) { const r = await db().collection('runs').doc(cid).get(); runs[cid] = r.exists ? Object.assign({ ref: r.ref }, r.data()) : null; } return runs[cid]; };
  const fail = async (ref, d, e) => { console.error('send failed', ref.id, e.message); const errs = (d.errs || 0) + 1;
    // No access to the mailbox is not the recipient's fault: keep waiting until the Workspace admin fixes it.
    if (/unauthorized_client|access_denied|invalid_grant/.test(e.message)) { await ref.update({ due: Date.now() + 10 * 60000, err: 'No access to the mailbox: ' + e.message.slice(0, 240) }); return; }
    await ref.update(errs >= 3 ? { status: 'error', due: lib.FAR, errs, err: e.message.slice(0, 300) } : { due: Date.now() + 4 * 60000, errs, err: e.message.slice(0, 300) }); };

  // Reasons not to send: the card is gone, the person was removed or left out, or the admin has forbidden the address since.
  const alive = {}, bans = {};
  const stillWanted = async (job) => {
    const cid = job.d.cid; if (!(cid in alive)) alive[cid] = (await db().collection('cards').doc(cid).get()).exists;
    if (!alive[cid]) return 'no card';
    if (job.run.kind === 'contact') { const c = (await db().collection('cards').doc(cid).get()).data() || {}, who = job.run.owner || ''; if (!(who in bans)) bans[who] = await forbiddenFor(who);
      return c.blocked ? 'This contact is blocked.' : String((c.f || {}).email || '').trim().toLowerCase() !== String(job.d.to).toLowerCase() ? 'The email on the card was changed.' : isForbidden(bans[who], job.d.to) ? 'On the forbidden list.' : ''; }
    const lead = await db().collection('leads').doc(String(job.d.lead || '-')).get();
    if (!lead.exists) return 'Removed from the campaign list.';
    if (lead.data().off || lead.data().blocked) return 'Left out of the campaign.';
    const who = job.run.owner || ''; if (!(who in bans)) bans[who] = await forbiddenFor(who);
    return isForbidden(bans[who], job.d.to) ? 'On the forbidden list.' : '';
  };
  const endRun = async (run, at) => {
    const snap = await sendsOf(run.cid), live = snap.docs.filter((x) => ['active', 'queued'].includes(x.data().status));
    for (let i = 0; i < live.length; i += 400) { const b = db().batch(); live.slice(i, i + 400).forEach((x) => b.update(x.ref, { status: 'stopped', due: lib.FAR, chk: lib.FAR, endedAt: at })); await b.commit(); }
    await run.ref.update({ status: 'stopped', queue: [], updatedAt: at }); run.status = 'stopped'; run.queue = [];
  };

  // A chain ends with a reply or a bounce. An automatic answer (out of office) still asks for attention and gets a card,
  // but it is marked, so that statistics count only answers written by people.
  const hit = {};
  const ended = async (doc, d, run, st) => {
    note.ended++; note[st] = (note[st] || 0) + 1;
    const kind = st === 'replied' ? await lib.replyKind(fetch, tokens, run.from, d).catch(() => 'human') : '';
    await doc.ref.update({ status: st, kind, due: lib.FAR, chk: lib.FAR, endedAt: now });
    if (st === 'replied') await replyCard(d, run, doc.ref, kind); else hit[run.cid] = run;
  };

  // 1. Threads whose time has come: a reply or a bounce ends the chain; otherwise the next letter waits for its mailbox.
  const due = await db().collection('sends').where('due', '<=', now).orderBy('due').limit(240).get(), follow = {};
  // One line per run in the server log: what was due and what each mailbox did. It is the only way to see why a letter waits.
  const note = { due: due.size, ended: 0, parked: 0, boxes: {} };
  await inChunks(due.docs, 8, async (doc) => {
    const d = doc.data();
    try {
      const run = await runOf(d.cid);
      if (d.status !== 'active' || !run || run.status !== 'active') { note.parked++; await doc.ref.update({ due: lib.FAR }); return; }
      const st = await lib.sendState(fetch, tokens, run.from, d);
      if (st) { await ended(doc, d, run, st); return; }
      if (d.i < d.steps.length) { (follow[run.from] = follow[run.from] || []).push({ doc, d, run }); return; }
      const plan = lib.watchPlan(run.unitMs);
      await doc.ref.update(now > (d.watchUntil || 0) ? { status: 'done', due: lib.FAR, endedAt: now } : { due: now + plan.every });
    } catch (e) { await fail(doc.ref, d, e); }
  });

  // 1a. Has anyone answered? Every recipient with a letter out is looked at every 10 minutes (hourly after three days),
  // whenever their next letter is due. Records made before this check existed get it once.
  // One time: vectors and cards made before creation dates existed get theirs from the database's own record.
  const bornFlag = db().collection('meta').doc('created'), bornSeen = await bornFlag.get();
  if (!bornSeen.exists) {
    for (const n of ['vectors', 'cards']) { const all = await db().collection(n).get(); await inChunks(all.docs.filter((x) => !x.data().at && x.createTime), 20, (x) => x.ref.update({ at: x.createTime.toMillis() })); }
    await bornFlag.set({ at: now });
  }
  const flag = db().collection('meta').doc('checks'), seen = await flag.get();
  if (!seen.exists) {
    const old = await db().collection('sends').where('status', '==', 'active').get();
    await inChunks(old.docs.filter((x) => !x.data().chk), 20, (x) => x.ref.update({ chk: now }));
    await flag.set({ at: now });
  }
  const look = await db().collection('sends').where('chk', '<=', now).orderBy('chk').limit(200).get(), justSeen = new Set(due.docs.map((x) => x.id)); note.checked = look.size;
  await inChunks(look.docs, 8, async (doc) => {
    const d = doc.data();
    try {
      if (justSeen.has(doc.id)) { await doc.ref.update({ chk: lib.nextCheck(d, now) }); return; }
      const run = await runOf(d.cid);
      // A stopped campaign sends nothing more, but an answer to a letter already sent still counts (for three weeks).
      const last = (d.sentAt || []).slice(-1)[0] || 0, halted = d.status === 'stopped' && last && now - last < 21 * 86400000;
      if (!run || !last || !(halted || (d.status === 'active' && run.status === 'active'))) { await doc.ref.update({ chk: lib.FAR }); return; }
      const st = await lib.sendState(fetch, tokens, run.from, d);
      if (st) { await ended(doc, d, run, st); return; }
      await doc.ref.update({ chk: lib.nextCheck(d, now), err: '' });
    } catch (e) { console.error('reply check failed', doc.id, e.message); await doc.ref.update({ chk: now + 10 * 60000, err: (/unauthorized_client|access_denied/.test(e.message) ? 'No access to the mailbox: ' : 'Reply check failed: ') + e.message.slice(0, 220) }).catch(() => {}); }
  });

  // 1c. A letter whose attempt was cut off in the middle (the server stopped, or the record could not be saved) may
  // already be in the recipient's inbox. Never send it blindly again: look into the Sent folder and record what is true.
  const cut = await db().collection('sends').where('lock', '>', 0).where('lock', '<=', now - 5 * 60000).orderBy('lock').limit(20).get();
  await inChunks(cut.docs, 4, async (doc) => {
    const d = doc.data();
    try {
      const run = await runOf(d.cid); if (!run) { await doc.ref.update({ lock: 0 }); return; }
      const m = await lib.sentSince(fetch, tokens, run.from, d.to, d.lock);
      if (m) {
        const i = d.i + 1, plan = lib.watchPlan(run.unitMs), threads = (d.threads || []).concat(d.threadId || [], m.threadId || []).filter((x, n, a) => x && a.indexOf(x) === n);
        await doc.ref.update(Object.assign({ status: 'active', i, lock: 0, threadId: m.threadId || d.threadId || '', threads, sentAt: (d.sentAt || []).concat([d.lock]), chk: now, errs: 0, err: '' },
          i < d.steps.length ? { due: d.lock + d.steps[i].wait } : { due: now + plan.every, watchUntil: d.lock + plan.span }));
        note.recovered = (note.recovered || 0) + 1;
      } else {
        await doc.ref.update({ lock: 0 });
        if (d.status === 'queued' && run.status === 'active' && !(run.queue || []).includes(doc.id)) { run.queue = (run.queue || []).concat([doc.id]); await run.ref.update({ queue: run.queue }); }
      }
    } catch (e) { console.error('interrupted letter check failed', doc.id, e.message); }
  });

  // 1b. Conversations we answered from a card: when the person writes again, the card asks for an answer.
  const talks = await db().collection('convos').where('due', '<=', now).orderBy('due').limit(60).get();
  await inChunks(talks.docs, 6, async (doc) => {
    const c = doc.data();
    try {
      if (c.ours) { // the card waits for our answer: was it sent from the mail program?
        if (await lib.sentSince(fetch, tokens, c.box, c.to, c.since)) {
          const cref = db().collection('cards').doc(c.cid), cd = (await cref.get()).data();
          if (cd && cd.awaiting) await cref.update(Object.assign({ awaiting: false }, (cd.next || {}).text === 'Answer the reply' ? { next: { text: '', date: '' } } : {})).catch(() => {});
          await doc.ref.set({ cid: c.cid, box: c.box, to: c.to, since: now + 120000, due: now + 10 * 60000, until: now + 30 * 86400000 }); return; }
      } else if (await lib.wroteBack(fetch, tokens, c.box, c.to, c.since)) {
        await db().collection('cards').doc(c.cid).update({ awaiting: true, next: { text: 'Answer the reply', date: new Date().toISOString().slice(0, 10) } }).catch(() => {});
        await doc.ref.set({ cid: c.cid, box: c.box, to: c.to, ours: true, since: now + 120000, due: now + 10 * 60000, until: now + 30 * 86400000 }); return; }
      if (now > c.until) { await doc.ref.delete(); return; }
      await doc.ref.update({ due: now + (now - c.since < 86400000 ? 10 * 60000 : 2 * 3600000) });
    } catch (e) { console.error('convo watch failed', doc.id, e.message); await doc.ref.update({ due: now + 30 * 60000 }).catch(() => {}); }
  });

  // 2. Each mailbox: one letter per run of this function, a reminder first, then the next person in the queue.
  const active = await db().collection('runs').where('status', '==', 'active').get(), byBox = {};
  active.docs.forEach((r) => { const x = Object.assign({ ref: r.ref }, r.data()); runs[x.cid] = runs[x.cid] || x; (byBox[x.from] = byBox[x.from] || []).push(runs[x.cid]); });
  Object.keys(follow).forEach((b) => { byBox[b] = byBox[b] || []; });
  // Mailboxes work side by side: each waits its own random seconds before a letter, so that letters do not leave on the
  // minute, and one slow mailbox does not hold the others.
  const human = lib.human(rules);
  await Promise.all(Object.keys(byBox).map(async (boxMail) => {
    const msRef = db().collection('mailstate').doc(boxMail), msSnap = await msRef.get(), ms = msSnap.exists ? msSnap.data() : {};
    if (now < (ms.nextAt || 0)) { note.boxes[boxMail] = 'pause until ' + new Date(ms.nextAt).toISOString(); return; }
    const boxRuns = byBox[boxMail].sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0)), tz = (boxRuns[0] || (follow[boxMail] || [])[0].run).tz;
    const today = lib.localParts(now, tz).day, newToday = ms.day === today ? ms.newToday || 0 : 0;
    // Today's plan of the mailbox: when it starts and how many new letters it writes. Made once a day and kept.
    let plan = human && ms.planDay === today && ms.dayCap ? { off: ms.dayOff || 0, cap: ms.dayCap } : null;
    if (!plan) { plan = lib.dayPlan(rules, ms.firstAt, now); if (human) await msRef.set({ planDay: today, dayOff: plan.off, dayCap: plan.cap, nextNewAt: 0 }, { merge: true }); }
    // Working hours are the recipient's (an estimate from country, state, email or website); the sender's when nothing is known.
    const open = (z, run) => lib.inWindow(rules, now, z || run.tz, plan.off);
    const doms = ms.day === today ? JSON.parse(ms.doms || '{}') : {}, perDom = +rules.perDomain || 0;
    const waiting = (follow[boxMail] || []).filter((x) => !x.d.lock && !x.run.paused);
    let job = waiting.filter((x) => open(x.d.tz, x.run)).sort((a, b) => a.d.due - b.d.due)[0], first = false, asleep = waiting.length - (job ? 1 : 0), capped = 0;
    const spread = human && ms.planDay === today && now < (ms.nextNewAt || 0);
    if (!job && newToday < plan.cap && !spread) {
      // The next person in the queue whose working day is on and whose company has not had its share of new letters today.
      for (const run of boxRuns) {
        if (run.paused || job) continue;
        const meta = run.meta || {}, q = run.queue || [];
        const at = q.findIndex((id) => { const [z, dom] = String(meta[id] || '|').split('|'); if (!open(z, run)) { asleep++; return false; } if (perDom && dom && (doms[dom] || 0) >= perDom) { capped++; return false; } return true; });
        if (at < 0) continue;
        const id = q[at], doc = await db().collection('sends').doc(id).get(); run.queue = q.filter((x) => x !== id); await run.ref.update({ queue: run.queue, updatedAt: now });
        if (doc.exists && doc.data().status === 'queued' && !doc.data().lock) { job = { doc, d: doc.data(), run }; first = true; }
      }
    }
    // Last look before a letter leaves: is the campaign card still there, is the person still on the list and allowed?
    if (job) {
      const why = await stillWanted(job);
      if (why === 'no card') { await endRun(job.run, now); note.boxes[boxMail] = 'campaign card deleted: run stopped'; return; }
      if (why) { await job.doc.ref.update({ status: 'stopped', due: lib.FAR, chk: (job.d.sentAt || []).length ? now : lib.FAR, endedAt: now, err: why }); note.boxes[boxMail] = `skipped ${job.d.to}: ${why}`; return; }
    }
    if (!job) { note.boxes[boxMail] = spread ? `next new letter not before ${new Date(ms.nextNewAt).toISOString()} (today ${newToday} of ${plan.cap})` : `nothing to send now (outside their working hours: ${asleep}, company limit for today: ${capped}, new today ${newToday} of ${plan.cap}, day starts ${plan.off} min after the hour)`; return; }
    try {
      if (human) await lib.sleep(5000 + lib.chance.rnd() * 35000);
      const at = Date.now();
      await job.doc.ref.update({ lock: at });
      const out = Object.assign(await lib.sendStep(fetch, tokens, job.d, job.run, at, rules), { lock: 0 });
      // The letter is out. Saving that fact must not fail quietly, or the same letter would go again.
      for (let n = 0; ; n++) { try { await job.doc.ref.update(out); break; } catch (e) { if (n >= 3) { console.error('sent but not recorded', job.doc.id, e.message); break; } await new Promise((r) => setTimeout(r, 400 * (n + 1))); } }
      note.boxes[boxMail] = `sent letter ${job.d.i + 1} to ${job.d.to}`;
      if (job.run.kind === 'contact') await db().collection('cards').doc(job.d.cid).update(Object.assign({ mail: { box: job.run.from, sig: job.run.sigId || '', threads: out.threads || [], since: (out.sentAt || [at])[0] } }, first ? { stage: 'contacted' } : {})).catch(() => {});
      if (first && job.d.dom) doms[job.d.dom] = (doms[job.d.dom] || 0) + 1;
      const sentNew = newToday + (first ? 1 : 0);
      await msRef.set(Object.assign({ firstAt: ms.firstAt || at, lastAt: at, nextAt: at + lib.gapFor(rules, lib.chance.rnd()), day: today, newToday: sentNew, doms: JSON.stringify(doms) },
        human && first ? { nextNewAt: lib.nextNewAt(rules, at, tz, plan.cap - sentNew) } : {}), { merge: true });
    } catch (e) {
      note.boxes[boxMail] = 'failed: ' + e.message.slice(0, 200);
      await fail(job.doc.ref, job.d, e); await job.doc.ref.update({ lock: 0 }).catch(() => {});
      if (first && (job.d.errs || 0) + 1 < 3) { job.run.queue = job.run.queue.concat([job.doc.id]); await job.run.ref.update({ queue: job.run.queue }); await job.doc.ref.update({ due: lib.FAR }); }
    }
  }));
  // 3. Too many letters came back? Bad addresses hurt the mailbox's reputation, so the campaign waits for a person to look.
  for (const run of Object.values(hit)) {
    try {
      const all = (await sendsOf(run.cid)).docs.map((x) => x.data()), sent = all.filter((x) => (x.sentAt || []).length).length, bounced = all.filter((x) => x.status === 'bounced').length;
      if (run.paused || run.status !== 'active' || bounced < 2 || bounced <= (run.bounceAck || 0) || bounced * 100 <= (+rules.bounce || 0) * sent || !+rules.bounce) continue;
      const paused = { why: 'bounce', bounced, sent, limit: +rules.bounce, at: now };
      await run.ref.update({ paused, updatedAt: now }); run.paused = paused; note.paused = (note.paused || 0) + 1;
      await db().collection('cards').doc(run.cid).update({ alert: paused }).catch(() => {});
    } catch (e) { console.error('bounce check failed', run.cid, e.message); }
  }
  if (note.due || note.checked || Object.keys(note.boxes).length) console.log('tick summary ' + JSON.stringify(note));
}

// ---------- The bridge to Claude ----------
// bridge is the address Claude connects to as a custom connector (MCP). It is public on the network, like any web
// address, but answers only to a personal VECTOR key. bridgeKey lets the super admin create, see and switch off that key.
// ---------- The criterion check run by the server ----------
// The program checks companies from the open browser tab; Claude (through the bridge) cannot keep a tab open, so it leaves a job
// here and this function works through it: a few companies per minute, results written straight into the people of the campaign.
const hostOf = (w) => String(w || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];
const coKeyOfLead = (l) => hostOf((l.f || {}).website) || ((l.f || {}).company ? 'name:' + String(l.f.company).trim().toLowerCase() : '');
async function checkBody(keys, budgetMs) {
  const t0 = Date.now(), jobs = await db().collection('jobs').where('status', '==', 'run').limit(5).get();
  for (const jd of jobs.docs) {
    if (Date.now() - t0 > budgetMs) break;
    const job = jd.data(), now = Date.now(); if (job.lease && job.lease > now) continue;
    await jd.ref.update({ lease: now + 240000 });
    try {
      const crit = String(job.crit || ''), leads = (await db().collection('leads').where('cid', '==', job.cid).get()).docs.map((x) => ({ ref: x.ref, d: x.data() }));
      const fresh = (l) => l.chk && l.chk.c === crit && !/failed|search:/i.test(l.chk.ev || '');
      const put = async (key, r) => { for (const l of leads) if (coKeyOfLead(l.d) === key) { const chk = { s: r.s, ev: r.ev || '', proj: r.proj || '', url: r.url || '', by: r.by || '', c: crit }, tags = (l.d.tags || []).filter((x) => x !== job.tag); if (job.tag && r.s === 'yes') tags.push(job.tag); l.d.chk = chk; l.d.tags = tags; await l.ref.update({ chk, tags }); } };
      // What another campaign already learned about a company under the same criterion is reused, not asked again.
      const known = {}; (await db().collection('leads').where('chk.c', '==', crit).get()).docs.forEach((x) => { const d = x.data(); if (d.cid !== job.cid && d.chk && (d.chk.s === 'yes' || d.chk.s === 'no') && !known[coKeyOfLead(d)]) known[coKeyOfLead(d)] = d.chk; });
      const queue = [], seen = {}; let noKey = 0;
      for (const l of leads) { const key = coKeyOfLead(l.d); if (!key) { noKey++; continue; } if (seen[key] || fresh(l.d)) { seen[key] = 1; continue; } seen[key] = 1; if (known[key]) await put(key, known[key]); else queue.push({ key, website: (l.d.f || {}).website || '', company: (l.d.f || {}).company || '' }); }
      const total = Object.keys(seen).length; let err = '';
      while (queue.length && !err && Date.now() - t0 < budgetMs) {
        const wave = queue.splice(0, 5);
        await Promise.all(wave.map(async (j) => {
          try { await countUse(job.uid, 'r', lib.LIMITS.researchPerUserPerDay); } catch (e) { err = e.message; queue.unshift(j); return; }
          const r = await lib.research(fetch, keys, { website: j.website, company: j.company, criterion: crit, terms: job.terms || [] }).catch((e) => ({ s: 'unsure', ev: ('The check failed: ' + e.message).slice(0, 240) }));
          await put(j.key, r);
        }));
        await jd.ref.update({ done: total - queue.length, total, lease: Date.now() + 240000 });
      }
      await jd.ref.update({ status: err ? 'stopped' : queue.length ? 'run' : 'done', err: err.slice(0, 200), done: total - queue.length, total, noKey, lease: 0, updatedAt: Date.now() });
    } catch (e) { console.error('criterion job failed', jd.id, e.message); await jd.ref.update({ lease: 0, err: String(e.message).slice(0, 200), tries: (job.tries || 0) + 1, status: (job.tries || 0) >= 4 ? 'stopped' : 'run' }); }
  }
}
exports.checkBody = checkBody;
exports.checker = onSchedule({ schedule: 'every 1 minutes', secrets: [ANTHROPIC_API_KEY, OPENAI_API_KEY], timeoutSeconds: 300, memory: '512MiB', maxInstances: 1 }, async () => {
  await checkBody({ claude: ANTHROPIC_API_KEY.value().trim(), gpt: OPENAI_API_KEY.value().trim() }, 50000);
});

const bridge = require('./bridge')({ db, lib, fetchFn: (...a) => fetch(...a), calls: { start: startHandler, stop: stopHandler, convo: convoHandler, countUse, stats: statsOfCard } });
exports.bridge = onRequest({ timeoutSeconds: 120, memory: '512MiB', invoker: 'public', maxInstances: 5 }, (req, res) => bridge.handle(req, res).catch((e) => { console.error('bridge crashed', e.message); if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error.' } }); }));

exports.bridgeKey = onCall({}, async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const uid = req.auth.uid, op = (req.data || {}).op, meta = await db().collection('meta').doc('app').get();
  if (!meta.exists || meta.data().adminUid !== uid) throw new HttpsError('permission-denied', 'For now only the super admin can connect Claude.');
  const keys = db().collection('bridgekeys'), own = await keys.where('uid', '==', uid).get(), live = own.docs.filter((x) => !x.data().off);
  const url = `https://europe-west1-${process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || 'vector-sales-co-pilot'}.cloudfunctions.net/bridge`;
  const state = (docs) => ({ url, on: docs.length > 0, createdAt: docs.length ? Math.max(...docs.map((x) => x.data().at || 0)) : 0, lastUsed: docs.length ? Math.max(...docs.map((x) => x.data().last || 0)) : 0, calls: docs.reduce((n, x) => n + (x.data().calls || 0), 0) });
  if (op === 'status') return state(live);
  if (op === 'revoke' || op === 'create') { const b = db().batch(); own.docs.forEach((x) => b.delete(x.ref)); await b.commit(); }
  if (op === 'revoke') return state([]);
  if (op === 'create') { // the key is shown once; only its fingerprint is stored
    const key = bridge.newKey(), now = Date.now(); await keys.doc(bridge.hashKey(key)).set({ uid, at: now, last: 0, calls: 0 });
    return Object.assign(state([]), { on: true, createdAt: now, key });
  }
  throw new HttpsError('invalid-argument', 'Unknown request.');
});
