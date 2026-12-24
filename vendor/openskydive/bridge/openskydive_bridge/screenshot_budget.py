"""Keep desktop screenshots in a model request small without changing the driver's coordinate space."""

import asyncio
import base64
import io

from .failure import is_payload_too_large

# Compress captures from this point on. Only a real 413 justifies omitting them.
IMAGE_BUDGET = 768 * 1024
COMPACT_BUDGET = 192 * 1024
_JPEG = "data:image/jpeg;base64,"
_OMITTED = "[Earlier screenshot omitted to fit the request. Read the window again if needed.]"


def _field(message, key):
    return message.get(key) if isinstance(message, dict) else getattr(message, key, None)


def _captures(messages):
    """Newest batch first. DeepAgent puts a tool's pictures just after its tool reply."""
    for i in range(len(messages) - 1, -1, -1):
        role = _field(messages[i], "role")
        if role != "tool" and not (role == "user" and i and _field(messages[i - 1], "role") == "tool"):
            continue  # the user's own reference images stay as supplied
        content = _field(messages[i], "content")
        if not isinstance(content, list):
            continue
        urls = {}
        for j, block in enumerate(content):
            if not isinstance(block, dict) or block.get("type") != "image_url":
                continue
            image = block.get("image_url")
            url = image.get("url") if isinstance(image, dict) else image
            if isinstance(url, str) and url.startswith(("data:image/png;base64,", _JPEG)):
                urls[j] = url
        if urls:
            yield i, content, urls


def _image_bytes(messages):
    return sum(len(url) for _, _, urls in _captures(messages) for url in urls.values())


def _jpeg(url: str, target: int | None, compact: bool) -> str:
    """Re-encode the same pixels. Resizing would invalidate the coordinates the driver published."""
    try:
        from PIL import Image

        data = base64.b64decode(url.split(",", 1)[1], validate=True)
        with Image.open(io.BytesIO(data)) as image:
            if image.width * image.height > 2048 * 2048:
                return url
            if image.has_transparency_data:
                rgba = image.convert("RGBA")
                rgb = Image.new("RGB", rgba.size, "white")
                rgb.paste(rgba, mask=rgba.getchannel("A"))
            else:
                rgb = image.convert("RGB")
            # One pass for ordinary frames, more if a single capture needs to fit a target.
            qualities = (65, 45, 30) if compact else (85, 65, 45, 30)
            for quality in ((65,) if target is None else qualities):
                out = io.BytesIO()
                rgb.save(out, "JPEG", quality=quality, optimize=True)
                if target is None or len(_JPEG) + 4 * ((out.tell() + 2) // 3) <= target:
                    break
    except Exception:  # A missing codec or unreadable capture must not discard the current observation.
        return url
    smaller = _JPEG + base64.b64encode(out.getvalue()).decode("ascii")
    return smaller if len(smaller) < len(url) else url


async def _fit(messages, *, compact=False):
    """Copy only changed messages for this send. Keep the latest batch together, including split windows."""
    if not isinstance(messages, list):
        return messages
    result = messages
    # Decide in send order. Adding a new screen must not change the bytes of an earlier
    # one or move the provider's prompt-cache marker back to the first changed picture.
    captures = list(_captures(messages))
    total = 0
    for batch, (i, content, urls) in enumerate(reversed(captures)):
        cost = sum(map(len, urls.values()))
        total += cost
        if not compact and total <= IMAGE_BUDGET:
            continue
        blocks = content.copy()
        if not compact or batch == len(captures) - 1:
            target = COMPACT_BUDGET if compact else IMAGE_BUDGET
            for j, url in urls.items():
                share = target * len(url) // cost if compact or cost > target else None
                smaller = await asyncio.to_thread(_jpeg, url, share, compact)
                if smaller != url:
                    image = blocks[j]["image_url"]
                    if isinstance(image, dict):
                        smaller = {**image, "url": smaller}
                    blocks[j] = {**blocks[j], "image_url": smaller}
        else:
            for j, url in urls.items():
                if len(url) > len(_OMITTED):
                    blocks[j] = {"type": "text", "text": _OMITTED}
        if blocks == content:
            continue
        if result is messages:
            result = messages.copy()
        msg = messages[i]
        result[i] = ({**msg, "content": blocks} if isinstance(msg, dict)
                     else msg.model_copy(update={"content": blocks}))
    return result


class ScreenshotBudget:
    """Keep a smaller request format for this conversation once the gateway needs it."""

    def __init__(self):
        self._conversation = None
        self._compact = False

    def begin(self, conversation_id: str) -> None:
        if self._conversation != conversation_id:
            self._conversation = conversation_id
            self._compact = False

    async def _retry(self, error, original, sent):
        if self._compact or not is_payload_too_large(error):
            return None
        # Always encode from the original, so later requests keep the same pixels
        # as the accepted retry and do not accumulate JPEG artifacts.
        smaller = await _fit(original, compact=True)
        if smaller is original or _image_bytes(smaller) >= _image_bytes(sent):
            return None
        self._compact = True
        return smaller

    def install(self, model) -> None:
        """Wrap both openJiuwen client paths before provider formatting. Never replay a tool or a token."""
        client = model._client
        invoke, stream = client.invoke, client.stream

        async def bounded_invoke(messages, **kwargs):
            sent = await _fit(messages, compact=self._compact)
            try:
                return await invoke(messages=sent, **kwargs)
            except Exception as error:
                smaller = await self._retry(error, messages, sent)
                if smaller is None:
                    raise
            return await invoke(messages=smaller, **kwargs)

        async def bounded_stream(messages, **kwargs):
            sent = await _fit(messages, compact=self._compact)
            produced = False
            try:
                async for chunk in stream(messages=sent, **kwargs):
                    produced = True
                    yield chunk
                return
            except Exception as error:
                if produced:
                    raise
                smaller = await self._retry(error, messages, sent)
                if smaller is None:
                    raise
            async for chunk in stream(messages=smaller, **kwargs):
                yield chunk

        client.invoke = bounded_invoke
        client.stream = bounded_stream
