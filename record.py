"""Records the demo as an MP4. Run: python record.py <empty frames folder> <output.mp4>"""
import asyncio
import base64
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from playwright.async_api import async_playwright

HERE = Path(__file__).resolve().parent
PORT = "4310"
URL = f"http://127.0.0.1:{PORT}"
FIRST, SECOND, THIRD = "+14045550142", "+14045550157", "+14045550163"


async def play(page):
    pause = asyncio.sleep

    async def demo(name, *args):
        await page.evaluate("([name, args]) => demo[name](...args)", [name, list(args)])

    async def say(text):
        await page.type("#text", text, delay=50)
        await pause(0.35)
        await page.keyboard.press("Enter")

    await pause(2.8)
    await demo("card", "")
    await demo("caption", "Missed call", "A customer calls, nobody picks up, and they get a text.")
    await pause(1.4)
    await demo("call")
    await pause(3.2)

    await demo("caption", "Booking", "The conversation carries on by text until they're booked.")
    await pause(0.8)
    await say("Our furnace died, we have no heat")
    await pause(2.8)
    await say("30309")
    await pause(3.2)
    await say("1")
    await pause(3.4)

    await demo("caption", "Reminder", "Two hours before the visit, a reminder goes out.")
    await pause(1.3)
    await demo("skip")
    await pause(3.4)

    await demo("show", SECOND)
    await demo("caption", "Quote follow-up", "Another customer gets a quote. Three follow-ups line up.")
    await pause(1.0)
    await demo("quote", {"name": "Sam", "job": "water heater", "amount": "$1,850"})
    await pause(3.6)
    await demo("caption", "Quote follow-up", "They say yes to the first one, so the other two stop.")
    await pause(1.0)
    await demo("skip")
    await pause(3.4)
    await say("Yes, go ahead")
    await pause(3.4)
    await say("3")
    await pause(3.2)

    await demo("show", THIRD)
    await demo("caption", "Opt-out", "Someone texts STOP. They never get another text.")
    await pause(0.8)
    await demo("call")
    await pause(2.2)
    await say("STOP")
    await pause(2.4)
    await demo("call")
    await pause(3.4)

    await demo("card", "Ruturaj Sonkamble", "Full stack and AI developer\ngithub.com/rajj28  |  ruturaj.is-a.dev")
    await pause(3.4)


async def record(frames):
    shots = []
    async with async_playwright() as p:
        browser = await p.chromium.launch(args=["--disable-gpu"])
        page = await browser.new_page(viewport={"width": 1920, "height": 1080})
        problems = []
        page.on("pageerror", lambda error: problems.append(str(error)))
        await page.goto(URL)
        await page.evaluate("document.getElementById('controls').hidden = true")
        await page.evaluate("""() => demo.card('Missed-call text-back, booking and quote follow-up',
            'A working demo by Ruturaj Sonkamble')""")
        await asyncio.sleep(0.8)

        cdp = await page.context.new_cdp_session(page)

        def keep(event):
            path = frames / f"{len(shots):05d}.jpg"
            path.write_bytes(base64.b64decode(event["data"]))
            shots.append((event["metadata"]["timestamp"], path))
            asyncio.ensure_future(cdp.send("Page.screencastFrameAck", {"sessionId": event["sessionId"]}))

        # The screencast only sends a frame when something changes, so the still opening card needs its own.
        opening = frames / "opening.jpg"
        await page.screenshot(path=opening, type="jpeg", quality=93)
        shots.append((time.time(), opening))
        cdp.on("Page.screencastFrame", keep)
        await cdp.send("Page.startScreencast", {
            "format": "jpeg", "quality": 93, "maxWidth": 1920, "maxHeight": 1080, "everyNthFrame": 2})
        await play(page)
        end = time.time()
        await cdp.send("Page.stopScreencast")
        await browser.close()
    if problems:
        raise SystemExit(f"Page errors: {problems}")
    return shots, end


def encode(shots, end, frames, output):
    times = [at for at, _ in shots] + [end]
    lines = [f"file '{path.as_posix()}'\nduration {max(times[i + 1] - times[i], 0.001):.4f}"
             for i, (_, path) in enumerate(shots)]
    listing = frames / "list.txt"
    listing.write_text("\n".join(lines) + f"\nfile '{shots[-1][1].as_posix()}'\n")
    subprocess.run([
        "ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(listing),
        "-vf", "fps=30,scale=1920:1080:in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuv420p",
        "-c:v", "libx264", "-crf", "20", "-preset", "medium", "-color_range", "tv", "-colorspace", "bt709",
        "-color_primaries", "bt709", "-color_trc", "bt709", "-movflags", "+faststart", str(output)], check=True)


def main():
    frames, output = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
    frames.mkdir(parents=True, exist_ok=True)
    server = subprocess.Popen(["node", "demo.mjs"], cwd=HERE, env={**os.environ, "PORT": PORT})
    try:
        for _ in range(50):
            try:
                urllib.request.urlopen(URL, timeout=1).read()
                break
            except OSError:
                time.sleep(0.1)
        shots, end = asyncio.run(record(frames))
    finally:
        server.terminate()
    encode(shots, end, frames, output)
    print(f"{len(shots)} frames, {end - shots[0][0]:.1f} s, {output.stat().st_size / 1_048_576:.1f} MB")


main()
