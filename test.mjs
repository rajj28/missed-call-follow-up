// Run: node --test test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, fromLocal } from './engine.mjs';
import { createApp, sign, twilioSender } from './server.mjs';

const HOUR = 3_600_000;
const ANA = '+14045550142';
const BEN = '+14045550157';
const PUBLIC = 'https://texts.example.com';
const business = {
  name: 'Sample Heating & Air', owner: '+14045550100', timeZone: 'America/New_York', zips: ['30309'],
  windows: [9, 13, 15], workdays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], textFrom: 8, textUntil: 20,
};
const quote = { phone: ANA, name: 'Ana', job: 'water heater', amount: '$1,850' };

/** The real server on a free port, with a clock we control and texts captured instead of sent. */
async function start(t, { failing = () => false } = {}) {
  const clock = { at: fromLocal(2027, 1, 4, 9, 40, business.timeZone) };
  const sent = [];
  const { server, engine } = createApp({
    business, twilio: { sid: 'AC1', token: 'secret' }, publicUrl: PUBLIC, apiKey: 'key', now: () => clock.at,
    send: async (to, body) => {
      if (failing()) throw new Error('down');
      sent.push({ to, body });
    },
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  let n = 0;
  const hook = (path, params, signature = sign('secret', PUBLIC + path, params)) => fetch(base + path, {
    method: 'POST', headers: { 'x-twilio-signature': signature }, body: new URLSearchParams(params),
  });
  return {
    engine, sent, clock, base, hook,
    miss: (From) => hook('/twilio/after-dial', { From, DialCallStatus: 'no-answer' }),
    text: (From, Body, MessageSid = `SM${++n}`) => hook('/twilio/sms', { From, Body, MessageSid }),
    to: (phone) => sent.filter((m) => m.to === phone).map((m) => m.body),
    later: async (ms) => { clock.at += ms; await engine.tick(); },
  };
}

test('a missed call gets one text, even if they ring twice', async (t) => {
  const app = await start(t);
  await app.miss(ANA);
  await app.miss(ANA);
  assert.equal(app.to(ANA).length, 1);
  assert.match(app.to(ANA)[0], /Sorry we missed your call/);
});

test('an answered call gets no text', async (t) => {
  const app = await start(t);
  await app.hook('/twilio/after-dial', { From: ANA, DialCallStatus: 'completed' });
  assert.equal(app.sent.length, 0);
});

test('a request with a wrong signature is refused', async (t) => {
  const app = await start(t);
  const res = await app.hook('/twilio/after-dial', { From: ANA, DialCallStatus: 'no-answer' }, 'forged');
  assert.equal(res.status, 403);
  assert.equal(app.sent.length, 0);
});

test('the same message delivered twice is handled once', async (t) => {
  const app = await start(t);
  await app.miss(ANA);
  await app.text(ANA, 'AC is making a noise', 'SM-same');
  await app.text(ANA, 'AC is making a noise', 'SM-same');
  assert.equal(app.to(ANA).length, 2);
});

test('the conversation ends in a booked visit and one reminder', async (t) => {
  const app = await start(t);
  await app.miss(ANA);
  await app.text(ANA, 'Furnace died, we have no heat');
  await app.text(ANA, '30309');
  assert.match(app.to(ANA).at(-1), /1\) Mon Jan 4, 1-3 PM\n2\) Mon Jan 4, 3-5 PM\n3\) Tue Jan 5, 9-11 AM/);
  await app.text(ANA, '3');
  assert.match(app.to(ANA).at(-1), /booked for Tue Jan 5, 9-11 AM/);
  assert.match(app.to(business.owner)[0], /Urgent lead \(404\) 555-0142/);

  const before = app.to(ANA).length;
  await app.later(20 * HOUR);
  await app.later(3 * HOUR);
  const reminders = app.to(ANA).slice(before);
  assert.equal(reminders.length, 1);
  assert.match(reminders[0], /^Reminder from Sample Heating & Air/);
});

test('two people cannot book the same time', async (t) => {
  const app = await start(t);
  for (const phone of [ANA, BEN]) {
    await app.miss(phone);
    await app.text(phone, 'Yearly service');
    await app.text(phone, '30309');
  }
  await app.text(ANA, '1');
  await app.text(BEN, '1');
  assert.match(app.to(ANA).at(-1), /booked for Mon Jan 4, 1-3 PM/);
  assert.match(app.to(BEN).at(-1), /no longer free/);
  assert.doesNotMatch(app.to(BEN).at(-1), /Mon Jan 4, 1-3 PM/);
});

test('an offered time that has passed cannot be booked', async (t) => {
  const app = await start(t);
  await app.miss(ANA);
  await app.text(ANA, 'Yearly service');
  await app.text(ANA, '30309');
  await app.later(5 * HOUR);
  await app.text(ANA, '1');
  assert.match(app.to(ANA).at(-1), /no longer free.*1\) Tue Jan 5, 9-11 AM/s);
  assert.equal(app.engine.all('SELECT * FROM visits').length, 0);
});

test('with no free times, a person takes over', async (t) => {
  const app = await start(t);
  app.engine.openSlots = () => [];
  await app.miss(ANA);
  await app.text(ANA, 'Yearly service');
  await app.text(ANA, '30309');
  assert.equal(app.to(ANA).at(-1), 'Thanks. Someone from the team will call you to find a time.');
});

test('a reply stops the remaining quote follow-ups', async (t) => {
  const app = await start(t);
  app.engine.quoteSent(quote);
  await app.later(24 * HOUR);
  assert.equal(app.to(ANA).length, 1);
  await app.text(ANA, 'Yes, go ahead');
  assert.match(app.to(ANA).at(-1), /^Great\. We can come:/);
  await app.later(10 * 24 * HOUR);
  assert.equal(app.to(ANA).length, 2);
});

test('"not sure yet" goes to a person instead of being booked', async (t) => {
  const app = await start(t);
  app.engine.quoteSent(quote);
  await app.text(ANA, 'Not sure yet');
  assert.match(app.to(ANA).at(-1), /Someone from the team/);
});

test('without a reply, the three follow-ups go out and then stop', async (t) => {
  const app = await start(t);
  app.engine.quoteSent(quote);
  for (let day = 0; day < 20; day++) await app.later(24 * HOUR);
  assert.equal(app.to(ANA).length, 3);
});

test('STOP blocks scheduled texts and later missed calls', async (t) => {
  const app = await start(t);
  app.engine.quoteSent(quote);
  await app.text(ANA, 'STOP');
  await app.miss(ANA);
  await app.later(10 * 24 * HOUR);
  assert.equal(app.to(ANA).length, 0);
});

test('an opt-out with a visit booked is flagged for a person', async (t) => {
  const app = await start(t);
  await app.miss(ANA);
  await app.text(ANA, 'Yearly service');
  await app.text(ANA, '30309');
  await app.text(ANA, '3');
  const before = app.to(ANA).length;
  await app.text(ANA, 'Cancel');
  await app.later(3 * 24 * HOUR);
  assert.equal(app.to(ANA).length, before);
  assert.ok(app.engine.board().events.some((e) => /Has a visit booked/.test(e.text)));
});

test('a quote for someone who opted out schedules nothing', async (t) => {
  const app = await start(t);
  await app.text(ANA, 'STOP');
  const res = await fetch(`${app.base}/quotes`, {
    method: 'POST', headers: { authorization: 'Bearer key' }, body: JSON.stringify(quote),
  });
  assert.match(await res.text(), /opted out/);
  await app.later(8 * 24 * HOUR);
  assert.equal(app.to(ANA).length, 0);
});

test('a text cut off by a restart is flagged, not sent again', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'texts-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const sent = [];
  const open = () => new Engine({ file: join(folder, 'texts.db'), business, send: async (to) => sent.push(to) });
  const first = open();
  first.queue(ANA, 'reply', 'Hello');
  first.run(`UPDATE texts SET status = 'sending'`);
  first.db.close();
  const second = open();
  await second.tick();
  assert.equal(sent.length, 0);
  assert.equal(second.get('SELECT status FROM texts').status, 'failed');
  assert.match(second.board().events[0].text, /Someone should check/);
  second.db.close();
});

test('scheduled texts wait until morning', async (t) => {
  const app = await start(t);
  app.clock.at = fromLocal(2027, 1, 4, 23, 15, business.timeZone);
  app.engine.quoteSent(quote);
  await app.later(24 * HOUR);
  assert.equal(app.to(ANA).length, 0);
  await app.later(9 * HOUR);
  assert.equal(app.to(ANA).length, 1);
});

test('a failed text is tried again and sent once', async (t) => {
  let down = true;
  const app = await start(t, { failing: () => down });
  await app.miss(ANA);
  assert.equal(app.sent.length, 0);
  down = false;
  await app.later(6 * 60_000);
  await app.later(6 * 60_000);
  assert.equal(app.to(ANA).length, 1);
});

test('a text that keeps failing is flagged for a person', async (t) => {
  const app = await start(t, { failing: () => true });
  await app.miss(ANA);
  for (let i = 0; i < 5; i++) await app.later(6 * 60_000);
  assert.equal(app.engine.get('SELECT status, tries FROM texts').status, 'failed');
  assert.equal(app.engine.get('SELECT status, tries FROM texts').tries, 3);
});

test('overlapping runs send a text once', async (t) => {
  const app = await start(t);
  app.engine.queue(ANA, 'reply', 'hello');
  await Promise.all([app.engine.tick(), app.engine.tick(), app.engine.tick()]);
  assert.equal(app.to(ANA).length, 1);
});

test('a gas smell gets the safety line first', async (t) => {
  const app = await start(t);
  await app.miss(ANA);
  await app.text(ANA, 'I can smell gas near the furnace');
  assert.match(app.to(ANA).at(-1), /^If you smell gas, leave the house and call 911 first/);
});

test('texts use plain characters only, so they are not billed as longer ones', async (t) => {
  const app = await start(t);
  app.engine.quoteSent({ ...quote, phone: BEN });
  await app.miss(ANA);
  for (const body of ['No heat', 'what?', '30309', '2']) await app.text(ANA, body);
  for (let day = 0; day < 8; day++) await app.later(24 * HOUR);
  assert.ok(app.sent.length >= 8);
  for (const { body } of app.sent) assert.match(body, /^[\n\x20-\x7e]+$/);
});

test('quotes need the key and complete details', async (t) => {
  const app = await start(t);
  const post = (key, body) => fetch(`${app.base}/quotes`, {
    method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body),
  });
  assert.equal((await post('wrong', quote)).status, 401);
  assert.equal((await post('key', { ...quote, phone: '404' })).status, 400);
  assert.equal((await post('key', quote)).status, 201);
});

test('texts are sent in the format Twilio expects', async (t) => {
  const seen = {};
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    Object.assign(seen, { url: req.url, auth: req.headers.authorization, form: Object.fromEntries(new URLSearchParams(body)) });
    res.writeHead(201).end('{}');
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  await twilioSender({ base: `http://127.0.0.1:${server.address().port}`, sid: 'AC1', token: 'secret', from: '+1999' })(ANA, 'Hi & bye');
  assert.equal(seen.url, '/2010-04-01/Accounts/AC1/Messages.json');
  assert.equal(seen.auth, `Basic ${btoa('AC1:secret')}`);
  assert.deepEqual(seen.form, { To: ANA, From: '+1999', Body: 'Hi & bye' });
});
