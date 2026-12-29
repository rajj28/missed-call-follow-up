// Missed-call text-back, booking, quote follow-up and visit reminders for a home services business.
// Every outgoing text is a row in `texts`, so sending, retrying and stopping all happen in one place.
import { DatabaseSync } from 'node:sqlite';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MAX_TRIES = 3;
const NOTICE = 2 * HOUR; // the shortest notice for a visit
const SCHEDULED = ['quote', 'reminder'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const STOP = /^\W*(stop|stopall|unsubscribe|cancel|end|quit)\W*$/i;
const START = /^\W*(start|unstop)\W*$/i;
const YES = /\b(yes|yeah|yep|sure|ok|okay|go ahead|book)\b/i;
const NO = /\b(no|not|don'?t|later)\b/i;
const THANKS = /^\W*(thanks|thank you|ok|okay|great|perfect|see you)\b/i;
const URGENT = /\b(no heat|no hot water|no power|leak\w*|burst|flood\w*|sparks?)\b/i;
const GAS_SMELL = /\bsmell\w*\b.*\bgas\b|\bgas\b.*\b(smell|leak)\w*/i;

const SENT_NOTES = {
  'missed-call': 'Text sent back',
  quote: 'Quote follow-up sent',
  reminder: 'Visit reminder sent',
  alert: 'Owner alerted by text',
};

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS contacts (
    phone TEXT PRIMARY KEY, name TEXT, step TEXT, need TEXT, zip TEXT, offered TEXT,
    urgent INTEGER NOT NULL DEFAULT 0, unclear INTEGER NOT NULL DEFAULT 0, opted_out INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS inbox (
    sid TEXT PRIMARY KEY, phone TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS texts (
    id INTEGER PRIMARY KEY, phone TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL,
    run_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'waiting', reason TEXT,
    tries INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, sent_at INTEGER);
  CREATE TABLE IF NOT EXISTS visits (
    slot_at INTEGER PRIMARY KEY, phone TEXT NOT NULL, need TEXT, urgent INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, phone TEXT NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL);
`;

const local = (at, timeZone) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', weekday: 'short',
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  }).formatToParts(at).map(({ type, value }) => [type, value]));
  return { weekday: p.weekday, y: +p.year, m: +p.month, d: +p.day, h: +p.hour, min: +p.minute };
};

/** Local wall-clock time to a timestamp. Days past the end of a month roll over. */
export const fromLocal = (y, m, d, h, min, timeZone) => {
  const wanted = Date.UTC(y, m - 1, d, h, min);
  let at = wanted;
  for (let i = 0; i < 2; i++) {
    const p = local(at, timeZone);
    at += wanted - Date.UTC(p.y, p.m - 1, p.d, p.h, p.min);
  }
  return at;
};

const showPhone = (phone) => phone.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, '($1) $2-$3');

export class Engine {
  constructor({ file = ':memory:', business, send, now = Date.now }) {
    Object.assign(this, { business, send, now });
    this.db = new DatabaseSync(file);
    this.db.exec(SCHEMA);
    // A text still marked as sending means the last run stopped halfway, so nobody knows whether it went out.
    for (const { id, phone } of this.all(`SELECT id, phone FROM texts WHERE status = 'sending'`)) {
      this.run(`UPDATE texts SET status = 'failed', reason = 'server stopped while sending' WHERE id = ?`, id);
      this.note(phone, 'stop', 'Server stopped while sending a text. Someone should check');
    }
  }

  run(sql, ...args) { return this.db.prepare(sql).run(...args); }
  get(sql, ...args) { return this.db.prepare(sql).get(...args); }
  all(sql, ...args) { return this.db.prepare(sql).all(...args); }

  contact(phone) {
    this.run('INSERT OR IGNORE INTO contacts (phone) VALUES (?)', phone);
    return this.get('SELECT * FROM contacts WHERE phone = ?', phone);
  }

  update(phone, fields) {
    const columns = Object.keys(fields).map((name) => `${name} = ?`).join(', ');
    this.run(`UPDATE contacts SET ${columns} WHERE phone = ?`, ...Object.values(fields), phone);
  }

  note(phone, type, text) {
    this.run('INSERT INTO events (at, phone, type, text) VALUES (?, ?, ?, ?)', this.now(), phone, type, text);
  }

  // Labels are built by hand because Intl puts a special space before AM/PM, which makes a text cost more to send.
  dayLabel(at) {
    const p = local(at, this.business.timeZone);
    return `${p.weekday} ${MONTHS[p.m - 1]} ${p.d}`;
  }

  timeLabel(at) {
    const p = local(at, this.business.timeZone);
    return `${p.h % 12 || 12}:${String(p.min).padStart(2, '0')} ${p.h < 12 ? 'AM' : 'PM'}`;
  }

  slotLabel(at) {
    const [from, to] = [at, at + 2 * HOUR].map((t) => local(t, this.business.timeZone).h);
    const half = (h) => (h < 12 ? 'AM' : 'PM');
    const start = half(from) === half(to) ? `${from % 12 || 12}` : `${from % 12 || 12} ${half(from)}`;
    return `${this.dayLabel(at)}, ${start}-${to % 12 || 12} ${half(to)}`;
  }

  /** The given time if texting is allowed then, otherwise the next morning's opening time. */
  textingTime(at) {
    const { timeZone, textFrom, textUntil } = this.business;
    const p = local(at, timeZone);
    if (p.h >= textFrom && p.h < textUntil) return at;
    return fromLocal(p.y, p.m, p.d + (p.h < textFrom ? 0 : 1), textFrom, 0, timeZone);
  }

  queue(phone, kind, body, runAt = this.now()) {
    this.run('INSERT INTO texts (phone, kind, body, run_at, created_at) VALUES (?, ?, ?, ?, ?)',
      phone, kind, body, runAt, this.now());
  }

  cancel(phone, reason, kinds) {
    return this.run(`UPDATE texts SET status = 'stopped', reason = ?
      WHERE phone = ? AND status = 'waiting' AND kind IN (${kinds.map(() => '?').join(', ')})`,
    reason, phone, ...kinds).changes;
  }

  /** Sends whatever is due. Claiming a row first means two overlapping runs can't send it twice. */
  async tick() {
    const due = this.all(`SELECT * FROM texts WHERE status = 'waiting' AND run_at <= ? ORDER BY run_at, id`, this.now());
    for (const text of due) {
      const allowed = SCHEDULED.includes(text.kind) ? this.textingTime(this.now()) : this.now();
      if (allowed > this.now()) {
        this.run('UPDATE texts SET run_at = ? WHERE id = ?', allowed, text.id);
        this.note(text.phone, 'info', `Outside texting hours, held until ${this.timeLabel(allowed)}`);
        continue;
      }
      const claimed = this.run(`UPDATE texts SET status = 'sending', tries = tries + 1
        WHERE id = ? AND status = 'waiting'`, text.id).changes;
      if (!claimed) continue;
      try {
        await this.send(text.phone, text.body);
        this.run(`UPDATE texts SET status = 'sent', sent_at = ? WHERE id = ?`, this.now(), text.id);
        if (SENT_NOTES[text.kind]) this.note(text.phone, 'text', SENT_NOTES[text.kind]);
      } catch (error) {
        const last = text.tries + 1 >= MAX_TRIES;
        this.run('UPDATE texts SET status = ?, run_at = ?, reason = ? WHERE id = ?',
          last ? 'failed' : 'waiting', this.now() + 5 * 60_000, String(error.message).slice(0, 120), text.id);
        if (last) this.note(text.phone, 'stop', 'Text failed three times. Someone needs to call');
      }
    }
  }

  /** Returns true when a text went out for this call. */
  async missedCall(phone) {
    const contact = this.contact(phone);
    this.note(phone, 'call', 'Missed call');
    if (contact.opted_out) {
      this.note(phone, 'stop', 'Opted out earlier, so no text was sent');
      return false;
    }
    const recent = this.get(`SELECT 1 FROM texts WHERE phone = ? AND kind = 'missed-call' AND created_at > ?`,
      phone, this.now() - 12 * HOUR);
    if (recent) {
      this.note(phone, 'info', 'Texted earlier today, so no second text');
      return false;
    }
    if (!['zip', 'slot'].includes(contact.step)) this.update(phone, { step: 'need', unclear: 0 });
    this.queue(phone, 'missed-call',
      `Hi, this is ${this.business.name}. Sorry we missed your call. What can we help you with? Reply STOP to opt out.`);
    await this.tick();
    return true;
  }

  async incoming(phone, body, sid) {
    const contact = this.contact(phone);
    const isNew = this.run('INSERT OR IGNORE INTO inbox (sid, phone, body, at) VALUES (?, ?, ?, ?)',
      sid, phone, body, this.now()).changes;
    if (!isNew) return;

    if (STOP.test(body)) {
      this.update(phone, { opted_out: 1 });
      this.cancel(phone, 'opted out', ['missed-call', 'reply', ...SCHEDULED]);
      this.note(phone, 'stop', 'Opted out. Nothing more will be sent');
      // "Cancel" also counts as an opt-out, and the customer may mean the visit.
      if (this.get('SELECT 1 FROM visits WHERE phone = ? AND slot_at > ?', phone, this.now())) {
        this.note(phone, 'urgent', 'Has a visit booked. Someone should call to check');
      }
      return;
    }
    if (START.test(body)) {
      this.update(phone, { opted_out: 0 });
      this.note(phone, 'info', 'Opted back in');
      return;
    }
    if (contact.opted_out) {
      this.note(phone, 'info', 'Message from someone who opted out. No auto-reply');
      return;
    }

    const stopped = this.cancel(phone, 'customer replied', ['quote']);
    if (stopped) this.note(phone, 'info', `Customer replied. ${stopped} follow-up${stopped > 1 ? 's' : ''} stopped`);
    const reply = this.answer(contact, body.trim());
    if (reply) this.queue(phone, 'reply', reply);
    await this.tick();
  }

  answer(contact, body) {
    const { phone, step } = contact;
    if (step === 'need') {
      const gas = GAS_SMELL.test(body);
      const urgent = gas || URGENT.test(body);
      this.update(phone, { need: body.slice(0, 120), urgent: Number(urgent), step: 'zip', unclear: 0 });
      this.note(phone, urgent ? 'urgent' : 'info', `${urgent ? 'Urgent' : 'Needs'}: ${body.slice(0, 80)}`);
      if (urgent) this.queue(this.business.owner, 'alert', `Urgent lead ${showPhone(phone)}: ${body.slice(0, 100)}`);
      return `${gas ? 'If you smell gas, leave the house and call 911 first. ' : ''}${
        urgent ? "Got it, we'll treat this as urgent." : 'Got it.'} What ZIP code is the visit for?`;
    }
    if (step === 'zip') {
      const zip = body.match(/\b\d{5}\b/)?.[0];
      if (!zip) return this.unclear(contact, 'Sorry, I need the 5-digit ZIP code for the visit.');
      this.update(phone, { zip });
      if (this.business.zips.includes(zip)) return this.offer(contact, 'Thanks. ');
      return this.handOver(contact, `${zip} is outside the usual area`,
        `Thanks. ${zip} is outside our usual area, so someone will call you to check.`);
    }
    if (step === 'quote' && YES.test(body) && !NO.test(body)) return this.offer(contact, 'Great. ');
    if (step === 'slot') {
      const slot = JSON.parse(contact.offered)[Number(body.match(/^\D*([1-9])\D*$/)?.[1]) - 1];
      if (!slot) return this.unclear(contact, 'Please reply with the number of the time you want.');
      return this.book(contact, slot) ?? this.offer(contact, 'Sorry, that time is no longer free. ');
    }
    if (step === 'booked' && THANKS.test(body)) return null;
    return this.handOver(contact, body.slice(0, 80),
      step === 'person' ? null : 'Thanks. Someone from the team will text you back shortly.');
  }

  /** Asks again once, then passes the customer to a person. */
  unclear(contact, question) {
    if (contact.unclear) return this.handOver(contact, 'two unclear replies', 'No problem. Someone from the team will text you shortly.');
    this.update(contact.phone, { unclear: 1 });
    return question;
  }

  handOver(contact, why, reply) {
    this.update(contact.phone, { step: 'person', unclear: 0 });
    this.note(contact.phone, 'urgent', `Passed to staff: ${why}`);
    return reply;
  }

  openSlots(count = 3) {
    const { timeZone, windows, workdays } = this.business;
    const today = local(this.now(), timeZone);
    const found = [];
    for (let day = 0; day < 21; day++) {
      for (const hour of windows) {
        const at = fromLocal(today.y, today.m, today.d + day, hour, 0, timeZone);
        const free = at >= this.now() + NOTICE && workdays.includes(local(at, timeZone).weekday)
          && !this.get('SELECT 1 FROM visits WHERE slot_at = ?', at);
        if (free) found.push(at);
        if (found.length === count) return found;
      }
    }
    return found;
  }

  offer(contact, lead) {
    const slots = this.openSlots();
    if (!slots.length) {
      return this.handOver(contact, 'no free times', `${lead}Someone from the team will call you to find a time.`);
    }
    this.update(contact.phone, { step: 'slot', offered: JSON.stringify(slots), unclear: 0 });
    return `${lead}We can come:\n${slots.map((at, i) => `${i + 1}) ${this.slotLabel(at)}`).join('\n')}\nReply with a number.`;
  }

  /** Returns the confirmation text, or null when the time is taken or too close. */
  book({ phone, need, urgent }, slot) {
    if (slot < this.now() + NOTICE) return null;
    const won = this.run('INSERT OR IGNORE INTO visits (slot_at, phone, need, urgent) VALUES (?, ?, ?, ?)',
      slot, phone, need, urgent).changes;
    if (!won) return null;
    this.update(phone, { step: 'booked', offered: null, unclear: 0 });
    this.cancel(phone, 'visit booked', ['quote']);
    this.note(phone, 'booked', `Visit booked: ${this.slotLabel(slot)}`);
    const remindAt = [slot - DAY, slot - 2 * HOUR].find((at) => at > this.now());
    if (remindAt) {
      this.queue(phone, 'reminder',
        `Reminder from ${this.business.name}: your visit is ${this.slotLabel(slot)}. Reply here if you need to change it.`, remindAt);
    }
    return `You're booked for ${this.slotLabel(slot)}. We'll send a reminder before we come.`;
  }

  /** Returns false when the customer has opted out, so nothing was scheduled. */
  quoteSent({ phone, name, job, amount }) {
    const contact = this.contact(phone);
    this.update(phone, { name, need: job, urgent: 0, step: 'quote', unclear: 0 });
    this.note(phone, 'info', `Quote sent: ${job}, ${amount}`);
    if (contact.opted_out) return false;
    this.cancel(phone, 'newer quote sent', ['quote']);
    const followUps = [
      [1, `Hi ${name}, it's ${this.business.name}. Did you get our quote for the ${job} (${amount})? Reply YES to pick a time, or STOP to opt out.`],
      [3, `Hi ${name}, would you like us to hold a time for the ${job}? Reply YES and we'll send some.`],
      [7, `Hi ${name}, last note from us about the ${job}. Reply YES to book. If not, we won't text again.`],
    ];
    for (const [days, body] of followUps) this.queue(phone, 'quote', body, this.now() + days * DAY);
    return true;
  }

  /** Everything the owner's screen shows, plus one customer's conversation. */
  board(phone) {
    const when = (at) => `${this.dayLabel(at)}, ${this.timeLabel(at)}`;
    return {
      clock: { day: this.dayLabel(this.now()), time: this.timeLabel(this.now()) },
      thread: phone ? this.all(`
        SELECT 'call' AS side, text AS body, at, 0 AS turn, id FROM events WHERE phone = ? AND type = 'call'
        UNION ALL SELECT 'in', body, at, 1, rowid FROM inbox WHERE phone = ?
        UNION ALL SELECT 'out', body, sent_at, 2, id FROM texts WHERE phone = ? AND status = 'sent'
        ORDER BY at, turn, id`, phone, phone, phone) : [],
      events: this.all('SELECT * FROM events ORDER BY id DESC LIMIT 8')
        .map((e) => ({ ...e, who: e.phone === this.business.owner ? 'Owner' : showPhone(e.phone), time: this.timeLabel(e.at) })),
      scheduled: this.all(`SELECT * FROM texts WHERE kind IN ('quote', 'reminder') ORDER BY id DESC LIMIT 4`)
        .map((t) => ({ id: t.id, kind: t.kind, who: showPhone(t.phone), when: when(t.sent_at ?? t.run_at), status: t.status, reason: t.reason })),
      visits: this.all('SELECT * FROM visits ORDER BY slot_at')
        .map((v) => ({ ...v, who: showPhone(v.phone), when: this.slotLabel(v.slot_at) })),
    };
  }
}
