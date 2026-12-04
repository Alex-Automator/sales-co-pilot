// Everything here is plain logic with no Firebase in it, so it can be tested on its own.

// Which model does what. Change a name here and deploy again to switch models.
const MODELS = { claude: 'claude-sonnet-5-5', gpt: 'gpt-6.1-sol', fast: 'claude-haiku-5-5',
  // The second web search of the criterion check reads whole pages (about 26,000 tokens a company), so it runs on the
  // cheapest OpenAI model; if that one refuses the search tool, the next in the list is tried.
  gptSearch: ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.1-sol'] };
const LIMITS = { perUserPerDay: 150, researchPerUserPerDay: 2500, first: 120, follow: 60 };

const clean = (v, max) => String(v == null ? '' : v).replace(/\s+\n/g, '\n').trim().slice(0, max || 2000);
const line = (label, v) => (clean(v) ? `- ${label}: ${clean(v)}\n` : '');
const TONES = {
  direct: 'direct, straight to the point', friendly: 'warm, person to person', expert: 'shows knowledge of their trade',
  formal: 'polite and reserved', brief: 'very short, three or four sentences', curious: 'opens with a question about their situation',
};

// What the AI is told about the vector: only facts the team has written down.
function brief(ctx) {
  const { company = {}, direction = {}, audience = {}, topic = {}, card = {} } = ctx;
  const s = (p) => p.s || {};
  let out = 'SENDER COMPANY\n' + line('Name', company.name) + line('Website', s(company).website) + line('What it does and sells', s(company).about || s(company).desc) + line('Its clients', s(company).clients)
    + line('Does not do', s(company).notDo) + line('Proof (cases, numbers)', s(company).proof);
  out += '\nSERVICE\n' + line('Name', direction.name) + line('About', s(direction).desc) + line('Good fit when', s(direction).criteria);
  out += '\nAUDIENCE\n' + line('Name', audience.name) + line('Job titles', s(audience).titles) + line('Seniority', (s(audience).seniority || []).join(', '))
    + line('Regions', s(audience).regions) + line('Their pains', s(audience).pains) + line('Notes', s(audience).notes);
  out += '\nTOPIC AND BRIEF\n' + line('Topic', topic.name) + line('Hook', s(topic).hook) + line('What we offer', s(topic).offer)
    + line('Tone', (s(topic).tones || []).map((x) => TONES[x] || x).join('; ')) + line('What we ask for at the end', s(topic).cta)
    + line('Proof', s(topic).proof) + line('Never write', s(topic).avoid) + line('Sample of the style we like', s(topic).sample) + line('Keywords', s(topic).keywords);
  out += '\nCAMPAIGN\n' + line('Title', card.title) + line('Notes', card.notes);
  if (card.type === 'contact') out += line('This letter goes to one person', [card.title, card.jobTitle, card.company].filter(Boolean).join(', '));
  if (card.who) out += line('This variant is for job titles containing', card.who);
  if (card.checkQ) out += line('Every recipient was checked and fits this criterion', card.checkQ)
    + '- {{project}} holds the name of a matching project of their company and is empty for some recipients. Put any phrase that uses it inside double square brackets, for example: [[ I saw your work on {{project}}. ]] The bracketed phrase is dropped when the name is missing, so the letter must read well without it.\n';
  const docs = (ctx.docs || []).filter((d) => clean(d.url)).slice(0, 8);
  if (docs.length) out += '\nMATERIALS FROM OUR LIBRARY (you may give one of these links when it supports the point; copy the address exactly)\n'
    + docs.map((d) => `- ${clean(d.title, 200)}: ${clean(d.url, 500)}\n`).join('');
  return out;
}

const RULES = `Rules for the letter:
- Plain text only: no markdown, no bullet lists, no emoji, no exclamation marks. At most one link, and only an address that appears in the brief or in the library materials.
- Use only facts from the brief. Never invent clients, numbers, awards or meetings that are not there.
- Keep placeholders such as {{firstName}} and {{company}} exactly as written; use {{firstName}} in the greeting.
- Do not add a signature or a sign-off name: the signature is appended automatically.
- One clear ask at the end, the one from the brief if it is given.
- No spam wording ("guarantee", "free", "act now", "limited offer") and no flattery.
- Write in English.`;

const JSON_LETTER = 'Reply with JSON only, no other text: {"subject": "...", "body": "..."}';

function draftPrompt(ctx) {
  const follow = ctx.step > 0;
  const system = `You write short B2B outreach letters that a busy executive would actually answer. You write as a person, not as a marketing department.\n\n${RULES}`;
  let user = brief(ctx) + '\n';
  if (follow) {
    user += `TASK\nThe client has not replied. Write reminder number ${ctx.step} in the same thread, as a continuation of the first letter below. `
      + `At most ${LIMITS.follow} words, two or three sentences, a new angle rather than a repeat, and one easy step towards a short call. `
      + 'Leave "subject" empty: the reminder goes out as a reply in the same thread.\n\n'
      + `FIRST LETTER\nSubject: ${clean(ctx.first && ctx.first.subject, 300)}\n${clean(ctx.first && ctx.first.body, 4000)}\n\n`;
  } else {
    user += `TASK\nWrite the first letter of this campaign. At most ${LIMITS.first} words in the body. Subject: three to six words, lower-key, no clickbait.\n\n`;
  }
  // Without knowing what is offered a truthful letter cannot be written: the AI then asks instead of inventing.
  const lang = ctx.ui === 'uk' ? 'Ukrainian' : 'English';
  user += `If the brief does not say what the sender offers and why this recipient should care, do not invent it. Reply instead with JSON only: {"need": ["up to three short questions in ${lang} whose answers would let you write the letter"]}\nOtherwise: `;
  return { system, user: user + JSON_LETTER };
}

function polishPrompt(ctx) {
  // The author types what they want to say, roughly and in any language; the result is a finished letter with the fields in place.
  const system = 'You turn the author\'s rough text into a finished B2B outreach letter. The author may have written it in any language (often Ukrainian or Russian), in fragments and with mistakes. '
    + 'That text says what THIS letter must say: keep its meaning, the order of its ideas and its ask, and do not add claims the author did not make. Where it disagrees with the brief on wording, the author wins; the brief only supplies facts and what must never be said.\n'
    + 'Put the fields in: greet with "Hi[[ {{firstName}}]]," ; name the recipient\'s company as {{company}}; when the author refers to a project of the recipient, write it as {{project}} and put the whole sentence that uses it inside [[double square brackets]], because the project is unknown for some people and the sentence is then dropped, so the paragraph must read well without it. '
    + 'Other fields, only where the author clearly means them: {{lastName}} {{jobTitle}} {{city}} {{myName}}. A link the author gave stays as it is. Short paragraphs with an empty line between them.\n\n' + RULES;
  const user = brief(ctx) + `\nTHE AUTHOR'S TEXT\nSubject: ${clean(ctx.letter.subject, 300)}\n${clean(ctx.letter.body, 6000)}\n\n`
    + (ctx.step > 0 ? 'This is a reminder in the same thread; leave the subject empty unless the author wrote one.\n' : 'If the author gave no subject, write one: three to six words, lower-key, no clickbait.\n') + JSON_LETTER;
  return { system, user };
}

function revisePrompt(ctx) {
  const system = `You rewrite a B2B outreach letter according to the author's comment. Change what the comment asks for and keep the rest as close to the current text as possible.\n\n${RULES}`;
  const user = brief(ctx) + `\nCURRENT LETTER\nSubject: ${clean(ctx.letter.subject, 300)}\n${clean(ctx.letter.body, 6000)}\n\nAUTHOR'S COMMENT (may be in Ukrainian)\n${clean(ctx.comment, 1500)}\n\n`
    + (ctx.step > 0 ? 'This is a reminder in the same thread; keep the subject empty.\n' : '') + JSON_LETTER;
  return { system, user };
}

function reviewPrompt(ctx) {
  const lang = ctx.ui === 'uk' ? 'Ukrainian' : 'English';
  const system = `You are a strict second reader of B2B outreach letters written by another AI. You look for what would make the letter fail: claims that are not in the brief, spam wording, vagueness, more than one ask, a wrong tone, broken placeholders, excess length (first letter up to ${LIMITS.first} words, reminders up to ${LIMITS.follow}), grammar slips.\n\n${RULES}`;
  const user = brief(ctx) + `\nLETTER TO CHECK (${ctx.step > 0 ? 'reminder number ' + ctx.step + ', an empty subject is correct' : 'first letter'})\nSubject: ${clean(ctx.letter.subject, 300)}\n${clean(ctx.letter.body, 6000)}\n\n`
    + `Reply with JSON only, no other text: {"ok": true or false, "issues": ["..."], "subject": "...", "body": "..."}\n`
    + `"ok" is true only if the letter can be sent as it is. "issues": up to five short remarks written in ${lang}; an empty list if there are none. `
    + '"subject" and "body": your corrected version of the letter in English, or the original text if nothing needs to change.';
  return { system, user };
}

// Models sometimes wrap JSON in text or a code fence; take the first complete object.
function parseJson(text) {
  const s = String(text || ''), a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('The AI returned no JSON');
  return JSON.parse(s.slice(a, b + 1));
}
const letterOf = (o) => ({ subject: clean(o.subject, 300), body: clean(o.body, 6000) });

async function post(fetchFn, url, headers, body) {
  const r = await fetchFn(url, { method: 'POST', headers: Object.assign({ 'content-type': 'application/json' }, headers), body: JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) { const e = new Error(`${new URL(url).hostname} answered ${r.status}: ${text.slice(0, 300)}`); e.status = r.status; throw e; }
  return JSON.parse(text);
}

async function askClaude(fetchFn, key, p, model) {
  const d = await post(fetchFn, 'https://api.anthropic.com/v1/messages', { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    Object.assign({ model: model || MODELS.claude, max_tokens: 2000, system: p.system, messages: [{ role: 'user', content: p.user }] }, p.search ? { tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: p.search }] } : {}));
  return (d.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

async function askGpt(fetchFn, key, p, model) {
  const auth = { authorization: 'Bearer ' + key };
  try {
    const d = await post(fetchFn, 'https://api.openai.com/v1/responses', auth, Object.assign({ model: model || MODELS.gpt, instructions: p.system, input: p.user, max_output_tokens: 4000 }, p.search ? { tools: [{ type: 'web_search' }] } : {}));
    if (typeof d.output_text === 'string' && d.output_text) return d.output_text;
    return (d.output || []).flatMap((o) => o.content || []).map((c) => c.text || '').join('');
  } catch (e) {
    if (e.status !== 404 || p.search) throw e;
    const d = await post(fetchFn, 'https://api.openai.com/v1/chat/completions', auth,
      { model: MODELS.gpt, messages: [{ role: 'system', content: p.system }, { role: 'user', content: p.user }] });
    return d.choices[0].message.content;
  }
}

// op: draft | polish | review. engine: claude | gpt (who does this particular step).
async function run(fetchFn, keys, ctx) {
  const p = ctx.op === 'review' ? reviewPrompt(ctx) : ctx.op === 'polish' ? polishPrompt(ctx) : ctx.op === 'revise' ? revisePrompt(ctx) : draftPrompt(ctx);
  const text = ctx.engine === 'gpt' ? await askGpt(fetchFn, keys.gpt, p) : await askClaude(fetchFn, keys.claude, p);
  const o = parseJson(text);
  if (ctx.op === 'draft' && Array.isArray(o.need) && o.need.length && !clean(o.body)) return { need: o.need.slice(0, 3).map((x) => clean(x, 240)), engine: ctx.engine };
  if (ctx.op !== 'review') return Object.assign(letterOf(o), { engine: ctx.engine });
  return Object.assign(letterOf(o), { ok: o.ok === true, issues: (Array.isArray(o.issues) ? o.issues : []).slice(0, 5).map((x) => clean(x, 300)), engine: ctx.engine });
}

// ---------- Website check: does the company's own site show the kind of work we are looking for? ----------

// Only ordinary public web addresses: no local names, no bare IP addresses, no odd ports.
function safeUrl(raw, base) {
  let u; try { u = new URL(/^https?:\/\//i.test(String(raw).trim()) || base ? String(raw).trim() : 'https://' + String(raw).trim(), base); } catch (e) { return null; }
  const h = u.hostname.toLowerCase();
  if (!/^https?:$/.test(u.protocol) || (u.port && !['80', '443'].includes(u.port))) return null;
  if (!h.includes('.') || /^[\d.]+$/.test(h) || h.includes(':') || /(^|\.)(localhost|local|internal|lan|home|corp)$/.test(h) || h.endsWith('.goog') || h === 'metadata.google.internal') return null;
  u.hash = ''; return u;
}
const site = (u) => u.hostname.replace(/^www\./, '');

function pageText(html) {
  return String(html || '').replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&#8217;|&rsquo;|&#39;/g, "'").replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
}

// Links on the same site, best candidates first: pages about projects and markets, and anything that mentions the search words.
function pageLinks(html, base, terms) {
  const out = {}, re = /<a\b[^>]*?href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi; let m;
  while ((m = re.exec(String(html || '')))) {
    const u = safeUrl(m[1], base.href); if (!u || site(u) !== site(base) || /\.(pdf|jpe?g|png|gif|zip|mp4|docx?|xlsx?)$/i.test(u.pathname)) continue;
    const label = (pageText(m[2]) + ' ' + u.pathname).toLowerCase(); let score = 0;
    if (/project|portfolio|our-work|work\b|case|experience/.test(label)) score += 3;
    if (/market|sector|industr|expertise|service|capabilit|solution/.test(label)) score += 2;
    terms.forEach((t) => { if (label.includes(t) || label.replace(/[-_/]/g, ' ').includes(t)) score += 6; });
    if (score && u.href !== base.href) out[u.href] = Math.max(out[u.href] || 0, score);
  }
  return Object.keys(out).sort((a, b) => out[b] - out[a]);
}

const termsOf = (q) => String(q || '').toLowerCase().split(/[,;\n]/).map((x) => x.trim()).filter((x) => x.length > 2).slice(0, 12);
function snippets(text, terms, max) {
  const low = text.toLowerCase(), out = [];
  terms.forEach((t) => { let i = low.indexOf(t), n = 0; while (i >= 0 && n < 3 && out.length < (max || 8)) { out.push(text.slice(Math.max(0, i - 220), i + t.length + 260).trim()); i = low.indexOf(t, i + t.length + 400); n++; } });
  return out;
}

async function getPage(fetchFn, url) {
  let u = url;
  for (let hop = 0; hop < 4; hop++) {
    const r = await fetchFn(u.href, { redirect: 'manual', signal: AbortSignal.timeout(9000), headers: { 'user-agent': 'Mozilla/5.0 (compatible; VECTOR-research/0.1)', accept: 'text/html' } });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { u = safeUrl(r.headers.get('location'), u.href); if (!u) throw new Error('unsafe redirect'); continue; }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    if (!/html|text/i.test(r.headers.get('content-type') || 'text/html')) return { url: u, html: '' };
    return { url: u, html: (await r.text()).slice(0, 600000) };
  }
  throw new Error('too many redirects');
}

// Turns the topic brief into one checkable statement about a company, a tag and the words to look for.
async function criterion(fetchFn, key, ctx) {
  const p = {
    system: 'You prepare a filter for a list of companies before an outreach campaign. From the brief you derive the one fact that must be true of a company for the planned opening line to make sense.',
    user: brief(ctx) + '\nReply with JSON only: {"criterion": "one plain sentence in English, e.g. The company has built or is building data centers", '
      + '"tag": "two or three lowercase words joined by hyphens, e.g. data-center", "terms": ["up to ten lowercase words or phrases, with spelling variants, that would appear on a website of a company that fits"]}',
  };
  const o = parseJson(await askClaude(fetchFn, key, p, MODELS.fast));
  return { criterion: clean(o.criterion, 300), tag: clean(o.tag, 40).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), terms: (Array.isArray(o.terms) ? o.terms : []).map((x) => clean(x, 40).toLowerCase()).filter(Boolean).slice(0, 10) };
}

// First pass: the company's own website. Returns yes with evidence, or null when the site does not settle it.
async function siteLook(fetchFn, key, start, company, crit, terms) {
  let home; try { home = await getPage(fetchFn, start); } catch (e) { return { open: false }; }
  const found = [], look = (pg) => snippets(pageText(pg.html), terms, 4).forEach((x) => found.push({ url: pg.url.href, text: x }));
  look(home);
  const pages = await Promise.all(pageLinks(home.html, home.url, terms).slice(0, 4).map((l) => getPage(fetchFn, new URL(l)).catch(() => null)));
  pages.filter(Boolean).forEach(look);
  if (!found.length) return { open: true };
  const p = {
    system: 'You check whether a company\'s own website shows that a statement about the company is true. You answer strictly from the excerpts given. A menu item or a list of markets the company serves counts as valid evidence; a news item about someone else does not.',
    user: `Company: ${clean(company, 200)}\nStatement to check: ${clean(crit, 300)}\n\nExcerpts from the website:\n` + found.slice(0, 10).map((f, i) => `[${i + 1}] ${f.url}\n${f.text}`).join('\n\n').slice(0, 9000)
      + '\n\nReply with JSON only: {"fit": true or false, "evidence": "one short sentence in English saying what the site shows", "project": "the name of one specific matching project of this company, or an empty string if no project is named", "source": number of the excerpt you relied on}',
  };
  const o = parseJson(await askClaude(fetchFn, key, p, MODELS.fast));
  if (o.fit !== true) return { open: true };
  return { open: true, hit: { ev: clean(o.evidence, 300), proj: clean(o.project, 120), url: found[Math.max(0, Math.min(found.length - 1, (+o.source || 1) - 1))].url } };
}

const searchPrompt = (company, website, crit) => ({
  search: 3,
  system: 'You verify one statement about one company by searching the web. Rely only on what you find: the company\'s own pages, news, project lists, trade press. Make sure the evidence is about this company and not another one with a similar name.',
  user: `Company: ${clean(company, 200)}${website ? ' (' + clean(website, 200) + ')' : ''}\nStatement to check: ${clean(crit, 300)}\n\n`
    + 'Finish with JSON only: {"fit": "yes" | "no" | "unsure", "evidence": "one short sentence in English", "project": "name of one specific matching project, or an empty string", "url": "address of the page with the evidence, or an empty string"}\n'
    + '"yes" needs a concrete source. "no" means you searched and found nothing pointing to it. "unsure" means hints without a clear source.',
});
const verdict = (text) => { const o = parseJson(text), f = String(o.fit).toLowerCase(); return { fit: f === 'yes' || f === 'true' ? 'yes' : f === 'no' || f === 'false' ? 'no' : 'unsure', ev: clean(o.evidence, 300), proj: clean(o.project, 120), url: /^https?:\/\//.test(o.url || '') ? clean(o.url, 400) : '' }; };

// Returns { s: 'yes' | 'no' | 'unsure', ev, proj, url, by }.
// The website decides when it can; otherwise Claude searches the web, and ChatGPT searches again before anyone is ruled out.
async function research(fetchFn, keys, { website, company, criterion: crit, terms }) {
  const start = safeUrl(website || ''), words = (terms || []).map((x) => String(x).toLowerCase().trim()).filter((x) => x.length > 2).slice(0, 12);
  if (!clean(crit)) return { s: 'unsure', ev: 'No criterion', proj: '', url: '', by: '' };
  if (!start && !clean(company)) return { s: 'unsure', ev: 'No website and no company name', proj: '', url: '', by: '' };
  let siteNote = 'no website';
  if (start && words.length) {
    const r = await siteLook(fetchFn, keys.claude, start, company, crit, words).catch(() => ({ open: false }));
    if (r.hit) return Object.assign({ s: 'yes', by: 'site' }, r.hit);
    siteNote = r.open ? 'nothing on the website' : 'the website did not open';
  }
  const p = searchPrompt(company, start ? start.hostname : '', crit);
  let a, b, errs = [];
  try { a = verdict(await askClaude(fetchFn, keys.claude, p, MODELS.fast)); } catch (e) { errs.push('Claude search: ' + e.message); }
  if (a && a.fit === 'yes') return { s: 'yes', ev: a.ev, proj: a.proj, url: a.url, by: 'claude' };
  // A clear "no" from the first search is accepted as it is. The second, costlier search is asked only when the first
  // one was not sure or failed.
  if (a && a.fit === 'no') return { s: 'no', ev: 'A web search found nothing; ' + siteNote + '.', proj: '', url: '', by: 'claude' };
  for (const m of MODELS.gptSearch) {
    try { b = verdict(await askGpt(fetchFn, keys.gpt, p, m)); break; }
    catch (e) { if ((e.status === 400 || e.status === 404) && m !== MODELS.gptSearch[MODELS.gptSearch.length - 1]) continue; errs.push('ChatGPT search: ' + e.message); break; }
  }
  if (a && b && a.fit === 'no' && b.fit === 'no') return { s: 'no', ev: 'Two independent searches found nothing; ' + siteNote + '.', proj: '', url: '', by: 'both' };
  const best = b && b.fit === 'yes' ? b : [a, b].find((x) => x && x.fit === 'unsure') || a || b;
  const why = b && b.fit === 'yes' ? 'ChatGPT found this, Claude did not: ' : errs.length ? errs.join('; ').slice(0, 200) + '. ' : 'Not clear: ';
  return { s: 'unsure', ev: (why + (best ? best.ev : '')).trim(), proj: best && best.fit === 'yes' ? best.proj : '', url: best ? best.url : '', by: b && b.fit === 'yes' ? 'gpt' : 'both' };
}

// ---------- Finding companies: web search for names and sites, then whatever contact addresses the sites show ----------
const EMAIL = /[a-z0-9][a-z0-9._%+-]*@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
function emailsOf(html, host) {
  const out = {}; (String(html || '').replace(/%40/g, '@').match(EMAIL) || []).forEach((e) => {
    e = e.toLowerCase().replace(/^u003e/, '');
    if (/\.(png|jpe?g|gif|svg|webp|css|js)$/.test(e) || /sentry|wixpress|example\.|noreply|no-reply|@2x/.test(e)) return;
    out[e] = (e.endsWith('@' + host) || e.endsWith('.' + host) ? 2 : 0) + (/^(info|contact|hello|office|sales|estimating|bids?)@/.test(e) ? 1 : 0);
  });
  return Object.keys(out).sort((x, y) => out[y] - out[x]).slice(0, 3);
}
async function siteEmails(fetchFn, website) {
  const start = safeUrl(website || ''); if (!start) return [];
  try {
    const home = await getPage(fetchFn, start), host = site(home.url);
    let found = emailsOf(home.html, host);
    if (!found.length) {
      const link = pageLinks(home.html, home.url, ['contact', 'about', 'team']).filter((l) => /contact|about|team/i.test(l))[0];
      if (link) found = emailsOf((await getPage(fetchFn, new URL(link))).html, host);
    }
    return found;
  } catch (e) { return []; }
}
async function find(fetchFn, keys, ctx) {
  const n = Math.max(1, Math.min(15, +ctx.n || 10));
  const p = {
    search: 5,
    system: 'You look for real companies that match a description, using web search. You list only companies you actually found, each with its own official website. No directories, no invented names.',
    user: brief(ctx) + `\nREQUEST\n${clean(ctx.request, 800)}\n\nFind up to ${n} companies. Do not include: ${clean((ctx.skip || []).join(', '), 1500) || 'none'}.\n`
      + 'Finish with JSON only: {"companies": [{"company": "name", "website": "https://...", "country": "", "why": "one short sentence in English: why it matches"}]}',
  };
  const o = parseJson(await askClaude(fetchFn, keys.claude, p, MODELS.claude));
  const list = (Array.isArray(o.companies) ? o.companies : []).filter((c) => c && clean(c.company) && safeUrl(c.website || '')).slice(0, n);
  const mails = await Promise.all(list.map((c) => siteEmails(fetchFn, safeUrl(c.website).origin)));
  return { companies: list.map((c, i) => ({ company: clean(c.company, 120), website: safeUrl(c.website).origin, country: clean(c.country, 60), why: clean(c.why, 240), emails: mails[i] })) };
}

// ---------- Mail: sending through Gmail on behalf of a Workspace mailbox ----------
const MAILER = 'vector-mailer@vector-sales-co-pilot.iam.gserviceaccount.com';
const b64url = (x) => Buffer.from(x).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const mimeWord = (x) => (/^[\x20-\x7e]*$/.test(x) ? x : '=?UTF-8?B?' + Buffer.from(x).toString('base64') + '?=');
const b64lines = (x) => Buffer.from(x).toString('base64').replace(/(.{76})/g, '$1\r\n');
const escHtml = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// An HTML signature as the user pasted it: only the inside of <body>, no scripts, no event handlers.
function cleanSig(html) {
  let h = String(html || '').slice(0, 80000); const m = h.match(/<body[^>]*>([\s\S]*?)<\/body>/i); if (m) h = m[1];
  return h.replace(/<(script|style|iframe|object|embed|form)\b[\s\S]*?<\/\1\s*>/gi, '').replace(/<\/?(script|style|iframe|object|embed|form|link|meta|base)\b[^>]*>/gi, '').replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '').replace(/javascript:/gi, '').trim();
}
// Pictures embedded in the signature as data: addresses travel as inline attachments, because Gmail does not show data: pictures.
function inlineImages(html) {
  const images = [];
  const out = html.replace(/src\s*=\s*(["'])data:(image\/(?:png|jpe?g|gif));base64,([A-Za-z0-9+/=\s]+?)\1/gi, (m, q, type, data) => {
    if (images.length >= 4) return 'src=""'; images.push({ type: type.toLowerCase(), data: data.replace(/\s+/g, ''), cid: `sig${images.length + 1}@vector` });
    return `src="cid:${images[images.length - 1].cid}"`;
  });
  return { html: out, images };
}
// A mailbox may keep several signatures (for example "US" and "Europe"). The first one lives in the mailbox itself
// (sig, sigHtml, sigLabel) and has the id ''; the others are in box.more. A card names the one it wants by id.
// Each signature may carry its own footer (foot): the opt-out line and company details that go under it.
// note says what a signature is for; box.sigDef names the one used when a card has not chosen (box.foot: an earlier place of the footer).
const sigsOf = (box) => [{ id: '', label: (box && box.sigLabel) || '', note: (box && box.sigNote) || '', sig: (box && box.sig) || '', sigHtml: (box && box.sigHtml) || '', foot: (box && (box.sigFoot || box.foot)) || '' }]
  .concat(((box && box.more) || []).filter((x) => x && x.id).map((x) => ({ id: String(x.id), label: x.label || '', note: x.note || '', sig: x.sig || '', sigHtml: x.sigHtml || '', foot: x.foot || '' })));
// The footer of a letter: the one of the chosen signature (older vectors kept their own text; it still works when the
// signature has none). On by default whenever there is a text; a card can switch it off (optOut false) or back on.
const footOf = (sg, v, card) => { const text = (sg && sg.foot) || ((v && v.opt && v.opt.on && v.opt.text) || ''); return (card && card.optOut != null ? !!card.optOut : !!text) ? text : ''; };
const sigPick = (box, id) => { const all = sigsOf(box), want = id == null ? String((box && box.sigDef) || '') : String(id); return all.find((x) => x.id === want) || all.find((x) => x.id === String((box && box.sigDef) || '')) || all[0]; };
// A letter in English (or another Latin-script language) must not carry a sender name or a signature in Cyrillic.
// Returns what is wrong, in the order sender name, signature, footer; empty when all is fine or the letters are in a Cyrillic language.
const CYR = /[\u0400-\u04FF]/, CYR_LANGS = ['uk', 'ru', 'bg', 'be', 'sr', 'mk', 'kk'];
function cyrillicIn({ lang, fromName, sig, sigHtml, foot }) {
  if (CYR_LANGS.includes(String(lang || 'en').toLowerCase())) return [];
  const html = String(sigHtml || '').replace(/<[^>]+>/g, ' ');
  return [CYR.test(fromName || '') && 'sender name', (CYR.test(sig || '') || CYR.test(html)) && 'signature', CYR.test(foot || '') && 'footer'].filter(Boolean);
}
// A letter in the form Gmail accepts: plain text, or plain text plus an HTML version when the mailbox has an HTML signature.
// An empty line between the letter and the signature. A spacer of fixed height: mail programs treat a bare <br> or a margin differently.
const SIG_GAP = '<div style="height:22px;line-height:22px;font-size:22px;">&nbsp;</div>';
// body is the letter itself; sig is the plain signature (and opt-out line); sigHtml replaces sig in the HTML version.
function rawMail({ from, fromName, to, subject, body, sig, sigHtml, foot, replyTo }) {
  // The sender's name is shown by mail programs instead of the bare address.
  const who = String(fromName || '').replace(/[\r\n<>"]/g, ' ').trim().slice(0, 80), ascii = /^[\x20-\x7e]*$/.test(who);
  const head = [`From: ${who ? (ascii ? '"' + who.replace(/\\/g, '') + '"' : mimeWord(who)) + ' <' + from + '>' : from}`, `To: ${to}`, `Subject: ${mimeWord(String(subject || ''))}`].concat(replyTo ? [`In-Reply-To: ${replyTo}`, `References: ${replyTo}`] : [], ['MIME-Version: 1.0']);
  const text = [String(body || '').replace(/\s+$/, ''), String(sig || '').trim(), String(foot || '').trim()].filter(Boolean).join('\n\n').replace(/\r?\n/g, '\r\n'), plain = ['Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64lines(text)];
  // Every letter also carries an HTML version: without it some mail programs show the text in a typewriter font
  // with broken lines. A mailbox without an HTML signature gets its plain signature in the same font.
  const hsig = cleanSig(sigHtml) || (String(sig || '').trim() ? `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222222;">${escHtml(String(sig).trim()).replace(/\r?\n/g, '<br>')}</div>` : '');
  const { html, images } = inlineImages(hsig), id = Date.now().toString(36), A = 'vecA' + id, R = 'vecR' + id;
  const page = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222222;">${escHtml(String(body || '').replace(/\s+$/, '')).replace(/\r?\n/g, '<br>')}</div>${html ? SIG_GAP + html : ''}${String(foot || '').trim() ? `<div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.5;color:#777777;margin-top:14px;">${escHtml(String(foot).trim()).replace(/\r?\n/g, '<br>')}</div>` : ''}`;
  const alt = [`Content-Type: multipart/alternative; boundary="${A}"`, '', '--' + A].concat(plain, ['--' + A, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64lines(page), '--' + A + '--']);
  if (!images.length) return b64url(head.concat(alt).join('\r\n'));
  const parts = [`Content-Type: multipart/related; boundary="${R}"`, '', '--' + R].concat(alt);
  images.forEach((im, i) => parts.push('--' + R, `Content-Type: ${im.type}; name="signature${i + 1}.${im.type.split('/')[1]}"`, 'Content-Transfer-Encoding: base64', `Content-ID: <${im.cid}>`, `Content-Disposition: inline; filename="signature${i + 1}.${im.type.split('/')[1]}"`, '', im.data.replace(/(.{76})/g, '$1\r\n')));
  parts.push('--' + R + '--');
  return b64url(head.concat(parts).join('\r\n'));
}
// The server has no key of the mailer account. It asks Google to sign a short-lived request in the mailer's name
// (allowed by the Token Creator role), and Google Workspace accepts it because of the domain-wide delegation.
async function mailToken(fetchFn, mailbox, scope) {
  const meta = await fetchFn('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', { headers: { 'Metadata-Flavor': 'Google' } });
  if (!meta.ok) throw new Error('The server could not identify itself to Google');
  const own = (await meta.json()).access_token, now = Math.floor(Date.now() / 1000);
  const signed = await post(fetchFn, `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${MAILER}:signJwt`, { authorization: 'Bearer ' + own },
    { payload: JSON.stringify({ iss: MAILER, sub: mailbox, scope, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 600 }) });
  const r = await fetchFn('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + encodeURIComponent(signed.signedJwt) });
  const text = await r.text();
  if (!r.ok) throw new Error('Google Workspace refused access to ' + mailbox + ': ' + text.slice(0, 240));
  return JSON.parse(text).access_token;
}
const SEND = 'https://www.googleapis.com/auth/gmail.send', READ = 'https://www.googleapis.com/auth/gmail.readonly', GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me/';
async function getJson(fetchFn, url, token) {
  const r = await fetchFn(url, { headers: { authorization: 'Bearer ' + token } }), text = await r.text();
  if (!r.ok) { const e = new Error(`gmail answered ${r.status}: ${text.slice(0, 240)}`); e.status = r.status; throw e; }
  return JSON.parse(text);
}
// tokens: an optional cache { 'mailbox|scope': token } so one run asks Google once per mailbox.
async function tokenFor(fetchFn, tokens, mailbox, scope) { const k = mailbox + '|' + scope; if (!tokens[k]) tokens[k] = await mailToken(fetchFn, mailbox, scope); return tokens[k]; }
async function sendMail(fetchFn, mail, tokens) {
  const token = await tokenFor(fetchFn, tokens || {}, mail.from, SEND);
  const d = await post(fetchFn, GMAIL + 'messages/send', { authorization: 'Bearer ' + token }, Object.assign({ raw: rawMail(mail) }, mail.threadId ? { threadId: mail.threadId } : {}));
  return { id: d.id, threadId: d.threadId };
}
// The Message-ID header of a sent letter: later letters of the chain refer to it so that mail programs keep them in one thread.
async function messageId(fetchFn, tokens, mailbox, id) {
  const d = await getJson(fetchFn, GMAIL + 'messages/' + id + '?format=metadata&metadataHeaders=Message-ID', await tokenFor(fetchFn, tokens, mailbox, READ));
  return (((d.payload || {}).headers || []).find((h) => /^message-id$/i.test(h.name)) || {}).value || '';
}
// Has anyone answered in this thread? Returns 'replied', 'bounced' or ''.
async function threadState(fetchFn, tokens, mailbox, threadId) {
  const d = await getJson(fetchFn, GMAIL + 'threads/' + threadId + '?format=metadata&metadataHeaders=From', await tokenFor(fetchFn, tokens, mailbox, READ));
  const froms = (d.messages || []).map((m) => ((((m.payload || {}).headers || []).find((h) => /^from$/i.test(h.name)) || {}).value || '').toLowerCase());
  const other = froms.filter((f) => f && !f.includes(mailbox.toLowerCase()));
  return other.some((f) => /mailer-daemon|postmaster/.test(f)) ? 'bounced' : other.length ? 'replied' : '';
}
// Has this person written to the mailbox since the first letter, in any thread? People often answer with a new letter,
// and a reminder with its own subject starts a new thread, so the thread alone is not enough.
async function wroteBack(fetchFn, tokens, mailbox, addr, sinceMs) {
  const a = String(addr || '').replace(/[^\w.+\-@]/g, ''); if (!a) return false;
  const q = encodeURIComponent(`from:${a} after:${Math.floor(sinceMs / 1000) - 120}`);
  const d = await getJson(fetchFn, GMAIL + 'messages?maxResults=1&includeSpamTrash=true&q=' + q, await tokenFor(fetchFn, tokens, mailbox, READ));
  return (d.messages || []).length > 0;
}
// Did a letter to this address really leave the mailbox since the given moment? Used after an interrupted attempt.
async function sentSince(fetchFn, tokens, mailbox, addr, sinceMs) {
  const a = String(addr || '').replace(/[^\w.+\-@]/g, ''); if (!a) return null;
  const d = await getJson(fetchFn, GMAIL + 'messages?maxResults=1&q=' + encodeURIComponent(`in:sent to:${a} after:${Math.floor(sinceMs / 1000) - 120}`), await tokenFor(fetchFn, tokens, mailbox, READ));
  return (d.messages || [])[0] || null;
}
// The state of one recipient: every thread their letters went into, then the mailbox as a whole.
async function sendState(fetchFn, tokens, mailbox, d) {
  const ids = (d.threads || []).concat(d.threadId || []).filter((x, i, a) => x && a.indexOf(x) === i); let st = '';
  for (const id of ids) { const s = await threadState(fetchFn, tokens, mailbox, id); if (s === 'bounced') return s; if (s) st = s; }
  if (!st && (d.sentAt || []).length && await wroteBack(fetchFn, tokens, mailbox, d.to, d.sentAt[0])) st = 'replied';
  return st;
}

// ---------- Conversation with one person ----------
const b64dec = (x) => Buffer.from(String(x || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const partOf = (p, mime) => { if (!p) return ''; if (p.mimeType === mime && p.body && p.body.data) return b64dec(p.body.data); for (const c of p.parts || []) { const x = partOf(c, mime); if (x) return x; } return ''; };
const headOf = (m, name) => ((((m.payload || {}).headers || []).find((h) => h.name.toLowerCase() === name) || {}).value || '');
// The new text of a letter, without the quoted earlier letters below it.
function unquote(text) {
  const out = [];
  for (const line of String(text || '').replace(/\r/g, '').split('\n')) {
    const l = line.trim();
    if (/^>/.test(l) || /^-{2,}\s*(original|forwarded|исходное|пересылаемое|оригінал)/i.test(l) || /^_{6,}$/.test(l)) break;
    if (/^(on|le|am|el|il|w dniu)\b.{4,160}(wrote|écrit|schrieb|escribió|ha scritto|pisze)\s*:?$/i.test(l)) break;
    if (/^.{0,60}\d{4}.{0,40}<?[\w.+-]+@[\w.-]+>?.{0,10}:$/.test(l) || /^(from|от|від)\s*:\s.*@/i.test(l)) break;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
function mailText(m) { const plain = partOf(m.payload, 'text/plain'); return unquote(plain || pageText(partOf(m.payload, 'text/html').replace(/<br\s*\/?>|<\/(p|div)>/gi, '\n'))).slice(0, 4000); }
// ---------- Meeting invitations ----------
// A calendar invitation arrives as a letter whose real content is an iCalendar part; its text part is often empty.
// The program reads that part to show what the meeting is, and can answer it the way a calendar does: with a small
// iCalendar reply to the organiser (accepted / declined / maybe).
const WIN_TZ = { 'romance standard time': 'Europe/Paris', 'w. europe standard time': 'Europe/Berlin', 'central europe standard time': 'Europe/Budapest', 'central european standard time': 'Europe/Warsaw',
  'gmt standard time': 'Europe/London', 'greenwich standard time': 'Atlantic/Reykjavik', 'fle standard time': 'Europe/Kyiv', 'e. europe standard time': 'Europe/Chisinau', 'gtb standard time': 'Europe/Bucharest',
  'turkey standard time': 'Europe/Istanbul', 'russian standard time': 'Europe/Moscow', 'israel standard time': 'Asia/Jerusalem', 'arabian standard time': 'Asia/Dubai', 'arab standard time': 'Asia/Riyadh', 'india standard time': 'Asia/Kolkata',
  'eastern standard time': 'America/New_York', 'central standard time': 'America/Chicago', 'mountain standard time': 'America/Denver', 'us mountain standard time': 'America/Phoenix', 'pacific standard time': 'America/Los_Angeles',
  'alaskan standard time': 'America/Anchorage', 'hawaiian standard time': 'Pacific/Honolulu', 'atlantic standard time': 'America/Halifax', 'e. south america standard time': 'America/Sao_Paulo', 'aus eastern standard time': 'Australia/Sydney',
  'new zealand standard time': 'Pacific/Auckland', 'singapore standard time': 'Asia/Singapore', 'china standard time': 'Asia/Shanghai', 'tokyo standard time': 'Asia/Tokyo', utc: 'UTC' };
const ianaOf = (tzid) => { const k = String(tzid || '').replace(/^"|"$/g, '').trim(); if (!k) return ''; if (WIN_TZ[k.toLowerCase()]) return WIN_TZ[k.toLowerCase()]; try { new Intl.DateTimeFormat('en-US', { timeZone: k }); return k; } catch (e) { return ''; } };
// A wall-clock time in a zone -> the moment in ms.
function zonedMs(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi), wall = (ms) => { const o = {}; new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(ms).forEach((x) => { o[x.type] = +x.value; }); return Date.UTC(o.year, o.month - 1, o.day, o.hour, o.minute); };
  let ms = guess - (wall(guess) - guess); ms = guess - (wall(ms) - ms); return ms;
}
const icsText = (v) => String(v || '').replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1').trim();
function parseInvite(ics) {
  const lines = String(ics || '').replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '').split(/\r?\n/), up = (l) => l.toUpperCase();
  const a = lines.findIndex((l) => up(l) === 'BEGIN:VEVENT'); if (a < 0) return null;
  const b = lines.findIndex((l, i) => i > a && up(l) === 'END:VEVENT'); if (b < 0) return null;
  const ev = []; let skip = 0; lines.slice(a + 1, b).forEach((l) => { if (/^BEGIN:/i.test(l)) skip++; if (!skip) ev.push(l); if (/^END:/i.test(l)) skip--; });
  // A property line is NAME;PARAM=..;PARAM=..:value (a quoted parameter may contain a colon).
  const split = (l) => { let q = false; for (let i = 0; i < l.length; i++) { if (l[i] === '"') q = !q; else if (l[i] === ':' && !q) return [l.slice(0, i), l.slice(i + 1)]; } return [l, '']; };
  const prop = (name) => { const l = ev.find((x) => new RegExp('^' + name + '[;:]', 'i').test(x)); if (!l) return null; const [head, value] = split(l), params = {}; head.split(';').slice(1).forEach((x) => { const i = x.indexOf('='); if (i > 0) params[x.slice(0, i).toUpperCase()] = x.slice(i + 1).replace(/^"|"$/g, ''); }); return { raw: l, params, value }; };
  const all = (name) => ev.filter((x) => new RegExp('^' + name + '[;:]', 'i').test(x)).map((l) => { const [head, value] = split(l), params = {}; head.split(';').slice(1).forEach((x) => { const i = x.indexOf('='); if (i > 0) params[x.slice(0, i).toUpperCase()] = x.slice(i + 1).replace(/^"|"$/g, ''); }); return { raw: l, params, value }; });
  const when = (p) => { if (!p) return null; const m = String(p.value).match(/^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)?(Z)?)?/); if (!m) return null;
    const allDay = !m[4], tz = m[7] ? 'UTC' : ianaOf(p.params.TZID), local = `${m[1]}-${m[2]}-${m[3]}` + (allDay ? '' : ` ${m[4]}:${m[5]}`);
    return { local, allDay, tzid: m[7] ? 'UTC' : p.params.TZID || '', tz, ms: allDay ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : tz ? zonedMs(+m[1], +m[2], +m[3], +m[4], +m[5], tz) : 0 }; };
  const person = (p) => ({ name: icsText(p.params.CN || ''), email: String(p.value || '').replace(/^mailto:/i, '').trim().toLowerCase(), stat: (p.params.PARTSTAT || '').toUpperCase() });
  const st = when(prop('DTSTART')), en = when(prop('DTEND')), org = prop('ORGANIZER'), desc = icsText((prop('DESCRIPTION') || {}).value), loc = icsText((prop('LOCATION') || {}).value);
  const teams = (ev.find((x) => /^X-MICROSOFT-SKYPETEAMSMEETINGURL[;:]/i.test(x)) || '').replace(/^[^:]*:/, '');
  const link = teams || ((desc + ' ' + loc).match(/https?:\/\/[^\s<>"]*(teams\.microsoft\.com|teams\.live\.com|meet\.google\.com|zoom\.us|webex\.com|gotomeet|whereby\.com)[^\s<>"]*/i) || [''])[0];
  const vtz = []; let cur = null; lines.forEach((l) => { if (up(l) === 'BEGIN:VTIMEZONE') cur = []; if (cur) cur.push(l); if (up(l) === 'END:VTIMEZONE' && cur) { vtz.push(cur.join('\r\n')); cur = null; } });
  const method = ((lines.find((l) => /^METHOD:/i.test(l)) || '').slice(7).trim() || 'REQUEST').toUpperCase();
  return { method, cancelled: method === 'CANCEL' || /^CANCELLED$/i.test((prop('STATUS') || {}).value || ''), uid: (prop('UID') || {}).value || '', seq: +((prop('SEQUENCE') || {}).value || 0) || 0, title: icsText((prop('SUMMARY') || {}).value).slice(0, 200),
    start: st, end: en, organizer: org ? person(org) : null, attendees: all('ATTENDEE').map(person).slice(0, 30), place: loc.slice(0, 200), link: link.slice(0, 600),
    raw: { start: (prop('DTSTART') || {}).raw || '', end: (prop('DTEND') || {}).raw || '', organizer: org ? org.raw : '', recur: (prop('RECURRENCE-ID') || {}).raw || '', vtz } };
}
// The iCalendar part of a letter, wherever the mail program put it: inline or as an attached .ics file.
async function inviteOf(fetchFn, token, m) {
  const find = (p) => { if (!p) return null; if (/^(text\/calendar|application\/ics)$/i.test(p.mimeType || '') || /\.ics$/i.test(p.filename || '')) return p; for (const c of p.parts || []) { const x = find(c); if (x) return x; } return null; };
  const part = find(m.payload); if (!part || !part.body) return null;
  let data = part.body.data;
  if (!data && part.body.attachmentId) data = (await getJson(fetchFn, GMAIL + 'messages/' + m.id + '/attachments/' + part.body.attachmentId, token)).data;
  return data ? parseInvite(b64dec(data)) : null;
}
// The answer a calendar sends back to the organiser. Times and the time-zone block are returned exactly as they came.
const icsFold = (l) => { const out = []; let x = l; while (Buffer.byteLength(x) > 73) { let n = 73; while (Buffer.byteLength(x.slice(0, n)) > 73) n--; out.push(x.slice(0, n)); x = ' ' + x.slice(n); } out.push(x); return out.join('\r\n'); };
const RSVP = { accepted: ['ACCEPTED', 'Accepted'], declined: ['DECLINED', 'Declined'], tentative: ['TENTATIVE', 'Tentative'] };
function inviteReply({ inv, from, fromName, answer, now }) {
  const [stat] = RSVP[answer], cn = String(fromName || '').replace(/["\r\n;:,]/g, ' ').trim(), stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return ['BEGIN:VCALENDAR', 'PRODID:-//VECTOR Sales-co-pilot//EN', 'VERSION:2.0', 'METHOD:REPLY'].concat(inv.raw.vtz, ['BEGIN:VEVENT', 'UID:' + inv.uid, 'SEQUENCE:' + inv.seq, 'DTSTAMP:' + stamp],
    [inv.raw.start, inv.raw.end, inv.raw.recur, inv.raw.organizer].filter(Boolean), ['SUMMARY:' + inv.title.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/([,;])/g, '\\$1'), `ATTENDEE;PARTSTAT=${stat}${cn ? ';CN="' + cn + '"' : ''}:mailto:${from}`, 'END:VEVENT', 'END:VCALENDAR'])
    .join('\r\n').split('\r\n').map(icsFold).join('\r\n') + '\r\n';
}
async function answerInvite(fetchFn, tokens, { mailbox, fromName, mid, answer }) {
  if (!RSVP[answer]) throw new Error('Unknown answer.');
  const m = await getJson(fetchFn, GMAIL + 'messages/' + mid + '?format=full', await tokenFor(fetchFn, tokens, mailbox, READ)), inv = await inviteOf(fetchFn, await tokenFor(fetchFn, tokens, mailbox, READ), m);
  if (!inv || !inv.uid || !inv.organizer || !inv.organizer.email) throw new Error('NO_INVITE');
  if (inv.cancelled) throw new Error('INVITE_CANCELLED');
  const now = Date.now(), ics = inviteReply({ inv, from: mailbox, fromName, answer, now }), who = String(fromName || '').replace(/[\r\n<>"]/g, ' ').trim(), ascii = /^[\x20-\x7e]*$/.test(who), A = 'vecI' + now.toString(36);
  const note = `${who || mailbox} ${RSVP[answer][1].toLowerCase()} the invitation: ${inv.title}`;
  const raw = [`From: ${who ? (ascii ? '"' + who + '"' : mimeWord(who)) + ' <' + mailbox + '>' : mailbox}`, `To: ${inv.organizer.email}`, `Subject: ${mimeWord(RSVP[answer][1] + ': ' + inv.title)}`, 'MIME-Version: 1.0', `Content-Type: multipart/alternative; boundary="${A}"`, '',
    '--' + A, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64lines(note),
    '--' + A, 'Content-Type: text/calendar; charset=UTF-8; method=REPLY', 'Content-Transfer-Encoding: base64', '', b64lines(ics), '--' + A + '--'].join('\r\n');
  const d = await post(fetchFn, GMAIL + 'messages/send', { authorization: 'Bearer ' + await tokenFor(fetchFn, tokens, mailbox, SEND) }, { raw: b64url(raw), threadId: m.threadId });
  return { id: d.id, threadId: d.threadId, invite: inv };
}
// What the program shows and stores about an invitation.
const inviteView = (inv) => (inv ? { title: inv.title, start: inv.start ? inv.start.ms : 0, end: inv.end ? inv.end.ms : 0, local: inv.start ? inv.start.local : '', localEnd: inv.end ? inv.end.local : '', tzid: inv.start ? inv.start.tzid : '', allDay: !!(inv.start && inv.start.allDay),
  organizer: inv.organizer, attendees: inv.attendees.map((x) => ({ name: x.name, email: x.email })), place: inv.place, link: inv.link, cancelled: inv.cancelled, canAnswer: !inv.cancelled && inv.method === 'REQUEST' && !!inv.uid } : null);

// Everything said between the mailbox and one person since the first letter: the known threads plus any other
// thread where the person wrote. Oldest first, at most the last 10 letters.
async function convo(fetchFn, tokens, mailbox, addr, sinceMs, threadIds) {
  const token = await tokenFor(fetchFn, tokens, mailbox, READ), a = String(addr || '').replace(/[^\w.+\-@]/g, '');
  const found = await getJson(fetchFn, GMAIL + 'messages?maxResults=20&includeSpamTrash=true&q=' + encodeURIComponent(`from:${a} after:${Math.floor((sinceMs || 0) / 1000) - 120}`), token);
  const ids = (threadIds || []).concat((found.messages || []).map((m) => m.threadId)).filter((x, i, arr) => x && arr.indexOf(x) === i).slice(0, 4), all = [];
  for (const id of ids) {
    const d = await getJson(fetchFn, GMAIL + 'threads/' + id + '?format=full', token);
    for (const m of d.messages || []) { const from = headOf(m, 'from'); if (/mailer-daemon|postmaster/i.test(from)) continue; const me = from.toLowerCase().includes(mailbox.toLowerCase());
      const invite = me ? null : inviteView(await inviteOf(fetchFn, token, m).catch(() => null));
      all.push({ thread: id, mid: m.id, at: +m.internalDate || 0, me, from, subject: headOf(m, 'subject'), msgId: headOf(m, 'message-id'), text: mailText(m), invite }); }
  }
  return all.sort((x, y) => x.at - y.at).slice(-10);
}
// Past correspondence in a mailbox: threads that match a Gmail query, newest first, each with who took part and how it ended.
async function mailSearch(fetchFn, tokens, mailbox, q, max) {
  const token = await tokenFor(fetchFn, tokens, mailbox, READ), list = await getJson(fetchFn, GMAIL + 'threads?maxResults=' + (max || 10) + '&q=' + encodeURIComponent(q), token), out = [];
  for (const th of (list.threads || []).slice(0, max || 10)) {
    const d = await getJson(fetchFn, GMAIL + 'threads/' + th.id + '?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Subject', token), ms = d.messages || []; if (!ms.length) continue;
    const people = {}, mine = mailbox.toLowerCase(); ms.forEach((m) => ['from', 'to', 'cc'].forEach((h) => (headOf(m, h).match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi) || []).forEach((e) => { if (e.toLowerCase() !== mine) people[e.toLowerCase()] = 1; })));
    const last = ms[ms.length - 1], lastFrom = headOf(last, 'from');
    out.push({ thread: th.id, subject: headOf(ms[0], 'subject'), letters: ms.length, first: +ms[0].internalDate || 0, last: +last.internalDate || 0, people: Object.keys(people).slice(0, 12), lastFromUs: lastFrom.toLowerCase().includes(mine), lastFrom, snippet: String(last.snippet || '').slice(0, 300) });
  }
  return out.sort((a, b) => b.last - a.last);
}
// One thread in full: every letter with its text, without quoted tails.
async function mailThread(fetchFn, tokens, mailbox, id) {
  const d = await getJson(fetchFn, GMAIL + 'threads/' + String(id).replace(/[^\w-]/g, '') + '?format=full', await tokenFor(fetchFn, tokens, mailbox, READ));
  return (d.messages || []).map((m) => { const from = headOf(m, 'from'); return { at: +m.internalDate || 0, me: from.toLowerCase().includes(mailbox.toLowerCase()), from, to: headOf(m, 'to'), subject: headOf(m, 'subject'), text: mailText(m) }; }).sort((a, b) => a.at - b.at);
}
function replyPrompt(ctx) {
  const talk = (ctx.messages || []).map((m) => `${m.me ? 'WE WROTE' : 'THEY WROTE'}:\n${m.text}`).join('\n\n');
  return {
    system: `You help a B2B company answer a potential client who replied to its letter. Your goal is to move the conversation one step closer to a meeting and a contract, honestly and without pressure.
Rules:
- Answer what the person actually wrote. If they ask for a meeting, agree and offer a concrete way to set it (ask for two or three time slots that suit them, or offer to send a calendar invitation). Never invent a date, a price, a link or a fact that is not in the brief or in the conversation.
- Write in the language of the person's last letter. Plain text, short (40-110 words), no markdown, no emoji, no exclamation marks, no flattery.
- Start with a greeting by first name if it is known. Do not add a signature or a sign-off name: the signature is appended automatically.
- If you cannot answer well without something only the sender knows (availability, price, a fact about the company), do not guess: reply with JSON {"need": ["question 1", "question 2"]} with at most three short questions for the sender${ctx.ui === 'uk' ? ', written in Ukrainian' : ''}.
Otherwise reply with JSON only, no other text: {"body": "..."}`,
    user: brief(ctx) + '\nTHE PERSON\n' + line('Name', ctx.person && ctx.person.name) + line('Job title', ctx.person && ctx.person.jobTitle) + line('Company', ctx.person && ctx.person.company) + line('Sender name', ctx.myName)
      + '\nCONVERSATION SO FAR (oldest first)\n' + talk + (ctx.comment ? '\n\nTHE SENDER ASKS YOU TO TAKE THIS INTO ACCOUNT\n' + clean(ctx.comment, 1500) : '') + (ctx.draft ? '\n\nTHE SENDER\'S OWN DRAFT (improve it, keep its intent)\n' + clean(ctx.draft, 4000) : ''),
  };
}
async function reply(fetchFn, keys, ctx) {
  const p = replyPrompt(ctx), text = ctx.engine === 'gpt' ? await askGpt(fetchFn, keys.gpt, p) : await askClaude(fetchFn, keys.claude, p), o = parseJson(text);
  if (Array.isArray(o.need) && o.need.length && !String(o.body || '').trim()) return { need: o.need.slice(0, 3).map((x) => clean(x, 240)), engine: ctx.engine };
  return { body: String(o.body || '').replace(/\r/g, '').trim().slice(0, 6000), engine: ctx.engine };
}

// ---------- Whose working hours? ----------
// Letters go out in the recipient's working hours. The time zone is an estimate from what is known about the person:
// country and state, then the country ending of the email or the website, then the phone code. A country with several
// zones gets its middle one unless the state says more. Nothing known -> the sender's own zone.
const ZONES = { us: 'America/Chicago', ca: 'America/Winnipeg', mx: 'America/Mexico_City', br: 'America/Sao_Paulo', ar: 'America/Argentina/Buenos_Aires', cl: 'America/Santiago', co: 'America/Bogota', pe: 'America/Lima',
  uk: 'Europe/London', gb: 'Europe/London', ie: 'Europe/Dublin', pt: 'Europe/Lisbon', es: 'Europe/Madrid', fr: 'Europe/Paris', be: 'Europe/Brussels', nl: 'Europe/Amsterdam', lu: 'Europe/Luxembourg', de: 'Europe/Berlin',
  ch: 'Europe/Zurich', at: 'Europe/Vienna', it: 'Europe/Rome', dk: 'Europe/Copenhagen', no: 'Europe/Oslo', se: 'Europe/Stockholm', fi: 'Europe/Helsinki', is: 'Atlantic/Reykjavik', pl: 'Europe/Warsaw', cz: 'Europe/Prague',
  sk: 'Europe/Bratislava', hu: 'Europe/Budapest', si: 'Europe/Ljubljana', hr: 'Europe/Zagreb', rs: 'Europe/Belgrade', ro: 'Europe/Bucharest', bg: 'Europe/Sofia', gr: 'Europe/Athens', ee: 'Europe/Tallinn', lv: 'Europe/Riga',
  lt: 'Europe/Vilnius', ua: 'Europe/Kiev', md: 'Europe/Chisinau', tr: 'Europe/Istanbul', cy: 'Asia/Nicosia', mt: 'Europe/Malta', il: 'Asia/Jerusalem', ae: 'Asia/Dubai', sa: 'Asia/Riyadh', qa: 'Asia/Qatar', eg: 'Africa/Cairo',
  za: 'Africa/Johannesburg', ng: 'Africa/Lagos', ke: 'Africa/Nairobi', in: 'Asia/Kolkata', pk: 'Asia/Karachi', kz: 'Asia/Almaty', ge: 'Asia/Tbilisi', am: 'Asia/Yerevan', az: 'Asia/Baku', sg: 'Asia/Singapore', my: 'Asia/Kuala_Lumpur',
  th: 'Asia/Bangkok', vn: 'Asia/Ho_Chi_Minh', id: 'Asia/Jakarta', ph: 'Asia/Manila', hk: 'Asia/Hong_Kong', cn: 'Asia/Shanghai', tw: 'Asia/Taipei', jp: 'Asia/Tokyo', kr: 'Asia/Seoul', au: 'Australia/Adelaide', nz: 'Pacific/Auckland' };
const COUNTRY = { 'united states': 'us', 'united states of america': 'us', usa: 'us', 'u.s.': 'us', 'u.s.a.': 'us', america: 'us', сша: 'us', canada: 'ca', канада: 'ca', mexico: 'mx', brazil: 'br', brasil: 'br', argentina: 'ar', chile: 'cl', colombia: 'co', peru: 'pe',
  'united kingdom': 'uk', 'great britain': 'uk', england: 'uk', scotland: 'uk', wales: 'uk', britain: 'uk', великобританія: 'uk', ireland: 'ie', portugal: 'pt', spain: 'es', españa: 'es', іспанія: 'es', france: 'fr', франція: 'fr', belgium: 'be', netherlands: 'nl', 'the netherlands': 'nl', holland: 'nl', нідерланди: 'nl', luxembourg: 'lu',
  germany: 'de', deutschland: 'de', німеччина: 'de', switzerland: 'ch', schweiz: 'ch', швейцарія: 'ch', austria: 'at', österreich: 'at', австрія: 'at', italy: 'it', italia: 'it', італія: 'it', denmark: 'dk', данія: 'dk', norway: 'no', норвегія: 'no', sweden: 'se', швеція: 'se', finland: 'fi', suomi: 'fi', фінляндія: 'fi', iceland: 'is',
  poland: 'pl', polska: 'pl', польща: 'pl', czechia: 'cz', 'czech republic': 'cz', чехія: 'cz', slovakia: 'sk', hungary: 'hu', slovenia: 'si', croatia: 'hr', serbia: 'rs', romania: 'ro', румунія: 'ro', bulgaria: 'bg', greece: 'gr', estonia: 'ee', естонія: 'ee', latvia: 'lv', латвія: 'lv', lithuania: 'lt', литва: 'lt',
  ukraine: 'ua', україна: 'ua', украина: 'ua', moldova: 'md', turkey: 'tr', türkiye: 'tr', туреччина: 'tr', cyprus: 'cy', malta: 'mt', israel: 'il', ізраїль: 'il', 'united arab emirates': 'ae', uae: 'ae', оае: 'ae', 'saudi arabia': 'sa', qatar: 'qa', egypt: 'eg', 'south africa': 'za', nigeria: 'ng', kenya: 'ke',
  india: 'in', pakistan: 'pk', kazakhstan: 'kz', georgia: 'ge', armenia: 'am', azerbaijan: 'az', singapore: 'sg', malaysia: 'my', thailand: 'th', vietnam: 'vn', indonesia: 'id', philippines: 'ph', 'hong kong': 'hk', china: 'cn', taiwan: 'tw', japan: 'jp', 'south korea': 'kr', korea: 'kr', australia: 'au', 'new zealand': 'nz' };
const US_STATE = (() => { const z = { 'America/New_York': 'ct de fl ga in ky me md ma mi nh nj ny nc oh pa ri sc vt va wv dc connecticut delaware florida georgia indiana kentucky maine maryland massachusetts michigan new-hampshire new-jersey new-york north-carolina ohio pennsylvania rhode-island south-carolina vermont virginia west-virginia',
  'America/Chicago': 'al ar il ia ks la mn ms mo ne nd ok sd tn tx wi alabama arkansas illinois iowa kansas louisiana minnesota mississippi missouri nebraska north-dakota oklahoma south-dakota tennessee texas wisconsin',
  'America/Denver': 'co id mt nm ut wy az colorado idaho montana new-mexico utah wyoming arizona', 'America/Los_Angeles': 'ca nv or wa california nevada oregon washington', 'America/Anchorage': 'ak alaska', 'Pacific/Honolulu': 'hi hawaii' };
  const o = {}; Object.keys(z).forEach((tz) => z[tz].split(' ').forEach((k) => { o[k.replace(/-/g, ' ')] = tz; })); return o; })();
const CA_PROV = { bc: 'America/Vancouver', 'british columbia': 'America/Vancouver', ab: 'America/Edmonton', alberta: 'America/Edmonton', sk: 'America/Regina', saskatchewan: 'America/Regina', mb: 'America/Winnipeg', manitoba: 'America/Winnipeg',
  on: 'America/Toronto', ontario: 'America/Toronto', qc: 'America/Toronto', quebec: 'America/Toronto', québec: 'America/Toronto', ns: 'America/Halifax', 'nova scotia': 'America/Halifax', nb: 'America/Halifax', 'new brunswick': 'America/Halifax' };
const PHONE = [['380', 'ua'], ['358', 'fi'], ['372', 'ee'], ['371', 'lv'], ['370', 'lt'], ['353', 'ie'], ['351', 'pt'], ['420', 'cz'], ['421', 'sk'], ['971', 'ae'], ['972', 'il'], ['44', 'uk'], ['49', 'de'], ['33', 'fr'], ['34', 'es'], ['39', 'it'], ['31', 'nl'], ['32', 'be'],
  ['41', 'ch'], ['43', 'at'], ['45', 'dk'], ['46', 'se'], ['47', 'no'], ['48', 'pl'], ['40', 'ro'], ['36', 'hu'], ['30', 'gr'], ['90', 'tr'], ['61', 'au'], ['64', 'nz'], ['91', 'in'], ['81', 'jp'], ['82', 'kr'], ['65', 'sg'], ['52', 'mx'], ['55', 'br'], ['1', 'us']];
const FREE_MAIL = /^(gmail|googlemail|outlook|hotmail|live|msn|yahoo|ymail|icloud|me|mac|aol|proton|protonmail|pm|gmx|web|mail|email|inbox|yandex|ya|ukr|i|meta|bigmir|rambler|zoho|fastmail|hey|tutanota|tuta)\.[a-z.]+$/;
const mailDomain = (email) => String(email || '').trim().toLowerCase().split('@')[1] || '';
// The client company's own domain, or '' for free mail services (people there are not one company).
const companyDomain = (email) => { const d = mailDomain(email); return d && !FREE_MAIL.test(d) ? d : ''; };
const ccOfHost = (host) => { const m = String(host || '').toLowerCase().replace(/^https?:\/\//, '').split('/')[0].match(/\.([a-z]{2})$/); return m && ZONES[m[1]] && !['co', 'io', 'me', 'ai', 'tv', 'cc'].includes(m[1]) ? m[1] : ''; };
function tzOf(f) {
  f = f || {};
  const norm = (x) => String(x || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const c = norm(f.country), cc = COUNTRY[c] || (ZONES[c] ? c : ''), st = norm(f.state);
  if (cc === 'us' && US_STATE[st]) return { tz: US_STATE[st], src: 'state' };
  if (cc === 'ca' && CA_PROV[st]) return { tz: CA_PROV[st], src: 'state' };
  if (cc) return { tz: ZONES[cc], src: 'country' };
  if (!c && US_STATE[st] && st.length > 2) return { tz: US_STATE[st], src: 'state' };
  const byMail = ccOfHost(mailDomain(f.email)); if (byMail) return { tz: ZONES[byMail], src: 'email' };
  const bySite = ccOfHost(f.website); if (bySite) return { tz: ZONES[bySite], src: 'website' };
  const ph = String(f.phone || f.companyPhone || '').replace(/[^\d+]/g, '');
  if (/^(\+|00)/.test(ph)) { const n = ph.replace(/^(\+|00)/, ''), hit = PHONE.find((p) => n.startsWith(p[0])); if (hit) return { tz: ZONES[hit[1]], src: 'phone' }; }
  return { tz: '', src: '' };
}

// An automatic answer (out of office and the like) is told by the standard headers mail programs add, then by the subject.
function isAutoReply(headers) {
  const h = {}; (headers || []).forEach((x) => { h[String(x.name).toLowerCase()] = String(x.value || ''); });
  if (h['auto-submitted'] && !/^no$/i.test(h['auto-submitted'].trim())) return true;
  if (h['x-autoreply'] || h['x-autorespond'] || h['x-auto-response-suppress'] || /auto.?repl/i.test(h.precedence || '')) return true;
  return /^(\s*(re|aw)\s*:\s*)*(auto(matic|matische)?[ -]?(reply|response|antwort)|out of (the )?office|automatische antwort|abwesenheit|absence|réponse automatique|respuesta automática|fuera de la oficina|автоответ|автовідповідь|автоматична відповідь|автоматический ответ|poissa)/i.test(h.subject || '');
}
// 'auto' or 'human': what kind of letter did this person send last?
async function replyKind(fetchFn, tokens, mailbox, d) {
  const a = String(d.to || '').replace(/[^\w.+\-@]/g, ''), token = await tokenFor(fetchFn, tokens, mailbox, READ);
  const found = await getJson(fetchFn, GMAIL + 'messages?maxResults=1&includeSpamTrash=true&q=' + encodeURIComponent(`from:${a} after:${Math.floor(((d.sentAt || [])[0] || 0) / 1000) - 120}`), token);
  const id = ((found.messages || [])[0] || {}).id; if (!id) return 'human';
  const m = await getJson(fetchFn, GMAIL + 'messages/' + id + '?format=metadata&metadataHeaders=Auto-Submitted&metadataHeaders=X-Autoreply&metadataHeaders=X-Autorespond&metadataHeaders=X-Auto-Response-Suppress&metadataHeaders=Precedence&metadataHeaders=Subject', token);
  return isAutoReply((m.payload || {}).headers) ? 'auto' : 'human';
}

// ---------- Campaign run ----------
const FAR = 9e15;
const kept = (text, r) => String(text || '').replace(/[ \t]*\[\[([\s\S]*?)\]\]/g, (m, inner) => ((inner.match(/\{\{\s*\w+\s*\}\}/g) || []).every((x) => r[x.replace(/[{}\s]/g, '')]) ? ' ' + inner.trim() : '')).replace(/^ +/gm, '');
// Fields a letter needs (outside [[optional phrases]]) that this recipient does not have.
const emptyVars = (text, r) => (kept(text, r).match(/\{\{\s*\w+\s*\}\}/g) || []).map((x) => x.replace(/[{}\s]/g, '')).filter((k, i, a) => k !== 'signature' && !r[k] && a.indexOf(k) === i);
const fill = (text, r) => kept(text, r).replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (r[k] == null ? '' : String(r[k])));
const wordsOf = (x) => String(x || '').toLowerCase().split(/[,;\n]/).map((w) => w.trim()).filter(Boolean);
const UNIT = { m: 60000, h: 3600000, d: 86400000 };
// How often a silent thread is looked at after the last letter, and for how long, depending on the pace of the campaign.
const watchPlan = (unitMs) => (unitMs <= UNIT.m ? { every: 3 * 60000, span: 6 * 3600000 } : unitMs <= UNIT.h ? { every: 20 * 60000, span: 3 * 86400000 } : { every: 2 * 3600000, span: 21 * 86400000 });

// Turns a campaign card and its recipients into ready letters. Nothing is sent here.
// Each step keeps its distance from the previous letter, so a delay by the sending rules moves the rest of the chain too.
// Who gets which variant. A choice made for the person wins; then job titles, when the variants name them; otherwise
// equal shares, where colleagues from one company get different variants as far as the variants allow.
const coKeyOf = (f) => companyDomain((f || {}).email) || String((f || {}).company || '').trim().toLowerCase();
function assignVariants(seq, people) {
  const alt = (seq || {}).alt || {}, vars = ['A'].concat(['B', 'C'].filter((k) => alt[k])), whoOf = (k) => (k === 'A' ? seq.whoA : alt[k].who) || '', out = {}, total = {}, per = {};
  vars.forEach((v) => { total[v] = 0; });
  people.forEach((l) => {
    const key = coKeyOf(l.f), used = key ? (per[key] = per[key] || {}) : {}; let k = 'A';
    if (vars.includes(l.var)) k = l.var;
    else if (vars.length > 1 && seq.split === 'role') { const jt = String((l.f || {}).jobTitle || '').toLowerCase(); k = vars.find((v) => wordsOf(whoOf(v)).some((w) => jt.includes(w))) || 'A'; }
    else if (vars.length > 1) k = vars.slice().sort((a, b) => ((used[a] || 0) - (used[b] || 0)) || (total[a] - total[b]) || (vars.indexOf(a) - vars.indexOf(b)))[0];
    out[l.id] = k; total[k]++; if (key) used[k] = (used[k] || 0) + 1;
  });
  return out;
}
function planRun({ card, leads, myName, unitMs }) {
  const seq = card.seq || {}, alt = seq.alt || {}, vars = ['A'].concat(['B', 'C'].filter((k) => alt[k]));
  const stepsOf = (k) => (k === 'A' ? seq.steps : alt[k].steps) || [], whoOf = (k) => (k === 'A' ? seq.whoA : alt[k].who) || '';
  for (const k of vars) { const st = stepsOf(k); if (!st.length) throw new Error(`Variant ${k} has no letters`); st.forEach((x, i) => { if (x.status !== 'approved') throw new Error(`Letter ${k}${i + 1} is not approved yet`); if (!String(x.body || '').trim()) throw new Error(`Letter ${k}${i + 1} is empty`); }); }
  const people = leads.filter((l) => l.f && l.f.email && !l.off && !l.blocked).sort((a, b) => (a.ord || 0) - (b.ord || 0));
  const pick = assignVariants(seq, people);
  return people.map((l) => {
    const k = pick[l.id] || 'A';
    const r = Object.assign({}, l.f, { project: (l.chk && l.chk.s === 'yes' && l.chk.proj) || '', myName, signature: '' }), st = stepsOf(k);
    const holes = []; st.forEach((x, i) => emptyVars(x.subject + '\n' + x.body, r).forEach((v) => holes.push(`${k}${i + 1}|${v}`)));
    const first = fill(st[0].subject, r).trim();
    const steps = st.map((x, i) => ({ subject: fill(x.subject, r).trim() || (i ? 'Re: ' + first : first), body: fill(x.body, r).replace(/\s+$/, ''), wait: i ? Math.max(1, (+x.day || 0) - (+st[i - 1].day || 0)) * unitMs : 0 }));
    return { lead: l.id, to: l.f.email, name: [l.f.firstName, l.f.lastName].filter(Boolean).join(' '), company: l.f.company || '', jobTitle: l.f.jobTitle || '', tags: l.tags || [], variant: k, steps, holes, tz: tzOf(l.f).tz, dom: companyDomain(l.f.email) };
  });
}

// ---------- Campaign statistics: the same numbers for the card and for Claude ----------
// leads: the people loaded into the campaign; sends: one record per person the run took; replies: the contact cards
// made from answers (by id). Everything is counted in people, and a percentage always comes with its absolute number.
const MEETING_STAGES = ['meeting', 'proposal', 'negotiation', 'signed'];
function campaignStats({ leads, sends, replies, rules, firstAt, tz, now }) {
  leads = leads || []; sends = sends || []; replies = replies || {};
  const started = sends.length > 0;
  // Who gets no letters, and why. A person left out after the criterion said "no" counts as "does not fit".
  const ex = { criterion: 0, manual: 0, noEmail: 0, forbidden: 0 };
  leads.forEach((l) => { if (!(l.f && l.f.email)) ex.noEmail++; else if (l.blocked) ex.forbidden++; else if (l.off) { if (l.chk && l.chk.s === 'no') ex.criterion++; else ex.manual++; } });
  const excluded = ex.criterion + ex.manual + ex.noEmail + ex.forbidden;
  const list = { loaded: leads.length, willGet: started ? sends.length : leads.length - excluded, excluded: Math.max(0, started ? leads.length - sends.length : excluded), why: ex };
  if (!started) return { started: false, list };
  const got = sends.filter((x) => (x.i || 0) > 0), letters = sends.reduce((n, x) => n + (x.i || 0), 0);
  const live = sends.filter((x) => x.status === 'active' && x.i < (x.steps || []).length), queue = sends.filter((x) => x.status === 'queued').length;
  const human = sends.filter((x) => x.status === 'replied' && x.kind !== 'auto'), auto = sends.filter((x) => x.status === 'replied' && x.kind === 'auto');
  const cats = { interested: 0, later: 0, no: 0, unsorted: 0 }; let meetings = 0;
  human.forEach((x) => { const c = replies[x.card] || {}, k = ['interested', 'later', 'no'].includes(c.replyCat) ? c.replyCat : 'unsorted'; cats[k]++; if (MEETING_STAGES.includes(c.stage)) meetings++; });
  // When the last letter of the campaign is expected: the queue at the daily limit, then the longest chain of reminders.
  let finish = 0;
  if (queue || live.length) {
    let t = now, left = queue, guard = 0; const open = (ms) => { const p = localParts(ms, tz); return !(rules.workdays && p.weekend) && !dayOffWhy(rules, p.day, tz); };
    while (left > 0 && guard++ < 400) { if (open(t)) left -= Math.max(1, capFor(rules, firstAt || now, t) - (t === now ? 0 : 0)); if (left > 0) t += 86400000; }
    // Each reminder waits its interval and then the next working day that is not a holiday, so a break pushes the whole tail.
    const roll = (ms) => { for (let g = 0; g < 60 && !open(ms); g++) ms += 86400000; return ms; }, chain = (from, waits) => waits.reduce((ms, wt) => roll(ms + wt), roll(from));
    const longest = sends.map((x) => (x.steps || []).slice(1).map((st) => st.wait || 0)).sort((a, b) => b.reduce((n, v) => n + v, 0) - a.reduce((n, v) => n + v, 0))[0] || [];
    finish = Math.max(queue ? chain(t, longest) : 0, ...live.map((x) => chain(Math.max(x.due || now, now), (x.steps || []).slice(x.i + 1).map((st) => st.wait || 0))));
  }
  const ab = {}; sends.forEach((x) => { const v = x.variant || 'A', o = (ab[v] = ab[v] || { variant: v, people: 0, got: 0, replied: 0 }); o.people++; if ((x.i || 0) > 0) o.got++; if (x.status === 'replied' && x.kind !== 'auto') o.replied++; });
  return { started: true, list,
    progress: { firstSent: got.length, firstTotal: sends.length, reminders: letters - got.length, letters, queue, waitingReminder: live.filter((x) => x.i > 0).length, stopped: sends.filter((x) => x.status === 'stopped').length, finishBy: finish ? localParts(finish, tz).day : '' },
    result: { replied: human.length, of: got.length, pct: got.length ? Math.round((human.length / got.length) * 100) : 0, cats, meetings, auto: auto.length, bounced: sends.filter((x) => x.status === 'bounced').length, errors: sends.filter((x) => x.status === 'error').length },
    variants: Object.values(ab).sort((a, b) => (a.variant < b.variant ? -1 : 1)) };
}

// Sending rules, as plain functions.
function localParts(ms, tz) {
  const p = {}; new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(new Date(ms)).forEach((x) => { p[x.type] = x.value; });
  return { day: `${p.year}-${p.month}-${p.day}`, hour: +p.hour, minute: +p.minute, mins: +p.hour * 60 + +p.minute, weekend: p.weekday === 'Sat' || p.weekday === 'Sun' };
}
// ---------- Days when nobody reads cold letters ----------
// The country is taken from the recipient's time zone (the same estimate that picks their working hours).
const ZONE_CC = (() => { const m = {}; Object.keys(ZONES).forEach((cc) => { if (!m[ZONES[cc]]) m[ZONES[cc]] = cc === 'uk' ? 'gb' : cc; }); Object.values(US_STATE).forEach((z) => { m[z] = 'us'; }); Object.values(CA_PROV).forEach((z) => { m[z] = 'ca'; }); return m; })();
const ccOfZone = (tz) => ZONE_CC[tz] || '';
const easter = (y) => { const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451), mo = Math.floor((h + l - 7 * m + 114) / 31), da = ((h + l - 7 * m + 114) % 31) + 1; return Date.UTC(y, mo - 1, da); };
const md = (ms) => new Date(ms).toISOString().slice(5, 10);
// nth(y, month, weekday, n): the n-th weekday of a month (n = -1: the last one); weekday 0 = Sunday.
const nth = (y, mo, wd, n) => { if (n > 0) { const first = new Date(Date.UTC(y, mo - 1, 1)).getUTCDay(); return Date.UTC(y, mo - 1, 1 + ((wd - first + 7) % 7) + 7 * (n - 1)); } const last = new Date(Date.UTC(y, mo, 0)), back = (last.getUTCDay() - wd + 7) % 7; return Date.UTC(y, mo - 1, last.getUTCDate() - back); };
const EU = ['01-01', '05-01', '12-24', '12-25', '12-26', '12-31', 'E-2', 'E+1'];
// Fixed dates as MM-DD; E+n: days from Easter Sunday; N:month:weekday:n — the n-th weekday of a month (-1 = last); +1 after it: the next day.
const HOLIDAYS = {
  us: ['01-01', 'N:1:1:3', 'N:2:1:3', 'N:5:1:-1', '06-19', '07-04', 'N:9:1:1', 'N:11:4:4', 'N:11:4:4+1', '12-24', '12-25', '12-31'],
  ca: ['01-01', 'E-2', 'VIC', '07-01', 'N:8:1:1', 'N:9:1:1', 'N:10:1:2', '12-24', '12-25', '12-26', '12-31'],
  gb: ['01-01', 'E-2', 'E+1', 'N:5:1:1', 'N:5:1:-1', 'N:8:1:-1', '12-24', '12-25', '12-26', '12-31'],
  ie: ['01-01', '03-17', 'E-2', 'E+1', 'N:5:1:1', 'N:6:1:1', 'N:8:1:1', 'N:10:1:-1', '12-24', '12-25', '12-26', '12-31'],
  es: EU.concat(['01-06', 'E-3', '08-15', '10-12', '11-01', '12-06', '12-08']), pt: EU.concat(['04-25', '06-10', '08-15', '10-05', '11-01', '12-01', '12-08']),
  fr: EU.concat(['05-08', 'E+39', 'E+50', '07-14', '08-15', '11-01', '11-11']), it: EU.concat(['01-06', '04-25', '06-02', '08-15', '11-01', '12-08']),
  de: EU.concat(['E+39', 'E+50', '10-03']), at: EU.concat(['01-06', 'E+39', 'E+50', 'E+60', '08-15', '10-26', '11-01', '12-08']), ch: EU.concat(['E+39', 'E+50', '08-01']),
  nl: EU.concat(['04-27', 'E+39', 'E+50']), be: EU.concat(['E+39', 'E+50', '07-21', '08-15', '11-01', '11-11']), lu: EU.concat(['E+39', 'E+50', '06-23', '08-15', '11-01']),
  pl: EU.concat(['01-06', '05-03', 'E+60', '08-15', '11-01', '11-11']), cz: EU.concat(['05-08', '07-05', '07-06', '09-28', '10-28', '11-17']),
  se: EU.concat(['01-06', 'E+39', '06-06', 'MIDS']), fi: EU.concat(['01-06', 'E+39', 'MIDS', '12-06']), no: EU.concat(['E-3', 'E+39', 'E+50', '05-17']), dk: EU.concat(['E-3', 'E+39', 'E+50', '06-05']), is: EU.concat(['E-3', 'E+39', 'E+50', '06-17']),
  ee: EU.concat(['02-24', '06-23', '06-24', '08-20']), lv: EU.concat(['05-04', '06-23', '06-24', '11-18']), lt: EU.concat(['02-16', '03-11', '06-24', '07-06', '08-15', '11-01']),
  au: ['01-01', '01-26', 'E-2', 'E+1', '04-25', '12-24', '12-25', '12-26', '12-31'], nz: ['01-01', '01-02', '02-06', 'E-2', 'E+1', '04-25', '12-24', '12-25', '12-26', '12-31'],
  mx: ['01-01', 'E-3', 'E-2', '05-01', '09-16', '12-24', '12-25', '12-31'], br: ['01-01', 'E-2', '04-21', '05-01', '09-07', '11-15', '12-24', '12-25', '12-31'],
};
// Countries where late December is ordinary working time: no winter break and no Christmas there.
const NO_XMAS = ['ae', 'sa', 'qa', 'kw', 'bh', 'om', 'il', 'tr', 'eg', 'in', 'cn', 'jp', 'kr', 'sg', 'th', 'vn', 'my', 'id', 'pk'];
// Where a holiday that falls on a weekend is taken on the nearest working day.
const OBSERVED = ['us', 'ca', 'gb', 'ie', 'au', 'nz'];
const holidaySets = {};
function holidaysOf(cc, y) {
  const key = cc + y; if (holidaySets[key]) return holidaySets[key];
  const list = HOLIDAYS[cc] || (NO_XMAS.includes(cc) ? ['01-01'] : ['01-01', '12-24', '12-25', '12-26', '12-31', 'E-2', 'E+1']), e = easter(y), out = {};
  list.forEach((x) => {
    let m;
    if (/^\d\d-\d\d$/.test(x)) { out[x] = 1; if (OBSERVED.includes(cc)) { const wd = new Date(Date.UTC(y, +x.slice(0, 2) - 1, +x.slice(3))).getUTCDay(), t = Date.UTC(y, +x.slice(0, 2) - 1, +x.slice(3)); if (wd === 0) out[md(t + 86400000)] = 1; if (wd === 6) out[md(t - 86400000)] = 1; } }
    else if ((m = x.match(/^E([+-]\d+)$/))) out[md(e + +m[1] * 86400000)] = 1;
    else if ((m = x.match(/^N:(\d+):(\d):(-?\d)(\+1)?$/))) out[md(nth(y, +m[1], +m[2], +m[3]) + (m[4] ? 86400000 : 0))] = 1;
    else if (x === 'VIC') { const d = new Date(Date.UTC(y, 4, 24)); out[md(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86400000)] = 1; } // the Monday before 25 May
    else if (x === 'MIDS') { const d = new Date(Date.UTC(y, 5, 19)); out[md(d.getTime() + ((5 - d.getUTCDay() + 7) % 7) * 86400000)] = 1; } // Midsummer Eve: the Friday of 19-25 June
  });
  return (holidaySets[key] = out);
}
const WINTER = { from: '12-18', to: '01-02' };
const mdOk = (x, dflt) => (/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(String(x || '')) ? x : dflt);
// Why this local day is a day off for the recipient: 'winter', 'holiday', or '' for an ordinary day. rules.holidays === false switches it off.
function dayOffWhy(rules, day, tz) {
  if (!rules || rules.holidays === false) return '';
  const cc = ccOfZone(tz), mmdd = day.slice(5), from = mdOk(rules.winterFrom, WINTER.from), to = mdOk(rules.winterTo, WINTER.to);
  if (!NO_XMAS.includes(cc) && (from <= to ? mmdd >= from && mmdd <= to : mmdd >= from || mmdd <= to)) return 'winter';
  return holidaysOf(cc, +day.slice(0, 4))[mmdd] ? 'holiday' : '';
}
// The first day (YYYY-MM-DD, local) from now on which letters may go to this time zone.
function nextOpenDay(rules, ms, tz) { let t = ms; for (let i = 0; i < 60; i++, t += 86400000) { const p = localParts(t, tz); if (!(rules.workdays && p.weekend) && !dayOffWhy(rules, p.day, tz)) return p.day; } return ''; }
// Whether a letter may go now: a working day (not a weekend, not a holiday of the recipient's country, not the winter break) and working hours.
// offMin moves the start of the working day later by that many minutes (a mailbox does not start on the dot every morning).
function inWindow(rules, ms, tz, offMin) { const p = localParts(ms, tz); if (rules.workdays && p.weekend) return false; if (dayOffWhy(rules, p.day, tz)) return false; return p.mins >= (+rules.from || 0) * 60 + (+offMin || 0) && p.hour < (+rules.to || 24); }

// ---------- Sending like a person, not like a timer ----------
// All randomness comes through here, so that tests can replay a schedule.
const chance = { rnd: () => Math.random() };
// Always on: there is no switch for it. Only the tests ask for plain timing, to replay exact schedules.
const human = () => !process.env.VECTOR_PLAIN_TIMING;
// What a mailbox does today: when it starts (5-90 minutes after the hour the rules allow) and how many new letters it
// writes (now and then one fewer than the limit, never more).
function dayPlan(rules, firstAt, now) {
  const cap = capFor(rules, firstAt, now); if (!human(rules)) return { off: 0, cap };
  return { off: Math.round(5 + chance.rnd() * 85), cap: cap >= 3 && chance.rnd() < 0.3 ? cap - 1 : cap };
}
// When the next NEW letter may go: the rest of today's letters are spread over the rest of the working day, unevenly.
function nextNewAt(rules, now, tz, leftToday) {
  const gap = gapFor(rules, chance.rnd()); if (!human(rules) || leftToday <= 0) return now + gap;
  const minsLeft = (+rules.to || 24) * 60 - localParts(now, tz).mins; if (minsLeft <= 0) return now + gap;
  return now + Math.max(gap, Math.round((0.6 + 0.8 * chance.rnd()) * (minsLeft * 60000) / (leftToday + 1)));
}
// A reminder is due on its day at some moment of the working day, not at the very minute the first letter went.
function reminderAt(rules, exact, tz) {
  if (!human(rules)) return exact;
  // Moves off weekends and days off. After a long break the reminders do not all land on the first morning: they are spread over three working days.
  const closed = (t) => { const p = localParts(t, tz); return (rules.workdays && p.weekend) || !!dayOffWhy(rules, p.day, tz); };
  let t = exact, skipped = 0; while (skipped < 40 && closed(t)) { t += 86400000; skipped++; }
  if (skipped > 3) for (let extra = Math.floor(chance.rnd() * 3); extra > 0; extra--) { t += 86400000; for (let g = 0; g < 10 && closed(t); g++) t += 86400000; }
  const a = (+rules.from || 0) * 60 + 10, b = Math.max(a + 30, (+rules.to || 24) * 60 - 20), want = Math.round(a + chance.rnd() * (b - a));
  return t + (want - localParts(t, tz).mins) * 60000;
}
const sleep = (ms) => (process.env.VECTOR_NO_DELAY ? Promise.resolve() : new Promise((r) => setTimeout(r, ms)));
const capFor = (rules, firstAt, now) => Math.max(1, Math.min(+rules.cap || 10, (+rules.start || 3) + (+rules.step || 0) * Math.floor(Math.max(0, now - (firstAt || now)) / (7 * 86400000))));
const gapFor = (rules, rnd) => { const a = Math.max(1, +rules.gapMin || 10), b = Math.max(a, +rules.gapMax || a); return Math.round((human() ? a + (b - a) * rnd : a) * 60000); };

// Replies are looked for on their own clock, not only when the next letter is due: a reminder may be days away.
const CHECK_EVERY = 10 * 60000, CHECK_SLOW = 60 * 60000, CHECK_FAST_FOR = 3 * 86400000;
const nextCheck = (d, now) => now + (now - ((d.sentAt || []).slice(-1)[0] || now) < CHECK_FAST_FOR ? CHECK_EVERY : CHECK_SLOW);
// Sends the next letter of one recipient's chain. Returns the fields to save on the send record.
async function sendStep(fetchFn, tokens, d, run, now, rules) {
  const step = d.steps[d.i], plan = watchPlan(run.unitMs);
  const sent = await sendMail(fetchFn, { from: run.from, fromName: run.fromName || '', to: d.to, subject: step.subject, body: step.body, sig: run.sig, sigHtml: run.sigHtml, foot: run.foot, threadId: d.threadId || undefined, replyTo: d.firstMsgId || undefined }, tokens);
  const out = { status: 'active', i: d.i + 1, threadId: sent.threadId || d.threadId || '', threads: (d.threads || []).concat(d.threadId || [], sent.threadId || []).filter((x, i, a) => x && a.indexOf(x) === i), sentAt: (d.sentAt || []).concat([now]), errs: 0, err: '', chk: now + CHECK_EVERY };
  if (d.i === 0) out.firstMsgId = await messageId(fetchFn, tokens, run.from, sent.id).catch(() => '');
  // Chains counted in days get their reminder at an uneven time of that day; test chains in minutes and hours stay exact.
  if (out.i < d.steps.length) { const exact = now + d.steps[out.i].wait; out.due = rules && run.unitMs >= 86400000 ? reminderAt(rules, exact, d.tz || run.tz) : exact; } else { out.due = now + plan.every; out.watchUntil = now + plan.span; }
  return out;
}

module.exports = { parseInvite, inviteReply, answerInvite, inviteView, campaignStats, cyrillicIn, nextOpenDay, dayOffWhy, ccOfZone, holidaysOf, WINTER, sigsOf, sigPick, footOf, chance, human, dayPlan, nextNewAt, reminderAt, sleep, assignVariants, mailSearch, mailThread, tzOf, companyDomain, isAutoReply, replyKind, sentSince, nextCheck, convo, reply, replyPrompt, unquote, mailText, READ, SEND, wroteBack, sendState, emptyVars, rawMail, sendMail, MAILER, mailToken, planRun, sendStep, threadState, tokenFor, localParts, inWindow, capFor, gapFor, watchPlan, UNIT, FAR, MODELS, LIMITS, brief, draftPrompt, polishPrompt, reviewPrompt, revisePrompt, parseJson, run, research, criterion, find, emailsOf, safeUrl, pageText, pageLinks, snippets, termsOf };
