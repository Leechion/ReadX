"""The one decision of what a spoken sentence does (RFC v2, the user's decision, 2026-12-21).

Every sentence, whenever it is said (no task, a task running, paused, a question on screen, a request on its way),
is decided here, by one table of state x what the ear says it is (``decide``). Nothing here reads words for their
meaning: the ear's ``intent`` says what kind of thing was said, and the user's own words it rests on (``evidence``)
must be in the transcript (``grounded``). What the user cannot take back from here (an answer to the question on
screen, going on after a pause, ending a task) needs that evidence; anything else unclear takes the one default: a
running task stays paused and the bar says why, and with no task nothing starts.

A stop is a pause (the user's decision: "默认都是暂停"): the task ends only on an explicit exit said while it is paused,
or the overlay's button.
"""

from __future__ import annotations

import functools
import re
import unicodedata
from collections import Counter
from collections.abc import Callable, Iterable
from dataclasses import dataclass

from .voice_numbers import (has_sum, in_digits, is_english_yes, joined_signs, quote_differs, reads_two_ways,
                            signs_kept, sums_to_compare, to_compare)

# What a sentence does: the actions ``LiveVoice`` carries out.
PAUSE, EXIT, RESUME, STEER, REQUEST, QUEUE, ANSWER = "pause", "exit", "resume", "steer", "request", "queue", "answer"
CANCEL_QUEUED, RELEASE, ASK_WHICH, DEFAULT, NOTHING = "cancel_queued", "release", "ask_which", "default", "nothing"

# The one word table (RFC v2 section 3, the user's decision, 2026-12-21): a hard pause at once, as the recognizer on this
# machine hears it, before the ear's answer (0.5-1.5 s later) or with no connection. It never ends a task and never goes
# on. Closed: a word missed is fixed by the length rule or the recognizer, never by adding words.
HOLD = ("停", "等一下", "暂停", "stop", "wait", "hold on", "pause")
HOLD_MAX_SYLLABLES = 4  # "停一下", "请暂停": a hold; "停车场在哪里": a sentence
_CJK = re.compile(r"[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]")  # kana, Han, hangul: a syllable each
_KANA_OR_HANGUL = re.compile(r"[\u3040-\u30ff\uac00-\ud7af]")
_EN = re.compile(r"[^\W\d_]+(?:'[^\W\d_]+)?")


def syllables(text: str) -> int:
    """Syllables, roughly: one per CJK character, one per other word."""
    text = unicodedata.normalize("NFKC", text).casefold()
    return len(_CJK.findall(text)) + len(_EN.findall(_CJK.sub(" ", text)))


def hold(text: str) -> bool:
    """Whether a short sentence (at most ``HOLD_MAX_SYLLABLES``) has a ``HOLD`` word in it: Chinese anywhere in it,
    English as whole words."""
    text = unicodedata.normalize("NFKC", text).casefold().replace("’", "'")
    if not text.strip() or syllables(text) > HOLD_MAX_SYLLABLES:
        return False
    cjk = "".join(_CJK.findall(text))
    en = " " + " ".join(_EN.findall(_CJK.sub(" ", text))) + " "
    return any((word in cjk) if _CJK.search(word) else (f" {word} " in en) for word in HOLD)


def only_hold(text: str) -> bool:
    """Whether the sentence is a ``HOLD`` word and nothing more ("Stop.", "暂停")."""
    return _plain(text) in {_plain(word) for word in HOLD}


# The longest a sentence may take to say, from its first voiced sound to its last: a base, then for each letter, each Chinese,
# Japanese or Korean character, and each pause its punctuation marks. Set on five synthetic voices at 120 to 260 words a
# minute (2026-12-23), so a slow speaker may be asked again.
SPEECH_BASE_S, SPEECH_PER_LETTER_S, SPEECH_PER_CJK_S, SPEECH_PER_PAUSE_S = 0.65, 0.05, 0.12, 0.45
_LETTERS_PER_DIGIT = 4  # a digit is said as a word
_PAUSE = re.compile(r"\w[^\w\s'’]+\s*(?=\w)")


def accounts_for(words: str, speech_s: float) -> bool:
    """Whether a transcript can be all of a sentence that was spoken for ``speech_s``, and not only its beginning."""
    text = unicodedata.normalize("NFKC", words)
    letters = sum(map(len, _EN.findall(_CJK.sub(" ", text)))) + _LETTERS_PER_DIGIT * sum(c.isdigit() for c in text)
    return speech_s <= (SPEECH_BASE_S + SPEECH_PER_LETTER_S * letters + SPEECH_PER_CJK_S * len(_CJK.findall(text))
                        + SPEECH_PER_PAUSE_S * len(_PAUSE.findall(text)))


def recognizer_knows(words: str, kanji: bool) -> bool:
    """Whether a yes is in Chinese or English, the two languages of this computer's recognizer. An English yes that is not
    in the list counts as another language, where the recognizer is not asked for (``heard_out``). ``kanji``: the user's
    language is Japanese, so Chinese characters are too."""
    if _CJK.search(words) is not None and (kanji or _KANA_OR_HANGUL.search(words) is not None):
        return False
    return is_english_yes(words)


def heard_out(words: str, local: str, speech_s: float, kanji: bool) -> bool:
    """Whether a transcript that comes in pieces is taken as whole: the words fill the time it was spoken for, and this
    computer's recognizer, which hears all of the sentence, wrote something down where it knows the language (``decide``
    compares what it wrote, whatever the language)."""
    return accounts_for(words, speech_s) and (bool(local.strip()) or not recognizer_knows(words, kanji))


# Why, for the run log: fixed codes, never words.
NO_CALL, NOT_GROUNDED, NO_CARD, CANNOT_RESUME, NOT_PAUSED, NO_TASK = (
    "no_call", "not_grounded", "no_card", "not_voice_paused", "not_paused", "no_task")
ECHO = "echo"  # the app's own words come back over or just after its audio: no decision, no approval
QUIET = "quiet"  # too faint to grant anything (#294): a deny, a pause and a stop still work
UNFINISHED = "unfinished"  # its words are too few for how long it was spoken: more of them may still come
LOCAL_DIFFERS = "local_differs"  # this computer heard more, or a question: the cloud transcript does not cover it


@dataclass(frozen=True)
class State:
    """What this machine knows when the sentence is decided; no words."""

    running: bool = False  # a task runs (paused or not)
    voice_paused: bool = False  # paused by voice: the one pause voice may undo
    other_paused: bool = False  # paused by the pause button (or anything else voice never undoes)
    hands_paused: bool = False  # paused by the user's mouse or keyboard: voice may undo it (user's decision, 12-21)
    card: bool = False  # the question that was on screen when the sentence began is still open
    queued: bool = False  # a request waits to start
    starting: bool = False  # a request was sent to start and its task has not begun
    echo: bool = False  # the app's own words coming back over or just after its audio (``echoes``)
    overtaken: bool = False  # the user began another sentence before this one's reply: it may take it back
    quiet: bool = False  # under 2 clear frames at the microphone (#294): it cannot allow a step or go on
    unfinished: bool = False  # the transcript may lack its last words (``accounts_for``): as quiet, it grants nothing
    paused_at_start: bool | None = None  # it was paused when the sentence began (None: as now). An exit needs it:
    # a stop said while the task ran is a pause, though a hold word paused it before the ear's call came (review)

    @property
    def waits(self) -> bool:
        """Whether there is a request the user may still take back before it begins."""
        return self.queued or self.starting


@dataclass(frozen=True)
class Heard:
    """What is known of one sentence: the ear's ``intent`` (``kind`` None: it made no call), the transcript, and the
    evidence that there was no speech in it."""

    kind: str | None = None
    evidence: str = ""
    transcript: str = ""
    answer: str | None = None  # allow or deny, for kind answer
    needs_which: bool = False
    no_speech: bool = False  # the ear's positive word of no speech (``progress`` "no_speech")
    unsent_noise: bool = False  # short, and its audio never left this machine
    local: str = ""  # what this computer's spotter heard of it, if anything


_NEGATION = re.compile(r"[不别別勿]|禁止|取消|停止")


def _plain(text: str) -> str:
    return re.sub(r"[\W_]+", "", unicodedata.normalize("NFKC", text).casefold())


def _signs_differ(quote: str, spoken: str) -> bool:
    return quote_differs(*(joined_signs(text).replace("-", "负") for text in (quote, spoken)))


def _within(quote: str, spoken: str) -> bool:
    quoted = _plain(quote)
    # A quote that begins or ends in a number has all of it: "200" is not in "2000".
    whole_numbers = rf"{r'(?<!\d)' if quoted[:1].isdigit() else ''}{re.escape(quoted)}{r'(?!\d)' if quoted[-1:].isdigit() else ''}"
    return bool(quoted) and re.search(whole_numbers, _plain(spoken)) is not None


def grounded(evidence: str, transcript: str) -> bool:
    """Whether the words the ear says it rests on were said: in the transcript, ignoring case, spaces and
    punctuation, and whether a number is spelled out; or the whole transcript, with its sums written another way.
    Nothing to rest on is not grounded."""
    return _in_transcript(evidence, transcript) or _same_sums(evidence, transcript)


def _same_sums(evidence: str, transcript: str) -> bool:
    """Whether the quote is the whole transcript but for how its sums are written ("12乘以7", "12 * 7"). Only the
    whole: a word that one of them lacks may be a negation, in any language. Every other sign must be the same, and
    a negation that asks ("不要算…？") is refused, as ``_in_transcript`` does."""
    if _NEGATION.search(transcript) and (_asks(evidence) or _asks(transcript)):
        return False
    if reads_two_ways(evidence) or reads_two_ways(transcript):
        return False
    quote, spoken = (_simplified()(sums_to_compare(text)) for text in (evidence, transcript))
    return has_sum(spoken) and signs_kept(quote) == signs_kept(spoken)


def _in_transcript(evidence: str, transcript: str) -> bool:
    spoken = to_compare(transcript)
    # Match alternate spellings of arithmetic without losing a negation, sign or decimal point.
    quote = to_compare(evidence)
    if re.search(r"\d\s*(?:times|plus|divided by|加|除以)\s*-?\d", joined_signs(spoken)):
        # Every minus is compared as a sign here, so a quote that lost one ("99 42" from "99-42") is not grounded.
        if _signs_differ(quote, spoken):
            return False
        if _NEGATION.search(transcript):
            return whole(evidence, transcript)
    return _within(quote, spoken)


def quote_edits(evidence: str, transcript: str) -> int:
    """How many characters must change for the quote to be part of the transcript, both as ``grounded`` compares them.
    For the run log, which keeps no words; it decides nothing. 0 for a refusal means that only a number, a sign or a
    negation stood against the quote, or that nothing was quoted. Only the first 500 characters of each are counted: the
    model may quote any length, and the work grows with both."""
    quote, spoken = (_plain(to_compare(text))[:500] for text in (evidence, transcript))
    above = [0] * (len(spoken) + 1)  # the quote may begin, and end, anywhere in the transcript
    for i, char in enumerate(quote, 1):
        row = [i]
        for j, said in enumerate(spoken, 1):
            row.append(min(above[j - 1] + (char != said), above[j] + 1, row[-1] + 1))
        above = row
    return min(above)


def quote_gap(evidence: str, transcript: str) -> str:
    """What kind of difference stood against a quote that ``grounded`` refused, as one fixed word for the run log. The
    first that applies: nothing was quoted, a number, other words, the sign of a number, a sentence with a no in it that
    was quoted in part."""
    if not _plain(evidence):
        return "empty"
    if quote_differs(evidence, transcript):
        return "number"
    if quote_edits(evidence, transcript):
        return "words"
    quote, spoken = to_compare(evidence), to_compare(transcript)
    if _signs_differ(quote, spoken):
        return "sign"
    # Every character is there: either a number goes on ("12" in "2000? 12"), or the words around it say no.
    return "negation" if _within(quote, spoken) else "number"


@functools.cache
def _simplified() -> Callable[[str], str]:
    """Traditional Chinese characters as simplified ones (OpenCC, Apache-2.0), for comparing only: one transcriber
    writes "繼續" where the ear quotes "继续" (GPT Realtime, live, 2026-12-22). The live and dev extras install it,
    and a bundled runtime that cannot load it fails its check (scripts/check_runtime.py). Should it still be missing,
    the words are compared as written: a resume or an answer in mixed characters is then refused, never granted."""
    try:
        import opencc
        return opencc.OpenCC("t2s").convert
    except Exception:  # noqa: BLE001 - not installed, or its tables missing: compare as written, as before
        return lambda text: text


def _same_script(text: str) -> str:
    return _simplified()(_plain(text))


def whole(evidence: str, transcript: str) -> bool:
    """Whether the quoted words are the whole sentence (ignoring case, spaces and punctuation) and it asks nothing:
    what an answer to a card, a resume and an exit rest on (the user's decision, 2026-12-22, "改成整句检查"). Part of
    a sentence is no answer: "不可以" quoted as "可以", "先不要继续" as "继续"."""
    quoted = _same_script(to_compare(evidence))
    return bool(quoted) and quoted == _same_script(to_compare(transcript)) and not _asks(transcript)


def more_said(here: str, cloud: str) -> bool:
    """Whether this computer heard clearly more than the cloud wrote, with every number and sign written one way: two
    syllables, or a number that the cloud does not have."""
    if syllables(here) < syllables(cloud) + 2:
        return False
    ours, theirs = to_compare(in_digits(here)), to_compare(cloud)
    if _same_script(ours) in _same_script(theirs):
        return False
    numbers = Counter(re.findall(r"\d+", ours)) - Counter(re.findall(r"\d+", theirs))
    return bool(numbers) or syllables(ours) >= syllables(theirs) + 2


def _near_part(heard: str, said: str) -> tuple[int, int]:
    """``heard`` against the stretch of ``said`` it matches best: the edits (a character changed, added or left out)
    and the most of them in a row on that match."""
    if not said:
        return len(heard), len(heard)
    # Each cell: (edits, most in a row so far, in a row now) for heard[:i] ending at said[:j]; any start in said.
    row = [(0, 0, 0)] * (len(said) + 1)
    for i, h in enumerate(heard, 1):
        new = [(i, i, i)]
        for j, s in enumerate(said, 1):
            diag, up, left = row[j - 1], row[j], new[j - 1]
            same = h == s
            options = [(diag[0] + (not same), diag[1] if same else max(diag[1], diag[2] + 1), 0 if same else diag[2] + 1),
                       (up[0] + 1, max(up[1], up[2] + 1), up[2] + 1),
                       (left[0] + 1, max(left[1], left[2] + 1), left[2] + 1)]
            new.append(min(options))
        row = new
    return min((cell[0], cell[1]) for cell in row)


def echoes(heard: str, local: str, app_said: Iterable[str]) -> bool:
    """Whether a sentence is the app's own voice coming back through the microphone: what the ear transcribed of it,
    or what this computer's spotter heard of it, is a stretch of what the app itself just said (its replies' own
    transcript), ignoring case, spaces, punctuation and traditional or simplified characters. No word list and no
    model: the user's decision (2026-12-22), echo is told by its content, not by when it is said.

    An echo comes back misheard by a character or two ("名字和位置" for "名字或位置", "題目上點選" for "屏幕上点选";
    GPT Realtime, live, 2026-12-22): from 4 characters on, up to a third may differ, never 3 in a row. The user's own
    words over the app's voice differ in 3 or more in a row ("红色那个，请直接说出名字或位置" is the user's), and a
    shorter sentence must be the app's words exactly ("那一个" after "哪一个？" is the user's)."""
    said = [s for s in (_same_script(t) for t in app_said) if s]
    for words in {_same_script(heard), _same_script(local)} - {""}:
        for s in said:
            if words in s:
                return True
            if len(words) >= 4:
                edits, in_a_row = _near_part(words, s)
                if edits <= len(words) // 3 and in_a_row <= 2:
                    return True
    return False


def _asks(text: str) -> bool:
    """A question mark, in any script (NFKC folds the full-width one)."""
    return any(q in unicodedata.normalize("NFKC", text) for q in "?؟¿")


def _meant(heard: Heard, agrees: bool) -> bool:
    """Whether the ear's quote is the whole sentence. With no transcript, a resume alone may rest on this computer's
    hearing of the same whole sentence: two hearings agree (the user's decision, 2026-12-23)."""
    if heard.transcript.strip():
        return agrees and whole(heard.evidence, heard.transcript)
    # The recognizer on this computer writes no question mark: the quote says whether it was asked.
    return heard.kind == "resume" and whole(heard.evidence, heard.local) and not _asks(heard.evidence)


def _taken_back(state: State, meant: bool, unmeant: str) -> tuple[str, str]:
    """"算了", "never mind", as the whole sentence: what waits to start goes; with nothing waiting the running task pauses
    and does not end. A part of a sentence ("取消" out of "取消闹钟") drops nothing."""
    if state.echo:  # the app's own echo drops nothing (the user's rule; delta review S-B)
        return (DEFAULT, ECHO) if state.running else (NOTHING, ECHO)
    if state.waits:
        return (CANCEL_QUEUED, "") if meant else (DEFAULT, unmeant)
    if state.running and not (state.other_paused or state.hands_paused):
        return PAUSE, ""
    return NOTHING, "nothing_queued"


def _doubt(state: State) -> str:
    """Why a sentence whose words say yes or go on still grants nothing, or ""."""
    return QUIET if state.quiet else UNFINISHED if state.unfinished else ""


def decide(heard: Heard, state: State) -> tuple[str, str]:
    """(action, reason): the one table. The reason is a fixed code, "" when it does what was asked."""
    kind = heard.kind
    said = bool(heard.transcript.strip())
    paused = state.voice_paused or state.hands_paused or state.other_paused
    if kind is None:  # the ear made no call
        if not said and (heard.no_speech or heard.unsent_noise):
            return RELEASE, ""
        return (DEFAULT, NO_CALL) if state.running else (NOTHING, NO_CALL)
    proven = said and grounded(heard.evidence, heard.transcript)
    # An answer, a resume, an exit: the whole sentence, no question, and what this computer heard (if anything)
    # within it: "不可以" heard here, "可以" in the cloud, is no answer (#289, re-review S-2). Less ("CONTINU") is fine.
    agrees = not heard.local.strip() or (_same_script(heard.local) in _same_script(heard.transcript)
                                         and not _asks(heard.local))
    meant = _meant(heard, agrees)
    unmeant = NOT_GROUNDED if agrees else LOCAL_DIFFERS
    if kind == "pause":
        return (PAUSE, "") if state.running else (NOTHING, NO_TASK)
    if kind == "stop":  # a pause; the task ends only on an exit said while it is paused
        if not state.running:
            return NOTHING, NO_TASK
        was_paused = paused if state.paused_at_start is None else state.paused_at_start
        # Overtaken, it only holds: the newer sentence may take it back ("等等，别退出"; review S4).
        # The app's own echo is no decision either (the user's rule, 2026-12-22): it holds.
        return ((EXIT, "") if paused and was_paused and meant and not state.overtaken and not state.echo
                else (PAUSE, ""))
    if kind in ("request", "change"):
        if state.echo:  # the app's own echo only cuts its audio (the user's decisions, 2026-12-22)
            return (DEFAULT, ECHO) if state.running else (NOTHING, ECHO)
        if not proven:
            return (DEFAULT, NOT_GROUNDED) if state.running else (NOTHING, NOT_GROUNDED)
        if heard.needs_which:
            return ASK_WHICH, ""
        if kind == "change" and state.running:
            return STEER, ""
        return (QUEUE, "") if state.running else (REQUEST, "")
    if kind == "answer":
        if state.echo:  # no answer, no approval (the user's rule, 2026-12-22)
            return (DEFAULT, ECHO) if state.running else (NOTHING, ECHO)
        if not state.card:
            return (DEFAULT, NO_CARD) if state.running else (NOTHING, NO_CARD)
        if not meant or heard.answer not in ("allow", "deny"):
            return DEFAULT, unmeant
        if heard.answer == "allow" and (doubt := _doubt(state)):
            return DEFAULT, doubt
        return ANSWER, ""
    if kind == "resume":
        if state.echo:  # no decision on the app's own echo
            return DEFAULT, ECHO
        if state.other_paused:
            return DEFAULT, CANNOT_RESUME
        if state.voice_paused or state.hands_paused:
            if meant and (doubt := _doubt(state)):
                return DEFAULT, doubt
            return (RESUME, "") if meant else (DEFAULT, unmeant)
        if state.running:
            return (RELEASE, "") if meant else (DEFAULT, unmeant)
        return NOTHING, NOT_PAUSED
    if kind == "cancel_queued":
        return _taken_back(state, meant, unmeant)
    if kind == "ack":  # the user's words, as for anything that lets a task go on (review: a change taken for an ack)
        if proven:
            return RELEASE, ""
        return (DEFAULT, NOT_GROUNDED) if state.running else (NOTHING, NOT_GROUNDED)
    # question, chat, unclear: the ear answers aloud; a running task stays paused (P0) until the user goes on. What the
    # ear calls unclear may take back a request that has not begun: that one begins paused.
    return (DEFAULT, kind) if state.running or (kind == "unclear" and state.waits) else (NOTHING, kind)
