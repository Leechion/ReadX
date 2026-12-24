"""The languages a person can pick as "My language" in Settings, and how each one is named to each model.

The overlay's core adds the pick as ``language`` to a request and to the cloud voice switch, a tag from
``TAGS``; Automatic sends none, and every model then goes on guessing as before. A picked language is named:

* to the task model, in the preamble (``name``): "The request below is written in <name>: …";
* to each cloud voice's speech recognition, where its API takes a hint and it helped when measured (``prompt``
  for GPT Realtime, ``bcp47`` for Gemini Live). Qwen is not told: see ``live_qwen``.
"""

from dataclasses import dataclass


@dataclass(frozen=True)
class Language:
    name: str  # as the preamble names it to the task model
    bcp47: str  # with its region and script, as Gemini's ``languageCodes`` take it
    # How the speaker talks, written in the language and its script, for GPT Realtime's transcription prompt. It
    # describes the speaker and orders nothing: told the ISO code, or "write it down in Simplified Chinese", the
    # transcription translated English speech into Chinese ("click it" -> "点击它", about a third of the time).
    prompt: str


LANGUAGES: dict[str, Language] = {
    "en": Language("English", "en-US", "The speaker mostly talks in English."),
    "zh-CN": Language("Simplified Chinese", "cmn-Hans-CN", "说话人主要讲普通话，有时夹杂英文。"),
    "ja": Language("Japanese", "ja-JP", "話者は主に日本語で話し、ときどき英語を交えます。"),
    "ko": Language("Korean", "ko-KR", "화자는 주로 한국어로 말하고, 가끔 영어를 섞어 씁니다."),
    "es": Language("Spanish", "es-ES", "La persona habla sobre todo en español y a veces mezcla palabras en inglés."),
    "fr": Language("French", "fr-FR", "La personne parle surtout en français et mélange parfois des mots anglais."),
    "de": Language("German", "de-DE", "Die Person spricht meist Deutsch und mischt manchmal englische Wörter ein."),
}
TAGS = tuple(LANGUAGES)


def language(tag: object) -> Language | None:
    """The language a ``language`` field names, or None for Automatic (no field, or one this bridge does not know)."""
    return LANGUAGES.get(tag) if isinstance(tag, str) else None
