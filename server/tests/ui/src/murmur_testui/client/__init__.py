"""Client protocol layer - UI-independent, reusable."""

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
    "ClientEvent",
    "ConnectedEvent",
    "ReadyEvent",
    "PartialEvent",
    "FinalEvent",
    "ClosingEvent",
    "ErrorEvent",
]
