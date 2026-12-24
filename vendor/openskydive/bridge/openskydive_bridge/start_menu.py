"""The names of the apps installed on Windows, as the Start menu's folder of apps (shell:AppsFolder) shows them.

The Windows driver lists only apps with an open window; it opens a closed one by the name in this folder, and says no
more than "no match" for any other name. The bridge reads the names here itself and not through the driver, because the
driver writes the result of each of its queries to its log (docs/privacy.md). Only the display name is read: no path,
no id. Nothing is written and nothing is opened.
"""

from __future__ import annotations

import logging
import queue
import sys
import threading
from typing import Iterator

_LOG = logging.getLogger(__name__)

_APPS_FOLDER = "1e87508d-89c2-42f0-8a7e-645a0f50ca58"  # FOLDERID_AppsFolder
_SHELL_ITEM = "43826d1e-e718-42ee-bc55-a1e261c37bfe"  # IID_IShellItem
_ENUM_ITEMS = "94f60519-2850-4924-aa5a-d15e84868039"  # BHID_EnumItems
_ENUM_SHELL_ITEMS = "70629033-e363-4a28-a567-0db78006e6d7"  # IID_IEnumShellItems
_RELEASE, _BIND_TO_HANDLER, _NEXT, _GET_DISPLAY_NAME = 2, 3, 3, 5  # places in the interfaces' method tables
_NORMAL_DISPLAY = 0  # SIGDN_NORMALDISPLAY
_APARTMENT_THREADED = 2

_reading: threading.Thread | None = None  # a read that did not end in time


def names(timeout_s: float) -> list[str] | None:
    """Each installed app's name, once, in the folder's order; None when it is not Windows, or the read failed or did not
    end in ``timeout_s`` (a part of the list is not given as the list). One read at a time: while one that did not end
    is still there, None."""
    global _reading
    if _reading is not None and _reading.is_alive():
        return None
    answer: "queue.Queue[list[str] | None]" = queue.Queue(1)
    stop = threading.Event()

    def read() -> None:
        found: dict[str, None] = {}
        try:
            for name in _read(stop):
                if stop.is_set():
                    break
                if name and name.strip():
                    found[name.strip()] = None
        except Exception as error:  # noqa: BLE001 - without the names the model is told what it was told before
            _LOG.info("Reading the installed apps failed: %s", type(error).__name__)
            answer.put(None)
            return
        answer.put(list(found))

    _reading = threading.Thread(target=read, name="start-menu", daemon=True)  # a hung shell never holds up the exit
    _reading.start()
    try:
        return answer.get(timeout=timeout_s)
    except queue.Empty:
        stop.set()
        return None


def _read(stop: threading.Event) -> Iterator[str | None]:
    if sys.platform != "win32":
        raise OSError("no Start menu")
    import ctypes
    import uuid
    from ctypes import wintypes

    def guid(text: str):
        return ctypes.create_string_buffer(uuid.UUID(text).bytes_le, 16)

    def method(item, place: int, *kinds):
        table = ctypes.cast(item, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
        return ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, *kinds)(table[place])

    def checked(result: int) -> None:
        if result < 0:
            raise OSError(result & 0xFFFFFFFF)

    out = ctypes.POINTER(ctypes.c_void_p)
    ole32, shell32 = ctypes.WinDLL("ole32"), ctypes.WinDLL("shell32")
    ole32.CoInitializeEx.argtypes, ole32.CoInitializeEx.restype = [ctypes.c_void_p, wintypes.DWORD], ctypes.c_long
    ole32.CoUninitialize.argtypes, ole32.CoUninitialize.restype = [], None
    ole32.CoTaskMemFree.argtypes, ole32.CoTaskMemFree.restype = [ctypes.c_void_p], None
    shell32.SHGetKnownFolderItem.argtypes = [ctypes.c_void_p, ctypes.c_int, wintypes.HANDLE, ctypes.c_void_p, out]
    shell32.SHGetKnownFolderItem.restype = ctypes.c_long

    checked(ole32.CoInitializeEx(None, _APARTMENT_THREADED))
    held = []
    try:
        folder = ctypes.c_void_p()
        checked(shell32.SHGetKnownFolderItem(guid(_APPS_FOLDER), 0, None, guid(_SHELL_ITEM), ctypes.byref(folder)))
        held.append(folder)
        items = ctypes.c_void_p()
        checked(method(folder, _BIND_TO_HANDLER, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, out)(
            folder, None, guid(_ENUM_ITEMS), guid(_ENUM_SHELL_ITEMS), ctypes.byref(items)))
        held.append(items)
        following = method(items, _NEXT, wintypes.ULONG, out, ctypes.POINTER(wintypes.ULONG))
        while not stop.is_set():
            item, fetched = ctypes.c_void_p(), wintypes.ULONG()
            checked(following(items, 1, ctypes.byref(item), ctypes.byref(fetched)))
            if not fetched.value:
                return
            try:
                text = ctypes.c_void_p()
                if method(item, _GET_DISPLAY_NAME, ctypes.c_int, out)(item, _NORMAL_DISPLAY, ctypes.byref(text)) < 0:
                    continue
                try:
                    name = ctypes.wstring_at(text.value)
                finally:
                    ole32.CoTaskMemFree(text)
            finally:
                method(item, _RELEASE)(item)
            yield name
    finally:
        for item in reversed(held):
            method(item, _RELEASE)(item)
        ole32.CoUninitialize()
