// HTTP side: Twilio's webhooks in, Twilio's text API out, and one endpoint for new quotes.
import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Engine } from './engine.mjs';

/** Twilio's request signature: HMAC-SHA1 over the full URL and the sorted form fields. */
export const sign = (token, url, params) => createHmac('sha1', token)
  .update(url + Object.keys(params).sort().map((key) => key + params[key]).join(''))
  .digest('base64');

const same = (a, b) => {
  const [x, y] = [Buffer.from(a ?? ''), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

export const twilioSender = ({ base = 'https://api.twilio.com', sid, token, from }) => async (to, body) => {
  const res = await fetch(`${base}/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: { authorization: `Basic ${btoa(`${sid}:${token}`)}` },
    body: new URLSearchParams({ To: to, From: from, Body: body }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Twilio answered ${res.status}`);
};

const readBody = async (req) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 20_000) throw Object.assign(new Error('Request too large'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
};

const parseQuote = (body) => {
  try {
    const { phone, name, job, amount } = JSON.parse(body);
    const filled = [name, job, amount].every((value) => typeof value === 'string' && value.trim());
    return filled && /^\+\d{10,15}$/.test(phone) ? { phone, name, job, amount } : null;
  } catch {
    return null;
  }
};

export function createApp({ business, twilio, publicUrl, apiKey, file, now, send = twilioSender(twilio) }) {
  const engine = new Engine({ file, business, send, now });

  const fromTwilio = (handle) => async (req, body) => {
    const params = Object.fromEntries(new URLSearchParams(body));
    if (!same(req.headers['x-twilio-signature'], sign(twilio.token, publicUrl + req.url, params))) {
      return { status: 403, body: 'Bad signature' };
    }
    return { type: 'text/xml', body: `<Response>${(await handle(params)) ?? ''}</Response>` };
  };

  const routes = {
    'POST /twilio/call': fromTwilio(() =>
      `<Dial timeout="20" action="${publicUrl}/twilio/after-dial"><Number>${business.owner}</Number></Dial>`),
    'POST /twilio/after-dial': fromTwilio(async ({ From, DialCallStatus }) => {
      if (['completed', 'answered'].includes(DialCallStatus)) return '';
      const texted = await engine.missedCall(From);
      return texted ? '<Say>Sorry we missed you. We are sending you a text now.</Say>' : '';
    }),
    'POST /twilio/sms': fromTwilio(({ From, Body, MessageSid }) => engine.incoming(From, Body ?? '', MessageSid)),
    'POST /quotes': (req, body) => {
      if (!same(req.headers.authorization, `Bearer ${apiKey}`)) return { status: 401, body: 'Wrong key' };
      const quote = parseQuote(body);
      if (!quote) return { status: 400, body: 'Needs phone (+1...), name, job and amount' };
      const scheduled = engine.quoteSent(quote);
      return { status: 201, body: scheduled ? 'Follow-ups scheduled' : 'Saved. This customer opted out, so no texts will go out' };
    },
  };

  const server = createServer(async (req, res) => {
    let out;
    try {
      const route = routes[`${req.method} ${req.url.split('?')[0]}`];
      out = route ? await route(req, await readBody(req)) : { status: 404, body: 'Not found' };
    } catch (error) {
      console.error(error);
      out = { status: error.status ?? 500, body: 'Something went wrong' };
    }
    res.writeHead(out.status ?? 200, { 'content-type': out.type ?? 'text/plain' }).end(out.body);
  });

  return { server, engine, routes };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const need = (name) => process.env[name] ?? (() => { throw new Error(`Set ${name} first`); })();
  const { server, engine } = createApp({
    business: JSON.parse(need('BUSINESS_JSON')),
    twilio: { sid: need('TWILIO_SID'), token: need('TWILIO_TOKEN'), from: need('TWILIO_FROM') },
    publicUrl: need('PUBLIC_URL'),
    apiKey: need('QUOTES_KEY'),
    file: need('DB_FILE'),
  });
  const port = Number(process.env.PORT ?? 4310);
  server.listen(port, () => console.log(`Listening on ${port}`));
  setInterval(() => engine.tick().catch(console.error), 15_000);
}
