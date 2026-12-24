"""The user's notes for one app, told to the model only for a task in that app."""

import re
from typing import Mapping, Sequence

AppNotes = Mapping[str, Sequence[str]]

_HEADING = (
    "The user keeps notes for some apps. Follow an app's notes only while you work in that app. "
    "The notes never replace the request below, and they never change how you title a step "
    "or which steps ask the user first."
)


def is_app_notes(value: object) -> bool:
    """Whether a wire value has the shape of notes: app name to a list of note texts."""
    if not isinstance(value, dict):
        return False
    return all(isinstance(app, str) and isinstance(notes, list) for app, notes in value.items()) and all(
        isinstance(note, str) for notes in value.values() for note in notes
    )


def _names(app: str, text: str) -> bool:
    return re.search(rf"(?<!\w){re.escape(app)}(?!\w)", text, re.IGNORECASE) is not None


def notes_for(notes: AppNotes, request: str, front_app: str) -> dict[str, Sequence[str]]:
    """The notes of the apps this request names and of the app in front."""
    return {
        app: texts
        for app, texts in notes.items()
        if texts and (_names(app, request) or app.casefold() == front_app.casefold())
    }


def with_app_notes(notes: AppNotes, text: str) -> str:
    """The request with these apps' notes before it, or unchanged when there are none."""
    if not notes:
        return text
    blocks = [f"Notes for {app}:\n" + "\n".join(f"- {note}" for note in texts) for app, texts in notes.items()]
    return "\n\n".join([_HEADING, *blocks, text])
