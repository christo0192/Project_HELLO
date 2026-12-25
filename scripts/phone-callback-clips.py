"""Writes the six call-back clips in Christy's production phone voice. Prints no key and no text."""
import asyncio, audioop, os, sys, wave
sys.path.insert(0, "/app")
import aiohttp
from livekit.plugins import sarvam
import phone
from phone_tts import build_phone_tts, v4_pace_setting

CLIPS = {
    "greet_open": ("cb-greet-open-v1.wav", "Hello! This is Christy, from the hiring team at Interview Kickstart. You may have missed our call about a job opportunity. For a call back now, press 1. To stop calls from us, press 9."),
    "greet_closed": ("cb-greet-closed-v1.wav", "Hello! This is Christy, from the hiring team at Interview Kickstart. Our calling hours are 9 AM to 9 PM, India time. To stop calls from us, press 9."),
    "press1": ("cb-press1-v1.wav", "Thank you. If a call back is possible right now, you will get a call from us within a couple of minutes. Please keep your phone nearby."),
    "confirm9": ("cb-confirm9-v1.wav", "You pressed 9. To confirm that you do not want any more calls from us, press 9 again. To cancel, press any other key."),
    "optout_done": ("cb-optout-done-v1.wav", "Thank you. Your request is noted. You will not get any more calls from us on this number. Goodbye."),
    "goodbye": ("cb-goodbye-v1.wav", "Thank you for calling. Goodbye."),
}
OUT = "/tmp/phone-callback"

async def main() -> int:
    if not os.environ.get("SARVAM_API_KEY"):
        print("sarvam_key_present=false")
        return 2
    os.makedirs(OUT, exist_ok=True)
    v4 = phone.phone_bulbul_v4_enabled()
    async with aiohttp.ClientSession() as http:
        tts = build_phone_tts(
            sarvam, enabled=v4,
            model=os.getenv("SARVAM_TTS_MODEL", "bulbul:v3"),
            speaker=os.getenv("SARVAM_TTS_VOICE", "simran"),
            pace=phone.phone_tts_pace(), temperature=1.0,
            http_session=http,
            **({"v4_pace": v4_pace_setting()} if v4 else {}))
        print("profile=" + str(getattr(tts, "phone_tts_profile", "legacy")))
        for _key, (name, text) in CLIPS.items():
            pcm = bytearray()
            rate = None
            async for ev in tts.synthesize(text):
                pcm += bytes(ev.frame.data)
                rate = ev.frame.sample_rate
            out, _ = audioop.ratecv(bytes(pcm), 2, 1, rate, 16000, None)
            with wave.open(os.path.join(OUT, name), "wb") as w:
                w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000); w.writeframes(out)
            print(f"{name} seconds={len(out) / 32000:.1f}")
    return 0

sys.exit(asyncio.run(main()))
