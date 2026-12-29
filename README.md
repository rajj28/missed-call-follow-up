# Missed-call text-back, booking and quote follow-up

For businesses that visit their customers, such as heating, plumbing and electrical companies. When nobody picks up a call, the caller gets a text, and the conversation carries on until a visit is booked. Quotes that get no answer are followed up automatically.

![A missed call turns into a text conversation and a booked visit](demo.gif)

[Watch the video](https://github.com/user-attachments/assets/22dc6b3d-fb4b-41e3-8555-d52a464a7b04) (56 seconds). It uses test numbers and a made-up business.

## What it does

- **Missed call:** the caller gets a text straight away. It asks what they need, checks their ZIP code and offers three times.
- **Booking:** they reply with a number and the visit is booked. Two customers can't get the same time.
- **Reminder:** one text the day before the visit, or two hours before if it's sooner than that.
- **Quote follow-up:** a text after 1, 3 and 7 days. A reply or a booking stops the rest.
- **Opt-out:** after STOP, the customer gets no more texts, even if they call again.
- **Handing over to staff:** unclear replies, ZIP codes outside the area and anything it can't answer go to a person. For urgent messages such as "no heat", the owner gets a text too.

## Run the demo

You need Node 22.13 or newer. There's nothing to install, and you don't need a Twilio account: the demo sends its texts to a local stand-in.

```
git clone https://github.com/rajj28/missed-call-follow-up
cd missed-call-follow-up
node demo.mjs
```

Open http://127.0.0.1:4310, press **Miss a call** and answer as the customer. ZIP codes 30305 to 30309 are in the area. **Skip ahead** moves the clock to the next scheduled text.

Run the tests with `npm test`.

## How it stays reliable

- Every outgoing text is a database row marked waiting, sending, sent, stopped or failed. A reply, a booking or STOP changes the waiting rows, so a cancelled text can't go out later.
- If Twilio delivers the same message twice, it's handled once.
- A text that fails is tried three times, five minutes apart. Then it's flagged for a person to call.
- Follow-ups and reminders only go out between 8 AM and 8 PM, business time.
- Requests without a valid Twilio signature are refused.

## Use it with a real Twilio number

So far it has only run against the stand-in, so start with a test call and a test text to your own phone.

1. Set these environment variables:

   | Variable | Value |
   |---|---|
   | `TWILIO_SID`, `TWILIO_TOKEN` | From your Twilio console |
   | `TWILIO_FROM` | Your Twilio number, such as `+14045550111` |
   | `PUBLIC_URL` | The https address Twilio can reach, with no slash at the end |
   | `QUOTES_KEY` | A long random key for sending quotes in |
   | `DB_FILE` | Where to keep the database, such as `texts.db` |
   | `BUSINESS_JSON` | Name, owner's phone, time zone, ZIP codes and visit times, as JSON. `demo.mjs` has an example. |

2. Run `node server.mjs`.
3. In Twilio, point the number's voice webhook to `PUBLIC_URL/twilio/call` and its messaging webhook to `PUBLIC_URL/twilio/sms`.
4. When a quote goes out, send it here to start the follow-ups:

   ```
   curl -X POST "$PUBLIC_URL/quotes" -H "Authorization: Bearer $QUOTES_KEY" \
     -d '{"phone": "+14045550157", "name": "Sam", "job": "water heater", "amount": "$1,850"}'
   ```

Before real customers use it:

- **Registration:** US local numbers need A2P 10DLC registration before they can send business texts.
- **Voicemail:** if the owner's own voicemail picks up, Twilio counts the call as answered and no text goes out. Turn voicemail off on that line.
- **Calendar:** visits are kept in its own database. Connect the business's calendar or job software so both show the same times.

## Files

| File | What's in it |
|---|---|
| `engine.mjs` | The conversation, booking and follow-up rules, and the database |
| `server.mjs` | Twilio webhooks, sending texts, and the endpoint for quotes |
| `demo.mjs`, `board.html` | The local demo |
| `test.mjs` | The tests |
| `record.py` | Records the video. Needs Python, Playwright and ffmpeg. |

Built by [Ruturaj Sonkamble](https://ruturaj.is-a.dev), full stack and AI developer.
