// Local demo of server.mjs: test customers, a clock that can skip ahead, and a stand-in for Twilio's text API.
// Run: node demo.mjs, then open http://127.0.0.1:4310
import { readFile } from 'node:fs/promises';
import { fromLocal } from './engine.mjs';
import { createApp, sign } from './server.mjs';

const port = Number(process.env.PORT ?? 4310);
const url = `http://127.0.0.1:${port}`;
const business = {
  name: 'Sample Heating & Air',
  owner: '+14045550100',
  timeZone: 'America/New_York',
  zips: ['30305', '30306', '30307', '30308', '30309'],
  windows: [9, 13, 15],
  workdays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
  textFrom: 8,
  textUntil: 20,
};
const twilio = { base: `${url}/standin`, sid: 'ACdemo', token: 'demo-token', from: '+14045550111' };
const apiKey = 'demo-key';

let offset = fromLocal(2027, 1, 4, 9, 40, business.timeZone) - Date.now();
let count = 0;

const { server, engine, routes } = createApp({
  business, twilio, apiKey, publicUrl: url, now: () => Date.now() + offset,
});

const json = (value, status = 200) => ({ status, type: 'application/json', body: JSON.stringify(value) });

/** Calls our own webhook the way Twilio would, signature included. */
const asTwilio = async (path, params) => {
  const res = await fetch(url + path, {
    method: 'POST',
    headers: { 'x-twilio-signature': sign(twilio.token, url + path, params) },
    body: new URLSearchParams(params),
  });
  return { status: res.status, body: '' };
};

routes['GET /'] = async () => ({
  type: 'text/html; charset=utf-8',
  body: await readFile(new URL('./board.html', import.meta.url)),
});
routes['GET /state'] = (req) => json(engine.board(new URL(req.url, url).searchParams.get('phone')));
routes['POST /customer'] = (_, body) => {
  const { phone, text } = JSON.parse(body);
  return text
    ? asTwilio('/twilio/sms', { From: phone, Body: text, MessageSid: `SMin${++count}` })
    : asTwilio('/twilio/after-dial', { From: phone, DialCallStatus: 'no-answer' });
};
routes['POST /quote'] = async (_, body) => {
  const res = await fetch(`${url}/quotes`, { method: 'POST', headers: { authorization: `Bearer ${apiKey}` }, body });
  return { status: res.status, body: await res.text() };
};
routes['POST /skip'] = async () => {
  const { at } = engine.get(`SELECT MIN(run_at) AS at FROM texts WHERE status = 'waiting'`);
  if (at) offset = at - Date.now();
  await engine.tick();
  return json({ skipped: Boolean(at) });
};
routes[`POST /standin/2010-04-01/Accounts/${twilio.sid}/Messages.json`] = () => json({ sid: `SMout${++count}` }, 201);

server.listen(port, '127.0.0.1', () => console.log(`Demo on ${url}`));
setInterval(() => engine.tick().catch(console.error), 500);
