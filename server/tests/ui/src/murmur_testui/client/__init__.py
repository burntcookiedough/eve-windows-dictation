"""Client protocol layer - UI-independent, reusable.

MicrophoneCapture and GlobalHotkeyListener load on first use and need
sounddevice and pynput, which this package does not declare.
"""

from .connection import VoiceClient
from .types import (
    ClientEvent,
    ConnectedEvent,
    ReadyEvent,
    PartialEvent,
    FinalEvent,
    ClosingEvent,
    ErrorEvent,
)

__all__ = [
    "VoiceClient",
    "MicrophoneCapture",
    "GlobalHotkeyListener",
    "ClientEvent",
    "ConnectedEvent",
    "ReadyEvent",
    "PartialEvent",
    "FinalEvent",
    "ClosingEvent",
    "ErrorEvent",
]


def __getattr__(name: str) -> object:
    if name == "MicrophoneCapture":
        from .audio import MicrophoneCapture

        return MicrophoneCapture
    if name == "GlobalHotkeyListener":
        from .global_hotkey import GlobalHotkeyListener

        return GlobalHotkeyListener
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
