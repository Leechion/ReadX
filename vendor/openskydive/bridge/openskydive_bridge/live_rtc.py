"""Optional WebRTC tracks. Only 20 ms frames supplied by the app and authorized JPEGs enter the peer."""
import asyncio
import time
from fractions import Fraction
from io import BytesIO

from .voice_screen import MAX_BYTES


def create_tracks(*, video):
    """Load optional WebRTC libraries only when opening a preview, never during the runtime check."""
    from aiortc import MediaStreamTrack
    from aiortc.mediastreams import MediaStreamError
    from av import AudioFrame, VideoFrame
    from PIL import Image

    class Microphone(MediaStreamTrack):
        kind = "audio"

        def __init__(self):
            super().__init__()
            self.frames = asyncio.Queue(maxsize=25)
            self.samples = 0

        def push(self, pcm):
            if len(pcm) != 640:
                raise ValueError("Expected 20 ms of mono PCM16 at 16 kHz")
            self.frames.put_nowait(pcm)  # fail closed on backlog instead of splicing different utterances

        async def recv(self):
            pcm = await self.frames.get()
            if self.readyState != "live" or pcm is None:
                raise MediaStreamError
            frame = AudioFrame(format="s16", layout="mono", samples=320)
            frame.planes[0].update(pcm)
            frame.sample_rate = 16000
            frame.pts = self.samples
            frame.time_base = Fraction(1, 16000)
            self.samples += frame.samples
            return frame

        def stop(self):
            super().stop()
            while not self.frames.empty():
                self.frames.get_nowait()
            self.frames.put_nowait(None)


    class Screen(MediaStreamTrack):
        kind = "video"

        def __init__(self):
            super().__init__()
            self.latest = None
            self.changed = asyncio.Event()
            self.origin = time.monotonic()

        def push(self, jpeg, permitted):
            if jpeg and len(jpeg) <= MAX_BYTES:
                self.latest = jpeg, permitted
                self.changed.set()

        async def recv(self):
            while self.readyState == "live":
                await self.changed.wait()
                self.changed.clear()
                item, self.latest = self.latest, None
                if item is None:
                    continue
                jpeg, permitted = item
                if not permitted():
                    continue
                with Image.open(BytesIO(jpeg)) as image:
                    # VP8 and H.264 need even dimensions.
                    image = image.convert("RGB")
                    width, height = image.size
                    if width < 2 or height < 2:
                        continue
                    frame = VideoFrame.from_image(image.crop((0, 0, width & ~1, height & ~1)))
                frame.pts = int((time.monotonic() - self.origin) * 90000)
                frame.time_base = Fraction(1, 90000)
                return frame
            raise MediaStreamError

        def stop(self):
            super().stop()
            self.latest = None
            self.changed.set()

    return Microphone(), Screen() if video else None
