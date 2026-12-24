"""Cross-check numbers before a spoken request or change reaches the desktop agent."""

import itertools
import math
import re
import unicodedata
from decimal import Decimal
from difflib import SequenceMatcher
from typing import NamedTuple

_FIELD = re.compile(r"(?P<account>账号|帐号|账户|帐户|卡号|account|card)|"
                    r"(?P<amount>金额|转账|付款|支付|amount|transfer|pay|[$¥€£])")
_ONES = "0-9零〇一幺二两三四五六七八九"
_ANY_DIGIT = _ONES + "十百千万"
# A hyphen right after a number joins the two or subtracts ("99-42", "3-5", "2026-12-23", "138-0013"): it is no sign.
# After anything else, a space too, it is one ("改成-500", "5 -3", "5+-3").
_NUMBER = re.compile(rf"(?:负|(?<![{_ANY_DIGIT}])-)?(?:[0-9]{{1,3}}(?:,[0-9]{{3}})+|[{_ANY_DIGIT}]+)"
                     rf"(?:[.点][{_ONES}]+)?")
# "零下五度" is -5. In "归零下一步" the 一 stands alone with no degrees after it: no temperature.
_BELOW_ZERO = re.compile(rf"零下(?=(?!一)[{_ANY_DIGIT}]|一[{_ANY_DIGIT}.点度°摄华])")
# All that a hyphen between two numbers may stand for in the other hearing, after a unit or not: a minus, a "to", the
# parts of a date, a dash or a pause. Any other words between them ("加", "块再加", "改成") are a difference.
_AS_HYPHEN = re.compile(r" ?(?:元|块钱?|美元|欧元|人民币|度|dollars?|degrees?)? ?"
                        r"(?:再?减[去掉]?|到|至|年|月|杠|[-−–~]|minus|to|through|dash)? ?")
_ONE_MINUS = str.maketrans("負−", "负-")
_LARGE_EN = re.compile(r"\b(?:hundred|thousand|million|billion)\b")  # a recognizer may write a number out
_DIGITS = str.maketrans("零〇一幺二两三四五六七八九点负", "0011223456789.-")


def _whole(text: str) -> int:
    for unit, scale in (("万", 10000), ("千", 1000), ("百", 100), ("十", 10)):
        if unit in text:
            left, right = text.split(unit, 1)
            last = scale // 10 if len(right) == 1 and right.isdigit() else 1  # "一万二" is 12000, "一万零二" is 10002
            return _whole(left or "1") * scale + _whole(right) * last
    return int(text or "0")


_BELOW_WAN = r"(?:\d?千)?(?:0?\d?百)?(?:0?\d?十)?0?\d?"
# The digits after the last unit are written out in full ("3万500", "2千300"), or one digit stands for the next smaller unit.
_ONE_HAN_NUMBER = re.compile(rf"(?:(?:{_BELOW_WAN}|\d+)万)?(?:{_BELOW_WAN}|\d{{4}})|(?:{_BELOW_WAN}|\d+)万\d{{2,3}}"
                             r"|(?:\d+万)?\d千\d{2,3}|\d百\d{2}")


def _in_one(text: str) -> str:
    """A number with units (万千百十) and its digits in 0-9, as digits; unchanged when it is no one number ("1百1百")."""
    return str(_whole(text)) if _ONE_HAN_NUMBER.fullmatch(text) else text


def _numbers(text: str) -> list[re.Match[str]]:
    return [match for match in _NUMBER.finditer(text)
            if not (match[0] == "一" and text.startswith(("下", "个", "笔", "次"), match.end()))]


def _plain(text: str) -> str:
    return unicodedata.normalize("NFKC", text).casefold()


class _Value(NamedTuple):
    kind: str  # "account", "amount" or ""
    digits: str  # with a "-" when it has a sign
    hyphen: bool = False  # a hyphen joins it to the number before it
    as_hyphen: bool = False  # what stands between it and the number before it may be written as a hyphen
    said_negative: bool = False  # its sign is a word: 负 or 零下


def _values(text: str) -> list[_Value]:
    text = _BELOW_ZERO.sub("负", text)
    values = []
    start = 0
    for match in _numbers(text):
        labels = list(_FIELD.finditer(text, start, match.start()))
        kind = labels[-1].lastgroup if labels else ""
        between = text[start:match.start()] if values else ""
        start = match.end()
        if text.startswith(("元", "块", "美元", "欧元", "人民币"), start):
            kind = "amount"
        raw = match[0].translate(_DIGITS).replace(",", "")
        # Digit strings keep all leading zeros. Only unit words need arithmetic.
        if kind != "account":
            if "." in raw:
                raw = raw.rstrip("0").rstrip(".")
            whole = raw.lstrip("-").partition(".")[0]
            if len(whole) <= 16 and not whole.isdigit():  # keep unit parsing bounded
                raw = raw.replace(whole, _in_one(whole), 1)
        as_hyphen = bool(values) and _AS_HYPHEN.fullmatch(" ".join(between.split())) is not None
        values.append(_Value(kind, raw, between == "-", as_hyphen, match[0].startswith("负")))
    return values


def _matters(values: list[_Value]) -> bool:
    # The hyphen counts as a character, so "99-42" is compared: only how it is read there differs from a sign.
    return any(value.kind or len(value.digits) + value.hyphen >= 3 for value in values)


def _clash(a: _Value, b: _Value) -> str:
    """How two hearings of one number differ, or "". A hyphen between numbers agrees with a sign and with what it may
    stand for (``_AS_HYPHEN``), never with other words."""
    if a.digits != b.digits:
        if (a.hyphen and b.digits == f"-{a.digits}") or (b.hyphen and a.digits == f"-{b.digits}"):
            return ""
        return "sign" if a.digits.lstrip("-") == b.digits.lstrip("-") else "digits"
    return "operation" if (a.hyphen and not b.as_hyphen) or (b.hyphen and not a.as_hyphen) else ""


class Conflict(NamedTuple):
    """Where two hearings differ, for the run log: a code, a place and counts, never a number that was said."""

    why: str  # "count", "digits", "sign", "operation" or "kind"
    at: int  # which number, from 0; for "count", where the shorter hearing ends
    counts: tuple[int, int]  # how many numbers each hearing has


def _first_conflict(a: list[_Value], b: list[_Value]) -> Conflict | None:
    counts = len(a), len(b)
    if len(a) != len(b):
        return Conflict("count", min(counts), counts)
    return next((Conflict(why, at, counts) for at, pair in enumerate(zip(a, b)) if (why := _clash(*pair))), None)


def needs_checking(text: str) -> bool:
    """Whether it has an amount, an account or a long number, which one hearing alone may get wrong."""
    text = _plain(text)
    return _matters(_values(text)) or _LARGE_EN.search(text) is not None


def _shown(text: str) -> list[str]:
    """The numbers to tell the person, each with the minus or hyphen right before it."""
    text = _BELOW_ZERO.sub("负", _plain(text))
    return ["-" * (match[0][0] != "-" and text[:match.start()].endswith("-")) + match[0] for match in _numbers(text)]


def read_back(text: str) -> str:
    """The question that says the numbers heard in ``text``, in its language; the whole text when none is in figures."""
    numbers = _shown(text)
    if re.search(r"[\u3400-\u9fff]", text):
        return f"我听到的是{'、'.join(numbers)}，对吗？"
    return f"I heard {', '.join(numbers) or f'“{text.strip()}”'}. Is that right?"


def heard_once(text: str) -> str:
    """The numbers heard in ``text``, to show; the whole text when none is in figures."""
    numbers = _shown(text)
    if re.search(r"[\u3400-\u9fff]", text):
        return f"听到的是{'、'.join(numbers) or text.strip()}"
    return f"Heard: {', '.join(numbers) or text.strip()}"


def find_conflict(*texts: str) -> Conflict | None:
    """Compare corresponding values in order. Skip missing sources and generic summaries."""
    readings = []
    for text in texts:
        text = _plain(text).translate(_ONE_MINUS)
        values = _values(text)
        if values or _FIELD.search(text):
            readings.append(values)
    # Also catch an unlabelled correction like "改成2000", and a sign said in words. Leave short ordinary counts alone.
    if not any(_matters(values) or any(value.said_negative for value in values) for values in readings):
        return None
    pairs = list(itertools.combinations(readings, 2))
    for a, b in pairs:
        if (found := _first_conflict(a, b)) is not None:
            return found
    for a, b in pairs:
        for at, (one, other) in enumerate(zip(a, b)):
            if one.kind and other.kind and one.kind != other.kind:
                return Conflict("kind", at, (len(a), len(b)))
    return None


def numbers_conflict(*texts: str) -> bool:
    return find_conflict(*texts) is not None


_SMALL = {word: n for n, word in enumerate(
    "ONE TWO THREE FOUR FIVE SIX SEVEN EIGHT NINE TEN ELEVEN TWELVE THIRTEEN FOURTEEN FIFTEEN SIXTEEN SEVENTEEN EIGHTEEN "
    "NINETEEN".split(), 1)}
_TENS = {word: n * 10 for n, word in enumerate("TWENTY THIRTY FORTY FIFTY SIXTY SEVENTY EIGHTY NINETY".split(), 2)}
_SCALES = ("HUNDRED", "THOUSAND", "MILLION")
_ANY = "|".join((*_SMALL, *_TENS, *_SCALES, "BILLION", "ZERO", "OH", "POINT"))
_ORDINAL = r"FIRST|SECOND|THIRD|FIFTH|EIGHTH|NINTH|TWELFTH|[A-Z]+TIETH|(?:FOUR|SIX|SEVEN|TEN|ELEVEN|[A-Z]+TEEN|HUNDRED)TH"
_RUN = re.compile(rf"\b(?:{_ANY})(?: (?:{_ANY}))*\b")
_ENDS_OPEN = re.compile(rf" (?:{_ORDINAL})\b")
_AND_MORE = re.compile(rf" AND (?:{_ANY})\b")
_BELOW_100 = rf"(?:(?:{'|'.join(_TENS)})(?: (?:{'|'.join(list(_SMALL)[:9])}))?|{'|'.join(_SMALL)})"
_BELOW_1000 = rf"(?:(?:{'|'.join(_SMALL)}) HUNDRED(?: {_BELOW_100})?|{_BELOW_100})"
_SPOKEN = re.compile(rf"(?:(?P<millions>{_BELOW_1000}) MILLION\b ?)?(?:(?P<thousands>{_BELOW_1000}) THOUSAND\b ?)?"
                     rf"(?P<rest>{_BELOW_1000})?")


def _below_1000(words: str | None) -> int:
    total = 0
    for word in (words or "").split():
        total = total * 100 if word == "HUNDRED" else total + _SMALL.get(word, 0) + _TENS.get(word, 0)
    return total


def in_digits(text: str) -> str:
    """The recognizer's numbers (all capitals) of a hundred or more in digits. What may be no number, or two, stays in
    words."""
    def digits(run: re.Match) -> str:
        after = text[run.end():]
        number = _SPOKEN.fullmatch(run[0])
        open_end = run[0].endswith(_SCALES) and _AND_MORE.match(after)
        if number is None or not any(w in run[0] for w in _SCALES) or open_end \
                or _ENDS_OPEN.match(after) or text[:run.start()].endswith(tuple(f"{w} AND " for w in _SCALES)):
            return run[0]
        return str(_below_1000(number["millions"]) * 1_000_000 + _below_1000(number["thousands"]) * 1000
                   + _below_1000(number["rest"]))
    return _RUN.sub(digits, text)


# ---- comparing what two recognizers wrote ----
_UNITS = {word: n for n, word in enumerate(
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen "
    "eighteen nineteen".split())} | {word: n * 10 for n, word in enumerate(
        "twenty thirty forty fifty sixty seventy eighty ninety".split(), 2)}
_SCALE_OF = {"hundred": 100, "thousand": 1000, "million": 1_000_000}
_NAME = "|".join([*_UNITS, *_SCALE_OF])
_SPELLED = re.compile(rf"\b(?:a (?=hundred|thousand|million))?(?:{_NAME})(?:(?:[\s-]+|\s+and\s+)(?:{_NAME}))*\b")
# A number with a point or commas, and the units after it, is read as one or left as it is.
_HAN_NUMBER = re.compile(rf"[0-9]+(?:[.,][0-9]+)+[{_ANY_DIGIT[3:]}]*|[{_ANY_DIGIT}]{{1,64}}")
_DECIMAL_WITH_UNIT = re.compile(r"(\d+\.\d+)([百千万])")
_DIGIT_MEETS_HAN = re.compile(rf"(?<=[0-9])(?=[{_ONES[3:]}])|(?<=[{_ONES[3:]}])(?=[0-9])")
_SIGNS = {"+": " plus ", "=": " equals ", "×": " times ", "÷": " divided by ", "%": " percent ", "&": " and "}


_FIGURE = r"\d+(?:,\d+)*(?:\.\d+)?"
_SIGNED_PRICE = re.compile(rf"([$€£¥]) ?({_FIGURE})")
_THOUSANDS = re.compile(r"(?<![\d.,])\d{1,3}(?:,\d{3})+(?![\d,])")
_CURRENCY = {"$": "dollars", "€": "euros", "£": "pounds", "¥": "元"}
# A number, a Chinese, Japanese or Korean character, a word, or a sign that is no sentence punctuation ("%", "-"). A point,
# a comma or a colon right before a digit belongs to the number (".50", "1:50").
_TOKEN = re.compile(rf"{_FIGURE}|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]|[^\W\d_]+(?:'[^\W\d_]+)?|[.,:](?=\d)"
                    r"|[^\w\s.,!?;:。、\"“”']")
_SAID = re.compile(rf"(?<!\d )(?<!\d){_SPELLED.pattern}")  # "5 thousand" stays as it is: "thousand" is no number of its own


def _in_figures(text: str) -> str:
    """``text`` with its numbers in digits, three or more digits said one by one as one number, and "$50" as "50 dollars"."""
    def figures(number: re.Match) -> str:
        found = _spelled(number)
        return found.replace(" ", "") if re.fullmatch(r"\d(?: \d){2,}", found) else found
    text = "".join(f" {sign} " if unicodedata.category(sign) == "No" else sign for sign in text)  # "5½" is no 51/2
    said = han_digits(_THOUSANDS.sub(lambda number: number[0].replace(",", ""), _SAID.sub(figures, _plain(text))))
    return _SIGNED_PRICE.sub(lambda price: f"{price[2]} {_CURRENCY[price[1]]}", said)


def one_form(text: str) -> tuple[str, ...]:
    """The words and numbers of a text without its capitals and sentence punctuation. Two texts with the same form name
    the same amounts."""
    return tuple(_TOKEN.findall(_in_figures(text)))


def find_hearing_conflict(*texts: str) -> Conflict | None:
    """Where the hearings of one sentence differ in a number, or None. This computer's recognizer writes "FIFTY DOLLARS"
    where the other writes "$50": they agree if the whole sentences are the same once their numbers are in digits. Any
    other word may change an amount ("cents", "half", "twice"), so a difference in one keeps the conflict."""
    found = find_conflict(*map(in_digits, texts))
    if found is None:
        return None
    return found if len({one_form(text) for text in texts if text.strip()}) > 1 else None


_ORDINALS = "zeroth first second third fourth fifth sixth seventh eighth ninth".split()
_ORDINAL_END = re.compile(rf"\b(?P<tens>[2-9])0[ -](?P<last>{'|'.join(_ORDINALS)})\b")


# Beside a number, these make it a part of a time, a fraction, a version, a percentage or a decade, as a sign does (":").
_PART_OF_MORE = {"half", "quarter", "point", "oh", "percent", "s", "点", "半", "刻", "之"}


def _said_in(text: str) -> list[str]:
    """``one_form`` with "twenty first" as 21, and "一个" before a number left out. An empty word stands at each end."""
    said = _ORDINAL_END.sub(lambda day: day["tens"] + str(_ORDINALS.index(day["last"])), " ".join(one_form(text)))
    return ["", *re.sub(r"\b1 个 (?=\d)", "", said).split(), ""]


def _more(word: str) -> bool:
    return word in _PART_OF_MORE or (word != "" and not any(sign.isalnum() for sign in word))


def _whole_numbers(words: list[str], start: int, end: int) -> str:
    """The digits of the numbers in this stretch, one after another ("four two" is said as 42), or "" when there is none, one
    of them is no whole number by itself, or a word stands between them ("1 to 3")."""
    found = [at for at in range(start, end) if words[at][:1].isdigit()]
    runs = {at - before for before, at in enumerate(found)}  # one value for each run of numbers in a row
    if len(runs) != 1 or any(not words[at].isdigit() or _more(words[at - 1]) or _more(words[at + 1]) for at in found):
        return ""
    return "".join(words[at] for at in found)


def _left_out(words: list[str], start: int, end: int) -> bool:
    """Whether a number at the edge of these words stands right beside another one: "one" in "one fifty". A number said twice
    ("five five minutes") is one number."""
    edges = ((start, start - 1), (end - 1, end))
    pairs = [[_whole_numbers(words, at, at + 1) for at in edge] for edge in edges]
    return any(one and other and one != other for one, other in pairs)


def _another_number(a: list[str], b: list[str], place: tuple[str, int, int, int, int]) -> bool:
    """Whether two texts differ in a whole number at this place. A number where the other text has a word is a word misheard
    ("four" for "for"). One beside another number with nothing in its place is not ("ONE FIFTY", "50")."""
    kind, i, j, k, m = place
    if kind == "delete":
        return _left_out(a, i, j)
    if kind == "insert":
        return _left_out(b, k, m)
    one, other = _whole_numbers(a, i, j), _whole_numbers(b, k, m)
    return one != "" and other != "" and one != other


def find_request_conflict(here: str, *cloud: str) -> Conflict | None:
    """Where this computer and the cloud heard another number, for any request: as ``find_hearing_conflict``, and also
    where the two have another whole number in the same place. With nothing heard here there is nothing to compare."""
    if (found := find_hearing_conflict(here, *cloud)) is not None:
        return found
    a, b = _said_in(here), _said_in(cloud[0])
    place = next((place for place in SequenceMatcher(None, a, b).get_opcodes() if _another_number(a, b, place)), None)
    if place is None:
        return None
    before, *counts = (sum(word[:1].isdigit() for word in words) for words in (b[:place[3]], a, b))
    return Conflict("digits", before, tuple(counts))


def _of_next(scale: int, group: int, smallest: float) -> int | None:
    """What a scale word leaves of the number being said for the next one, "three" in "two thousand three thousand"; None
    when it goes on with the same number."""
    if scale == 100:
        return group % 100 if group >= 100 else None
    return group if scale >= smallest else None


def _spelled(match: re.Match) -> str:
    """An English number in digits; words that make no one number ("five five", "one two") stay apart, in order."""
    said, total, group = [], 0, 0
    last = 100  # any word may begin a number
    smallest = math.inf  # the smallest scale over a hundred said in this number
    for word in re.findall(r"[a-z]+", match[0]):
        if word in _SCALE_OF:
            scale = _SCALE_OF[word]
            if (rest := _of_next(scale, group, smallest)) is not None:
                said.append(total + group - rest)
                total, group = 0, rest
            if scale == 100:
                group = (group or 1) * 100
            else:
                total, group, smallest = total + (group or 1) * scale, 0, scale
            last = scale
        elif word in _UNITS:
            value = _UNITS[word]
            fits = last >= 100 or (last >= 20 and 0 < value < 10)
            if not fits:
                said.append(total + group)
                total, group, smallest = 0, 0, math.inf
            group, last = group + value, value
    return " ".join(str(n) for n in [*said, total + group])


# 算一下 and 计算一下, "calculate": one recognizer puts a space between words, another none.
_CALCULATE = r"(?:计\s*)?算\s*一\s*下"


def han_digits(text: str) -> str:
    """Use the same Chinese digits for speech comparison and checking the displayed result. "5万" is 50000."""
    def digits(number: re.Match) -> str:
        if (decimal := _DECIMAL_WITH_UNIT.fullmatch(number[0])) is not None:
            return f"{(Decimal(decimal[1]) * _whole(decimal[2])).normalize():f}"
        if re.search("[.,]", number[0]):
            return number[0]
        apart = _DIGIT_MEETS_HAN.sub(" ", number[0]).translate(_DIGITS)  # "5一" is no 51
        if re.search("[十百千万]", apart) is None:
            return apart
        one = _in_one(number[0].translate(_DIGITS))
        return one if one.isdigit() else number[0]
    return _HAN_NUMBER.sub(digits, text)


def joined_signs(text: str) -> str:
    """Keep a spoken or spaced minus with its digits when checking an arithmetic expression."""
    return re.sub(r"[负負−-]\s*(?=\d)", "-", text)


def to_compare(text: str) -> str:
    """``text`` with its numbers in digits and its signs in words, for comparing only: one transcriber writes "1 to 30"
    or "5 + 3" where the voice model quotes "one to thirty" or "five plus three" (Windows test, 2026-12-22)."""
    text = unicodedata.normalize("NFKC", text).casefold()
    # In a spoken calculation, the 一 in 算一下 is not an extra operand.
    text = re.sub(rf"计?算一下(?=\s*{_NUMBER.pattern}\s*(?:乘以?|×|加|[+]|除以|÷)\s*{_NUMBER.pattern})", "计算", text)
    for sign, word in _SIGNS.items():
        text = text.replace(sign, word)
    text = han_digits(text)
    text = _SPELLED.sub(_spelled, text)
    # Match × only between operands. Leave the actual request and both numbers untouched.
    return re.sub(r"(?<=[0-9])\s*乘以?\s*(?=[0-9])", _SIGNS["×"], text)


# The ways to write one operation, only between two numbers. A hyphen is a minus here only with a space on both sides:
# close to both numbers it may be a range, a date or a phone number, and after a space alone it is a sign.
_OPERATIONS = tuple((re.compile(rf"(?<=[0-9])(?:{ways})(?=[0-9])"), f" {word} ") for ways, word in (
    (r"\s*加\s*", "plus"), (r"\s*除以\s*", "divided by"), (r"\s*(?:减去?|−)\s*|\s+-\s+", "minus")))
_SUM = re.compile(r"[0-9]\s*(?:times|plus|divided by|minus)\s*[0-9]")


def sums_to_compare(text: str) -> str:
    """``to_compare`` with each operation between two numbers in one spelling: "12*7" as "12乘以7", "99 - 42" as
    "99减42". The numbers, their signs, the order and every other word stay."""
    # Before NFKC, which makes a Chinese comma, a pause, look like the comma inside "7,500".
    text = re.sub(r"(?<![\d.,，])\d{1,3}(?:,\d{3})+(?!,?\d)", lambda m: m[0].replace(",", ""), text)
    text = re.sub(r"[,，]", "、", text)
    text = re.sub(r"(?<=[A-Za-z])\s+-\s+(?=[A-Za-z])", " minus ", text)  # "twenty - five" is not 25
    text = unicodedata.normalize("NFKC", text)
    for ways, sign in ((r"[*]", "×"), ("加上", "加")):  # as the 算一下 rule in ``to_compare`` knows them
        text = re.sub(rf"(?<=[{_ANY_DIGIT}])\s*{ways}\s*(?=[{_ANY_DIGIT}])", sign, text)
    # Its spaces, and a pause after it, only here: a quote of half a sentence is compared by ``to_compare`` alone.
    text = re.sub(rf"{_CALCULATE}[\s:、]*(?={_NUMBER.pattern})", "算一下", text)
    text = to_compare(text)
    for ways, word in _OPERATIONS:
        text = ways.sub(word, text)
    return text


def signs_kept(text: str) -> str:
    """``text`` from ``sums_to_compare`` without its sentence punctuation, but with everything a sum may turn on: an
    operator, a sign, a bracket, a comparison, a point. What stood apart stays apart ("7 2" is not 72, nor "7, -3" 7-3),
    except beside a letter that is written without spaces, as in Chinese."""
    text = re.sub(r"[、。;\"“”「」]|(?<!\.)[.:?](?![\w.])", " ", joined_signs(text))
    return re.sub(r" (?=[^\W\x00-\x7f])|(?<=[^\W\x00-\x7f]) ", "", " ".join(text.split()))


_ONE_TO_NINE = "[一二两三四五六七八九]"
_MISREAD = re.compile(rf"(?:{_ONE_TO_NINE}|[0-9]){_ONE_TO_NINE}[十百千万亿萬億]|{_ONE_TO_NINE}[0-9]|[零〇]十")


def reads_two_ways(text: str) -> bool:
    """Whether a number in it would be compared as another one: 三四万 (30000 or 40000) as 340000,
    "7二万" as 720000, 一千零十二 (1012) as 1002, "7²" as 72."""
    return _MISREAD.search(text) is not None or any(
        not char.isdecimal() and re.search(r"\d", unicodedata.normalize("NFKC", char)) for char in text)


def has_sum(text: str) -> bool:
    """Whether ``text``, from ``sums_to_compare``, has an operation between two numbers."""
    return _SUM.search(text) is not None


def find_quote_conflict(quote: str, transcript: str) -> Conflict | None:
    """Where a quote has a number that the transcript does not have there: "12.50" quoted from "1250"."""
    # The 一 in 算一下 is no number, whatever follows it: a comma after it is written in one text and not in the other.
    said, whole = (_values(_plain(to_compare(re.sub(_CALCULATE, "算", _BELOW_ZERO.sub("负", _plain(text))))))
                   for text in (quote, transcript))
    if len(said) > len(whole):
        return Conflict("count", len(whole), (len(said), len(whole)))
    # A quote may begin at any number, so report the place where most of it agrees.
    found = [_first_conflict(said, whole[i:i + len(said)]) for i in range(len(whole) - len(said) + 1)]
    if None in found:
        return None
    return max(found, key=lambda conflict: conflict.at)._replace(counts=(len(said), len(whole)))


def quote_differs(quote: str, transcript: str) -> bool:
    return find_quote_conflict(quote, transcript) is not None


# ---- the answer to a number read back ----
_HAN_ONES = "零〇一幺二两三四五六七八九十"
# A number in Chinese characters that is surely one: "五十", "一百", "五元"; not "那一行", "两个", "百度", "十分" or "万一".
_SURE_HAN = re.compile(rf"[{_HAN_ONES}](?:[{_HAN_ONES}百千万]|(?=元|美元|欧元))")


def corrects_number(words: str) -> bool:
    """Whether a sentence says a number, to put in the place of one read back: of two figures or more, or an amount. In
    doubt it does not: "the blue one", "page 2"."""
    text = _plain(words)
    if _SURE_HAN.search(text):
        return True
    latin = _SPELLED.sub(_spelled, re.sub(f"[{_HAN_ONES}百千万]", " ", text))
    return any(value.kind or len(value.digits.lstrip("-")) >= 2 for value in _values(latin))


_YES = ("go ahead", "do it", "yes", "allow", "allow it", "approve", "confirm")
_YES_TOO = ("yeah", "yep", "ok", "okay", "sure", "fine", "alright", "all right")  # beside a yes, never alone
_YES_ZH = ("没问题", "可以", "确定", "允许", "同意", "确认", "批准", "確認", "確定", "允許")
_YES_TOO_ZH = ("好", "行", "是", "对", "對")
_BESIDE = {"please", "it", "that", "just", "then"}
_GO_ON = {"continue", "resume", "proceed", "keep", "going", "carry", "on"}
_ENGLISH_YES = _BESIDE | _GO_ON | {word for said in (*_YES, *_YES_TOO) for word in said.split()}
_HAN = re.compile(r"[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]")


def is_english_yes(words: str) -> bool:
    """Whether every Latin word belongs to an English yes or go-on ("OK", "Yes, go ahead"); "sí" and "vale" do not."""
    text = _plain(words).replace("\u2019", "'")
    return _ENGLISH_YES.issuperset(re.findall(r"[^\W\d_]+", _HAN.sub(" ", text)))


def is_yes(words: str) -> bool:
    """Whether the whole sentence is a clear yes to a number that was read back. Read here from the user's words and not
    left to the voice model, which does not know that a number is being asked about: a question, a digit, a no or any
    other word makes it no yes."""
    text = _plain(words).replace("\u2019", "'").strip()
    if "?" in text or re.search(r"[吗呢么嘛][\W_]*$", text) or any(ch.isdigit() for ch in text):
        return False
    han = "".join(_HAN.findall(text))
    if han:
        if re.search(r"[^\W\d_]", _HAN.sub(" ", text)):
            return False  # mixed languages
        return _only(re.sub("[啊呀的哦噢]", "", han), _YES_ZH, _YES_TOO_ZH, "")
    return _only(" ".join(w for w in re.findall(r"[a-z']+", text) if w not in _BESIDE), _YES, _YES_TOO, " ")


def _only(text: str, yes: tuple[str, ...], beside: tuple[str, ...], sep: str) -> bool:
    def left(of: tuple[str, ...]) -> str:
        rest = sep + text + sep
        for word in sorted(of, key=len, reverse=True):
            rest = rest.replace(sep + word + sep, sep)
        return rest.strip()
    return bool(text) and not left(yes + beside) and bool(left(beside))
