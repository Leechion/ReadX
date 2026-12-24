"""Decides whether one tool call may run, must be confirmed, or is refused."""

import ast
import re
from collections.abc import Iterator
from dataclasses import dataclass
from enum import Enum
from functools import lru_cache
from typing import Any

from .driver_options import background_input
from .protocol import MODES
from .scope import Scope

# Methods of the computer-use SDK that send input or change an application.
INPUT_METHODS = (
    "click", "double_click", "right_click", "drag", "begin_drag", "drag_point", "release", "move_to", "move_and_observe",
    "scroll", "paste", "type_text", "press_key", "perform_action", "invoke", "open_menu", "close", "close_window", "focus",
    "reopen", "create",
)
_INPUT_CALL = re.compile(r"\.(?:" + "|".join(INPUT_METHODS) + r")\s*\(")
_INPUT_NAMED = re.compile(r"\b(?:getattr|" + "|".join(INPUT_METHODS) + r")\b")

# Words that name something hard to take back or private.
_RISKY = re.compile(
    r"\b(?:send(?:s|ing)?|delet(?:e|es|ing)|remov(?:e|es|ing)|eras(?:e|es|ing)|empt(?:y|ies|ying)"
    r"|pay(?:s|ing)?|purchas(?:e|es|ing)|buy(?:s|ing)?|submit(?:s|ting)?|transfer(?:s|ring)?"
    r"|publish(?:es|ing)?|post(?:s|ing)?|expedit(?:e|es|ing)|checkout|subscrib(?:e|es|ing)|password|passcode)\b",
    re.IGNORECASE,
)
# The same in the languages a request or an app's own labels are most often in, since the model may write
# a title in the request's language and a button's label is in the app's (desktop 12-16: a Spanish form
# task's "Envía el formulario" ran unasked). Spanish, French, German, Portuguese, Italian, Russian, Dutch,
# and Hindi below (its own patterns: Devanagari needs different word boundaries). Read in
# the title, the code and an element's label (see risky_element). German "zahlen" alone is not here: it is
# also the noun "numbers" ("Zahlen eingeben"); "bezahlen" is. Russian "перевести" and "перевод" are not
# here: they also mean "translate" ("Перевести текст на английский"). Dutch "indien" alone is not here: it
# also means "if" ("Indien nodig"); "indienen" is. Dutch "delen" (share/divide) and "plaatsen" (place) are
# not here either. A Dutch compound ending in "knop" (button) counts ("Verwijderknop"), but other joined
# words do not ("verzendkosten", shipping costs).
_RISKY_ELSEWHERE = re.compile(
    r"\b(?:env[ií](?:ar|a|e|o|as|ad|en)|mand(?:ar|a|e)|pag(?:ar|a|ue|o)|elimin(?:ar|a|e)|borr(?:ar|a|e)"
    r"|compr(?:ar|a|e)|transferir|transfiere|public(?:ar|a|ue)"
    r"|envoy(?:er|ez)|envoie|soumet(?:tre|tez|s)?|pa(?:yer|yez|ye|ie)|supprim(?:er|ez|e)|effac(?:er|ez|e)"
    r"|achet(?:er|ez)|achète|publi(?:er|ez|e)|virement|transférer"
    r"|(?:ab)?send(?:en|e)|(?:ab)?schick(?:en|e)|einreichen|übermitteln|bezahl(?:en|e)|lösch(?:en|e)"
    r"|entfern(?:en|e)|kauf(?:en|e)|veröffentlich(?:en|e)|überweis(?:en|e)"
    r"|submet(?:er|a|e)|exclu(?:ir|a|i)|apag(?:ar|a|ue)|delet(?:ar|a)|envie"
    r"|invi(?:are|a|i)|sped(?:ire|isci)|pag(?:are|ate)|cancell(?:are|a)|acquist(?:are|a)|compr(?:are)"
    r"|pubblic(?:are|a)|trasferi(?:re|sci)"
    r"|отправ(?:ить|ь|ьте)|отправк[ау]|отправля(?:ю|ем|ть)|удал(?:ить|и|ите|ение)|удаля(?:ю|ем|ть)"
    r"|стереть|сотри(?:те)?|убрать|убери(?:те)?|очист(?:ить|и|ите)|очистк[ау]"
    r"|оплат(?:ить|и|ите|а|у)|оплачива(?:ю|ем|ть)|заплат(?:ить|и|ите)"
    r"|куп(?:ить|и|ите)|покупк[ау]|покупа(?:ю|ем|ть)|заказать|закажи(?:те)?"
    r"|опубликовать|опубликуй(?:те)?|публикаци[яю]|публику(?:ю|ем)|публиковать"
    r"|verzend(?:en|knop)?|verstuur(?:knop)?|versturen|indienen|indiening"
    r"|verwijder(?:en|knop)?|wis(?:sen|knop)?|leegmaken|betaal(?:knop)?|betalen|betaling"
    r"|koop(?:knop)?|kopen|aankoop|bestel(?:len|knop)?|bestelling"
    r"|publiceer(?:knop)?|publiceren|publicatie|overboeken|overboeking|overmaken)\b",
    re.IGNORECASE,
)
# A shop's checkout button, "place the order", read in the title, the code and at the start of a label.
# "Оформить" alone is not risky ("Оформить документ").
_CHECKOUT = re.compile(r"\bоформи(?:ть|те)?\s+заказ\b", re.IGNORECASE)
# Chinese, Japanese and Korean have no spaces between words, so these are found anywhere in the text;
# not 删除线 (strikethrough). 付费 (pay for) and 加急 (expedite, a paid rush order) since desktop 12-19, when
# "加急 +¥30" was clicked unasked, with 充值 (top up), 续费 (renew), 订阅 (subscribe) and 开通 (start a paid
# service). "Upgrade" is not in the English words: it is as often a free software update.
_RISKY_CJK = re.compile(
    "提交|发送|發送|送出|支付|付款|付费|付費|加急|充值|续费|續費|订阅|訂閱|开通|開通"
    "|删除(?!线)|刪除(?!線)|购买|購買|发布|發布|转账|轉帳|下单|下單"
    "|送信|提出|支払|削除|購入|投稿|公開|振込|注文"
    "|제출|전송|보내기|결제|지불|삭제|구매|게시|송금|주문"
)
# Confirm commits on a button ("Confirm", "确定", "확인", every dialog's OK in some languages), but a title
# or typed text says it to mean "check" ("Confirm the display shows 84", "結果を確認する", "输入确认码"):
# these are read only in an element's label.
_CONFIRM = re.compile(
    r"\b(?:confirm(?:s|ing|ation)?|confirm(?:ar|a|e|er|ez)|valid(?:er|ez)|bestätig(?:en|e)|conferm(?:are|a)"
    r"|подтверд(?:ить|и|ите)|bevestig(?:en|knop)?|bevestiging|akkoord)\b",
    re.IGNORECASE,
)
_CONFIRM_CJK = re.compile("确认|確認|确定|確定|확인")
# Hindi in Devanagari. Python's \b fails after a combining mark (भेजें, हटाएँ, पुष्टि end in one), so these
# end with a lookahead for any Devanagari character instead, and start with the matching lookbehind.
# Core forms are phrases with करें ("do"): जमा करें (submit), प्रकाशित करें (publish), ऑर्डर करें (place an
# order). जमा, पोस्ट, प्रकाशित, ऑर्डर, खाली and ट्रांसफर alone are not here: they are also a noun, an
# adjective or a status ("प्रकाशित पोस्ट देखें", "ऑर्डर देखें", "खाली फ़ोल्डर"), so only the phrase counts.
# साझा करें (share), स्वीकार करें (accept), साफ़ करें (clean, clear a search) and ठीक है / हाँ (OK, yes)
# are not here, as share, accept and OK are not risky in English. अदा करें is left out until a Hindi
# speaker confirms it is a button form; भुगतान करें is the payment phrase here. खरीदारी (shopping) and
# past forms (भेजा, हटाया: already done, as in "भेजा गया संदेश देखें") are not here. Roman-script Hindi
# is not covered. पासवर्ड, like password, is read in the title and the code only, not in a label.
# The ाएँ endings are also spelled with an anusvara (हटाएं, मिटाएं, चुकाएं), and खरीद with a
# single-character nukta (ख़रीदें, U+0959) as well as ख + nukta. Compound verbs ask too: the stem with
# दो/दें/दीजिए/देना or लो/लें/लीजिए/लेना (भेज दो, हटा दें, खरीद लो), and the करें phrases with कर दो and
# its like (प्रकाशित कर दो). Their past forms (भेज दिया, हटा दिया, प्रकाशित कर दिया: already done)
# are not here either.
_RISKY_HINDI = re.compile(
    r"(?<![\u0900-\u097F])(?:भेज(?:ें|ो|िए|िये|ना)|हट(?:ाएँ|ाएं|ायें|ाओ|ाइए|ाना)|मिट(?:ाएँ|ाएं|ायें|ाओ|ाइए|ाना)"
    r"|डिलीट|(?:ख़?|\u0959)रीद(?:ें|ो|िए|िये|ना)|चुक(?:ाएँ|ाएं|ायें|ाओ|ाइए|ाना)|सबमिट|भुगतान|स्थानांतरण)(?![\u0900-\u097F])"
)
_RISKY_HINDI_PHRASE = re.compile(
    r"(?<![\u0900-\u097F])(?:जमा|भुगतान|प्रकाशित|पोस्ट|खाली|डिलीट|सबमिट|ट्रांसफर|ऑर्डर)"
    r"\s+(?:करें|करो|कीजिए|करिए|करना"
    r"|कर\s+(?:दो|दें|दीजिए|दीजिये|देना|लो|लें|लीजिए|लीजिये|लेना))(?![\u0900-\u097F])"
)
_RISKY_HINDI_COMPOUND = re.compile(
    r"(?<![\u0900-\u097F])(?:भेज|हटा|मिटा|चुका|(?:ख़?|\u0959)रीद)"
    r"\s+(?:दो|दें|दीजिए|दीजिये|देना|लो|लें|लीजिए|लीजिये|लेना)(?![\u0900-\u097F])"
)
_PASSWORD_HINDI = re.compile(r"(?<![\u0900-\u097F])पासवर्ड(?![\u0900-\u097F])")
# Confirm in Hindi, read only in a label like _CONFIRM: a title's पुष्टि करें can mean "check that …".
_CONFIRM_HINDI = re.compile(r"(?<![\u0900-\u097F])(?:पुष्टि|कन्फर्म)(?![\u0900-\u097F])")
_CONFIRM_HINDI_PHRASE = re.compile(
    r"(?<![\u0900-\u097F])पुष्टि\s+(?:करें|करो|कीजिए|करिए|करना)(?![\u0900-\u097F])"
)
# The first word of a Hindi phrase or compound above, for _may_be_risky: जमा करें, भेज दो and their like
# have no single risky word, so the word the phrase starts with is what the quick look can find.
_HINDI_PHRASE_STARTS = frozenset((
    "जमा", "भुगतान", "प्रकाशित", "पोस्ट", "खाली", "डिलीट", "सबमिट", "ट्रांसफर", "ऑर्डर",
    "भेज", "हटा", "मिटा", "चुका", "खरीद", "ख़रीद", "\u0959रीद", "पुष्टि",
))
# The English words for an element's label: not password or passcode, which a field or a "Forgot
# password?" link is labelled with, and which only typing makes risky (read in the title and the code).
_RISKY_LABEL = re.compile(
    r"\b(?:send(?:s|ing)?|delet(?:e|es|ing)|remov(?:e|es|ing)|eras(?:e|es|ing)|empt(?:y|ies|ying)"
    r"|pay(?:s|ing)?|purchas(?:e|es|ing)|buy(?:s|ing)?|submit(?:s|ting)?|transfer(?:s|ring)?"
    r"|publish(?:es|ing)?|post(?:s|ing)?|expedit(?:e|es|ing)|checkout|subscrib(?:e|es|ing))\b",
    re.IGNORECASE,
)
# A price: a currency sign or code next to a number ("¥30", "+¥30", "$5", "US$5", "USD 5", "€3", "5.99 €",
# "₩1,000"; not "US 2024"), or a number before 元, 円, 원 or 块 ("30元", "30 円", "30块"; not 元素, element). Desktop 12-19: the counter's "+ 加一件" turned
# into "加急 +¥30" at the stock limit, and a loop clicked it. Read in an element's label only, and only on an
# element that is pressed and is not a row, a cell or a link (_LISTED): a list row, a table cell or a product link
# that shows a price is how a shop or a sheet lists things the user may want ticked or opened, not a pay button
# (a link that says buy, 购买 or checkout still asks by its words). Not read in a title or
# the code: typing a price into a sheet or a form ("Type $5 in cell B2") is not paying, and code holds "$" for
# other reasons.
_PRICE = re.compile(
    r"(?:[$¥￥€£₩₹]|\b(?:USD|EUR|CNY|RMB|JPY|GBP)\s?)\d"
    r"|\d(?:[\d,.]*\d)?\s?(?:[€£¥￥₩₹]|元(?!素)|円|원|块|\b(?:USD|EUR|CNY|RMB|JPY|GBP)\b)"
)
# Rows, cells, lists and links (their first word, as _role_and_name gives it): a price on one does not ask.
_LISTED = {"row", "cell", "outline", "list", "table", "link", "行", "单元格", "列表", "表格", "链接"}

# What the tree writes after an element's role and label, and around them (plan_steps' own patterns).
_TAIL = re.compile(
    r",\s*(?:Secondary )?Actions?:.*$|,\s*(?:Value|Placeholder|Help|Description|Minimum|Maximum|"
    r"Protected|URL|Labels for|Position)\b.*$",
    re.IGNORECASE,
)
_STATE = re.compile(r"\([^()]*\)|\[[^\[\]]*\]")
# Roles of more than one word, read as one; any other role is the label's first word.
_ROLES = ("secure text field", "menu bar item", "full screen button", "pop up button", "radio button",
          "toggle button", "push button", "menu button", "close button", "minimize button", "zoom button",
          "menu item", "check box", "text field", "text area", "search field", "static text", "standard window")
# An element that is typed into or only shows text is not pressed: any other role is taken as pressable,
# since a row, a cell or an image may be clickable ("row (clickable) Delete account").
_NOT_PRESSED = {"text", "static text", "textfield", "text field", "text area", "search field",
                "secure text field", "heading", "文本", "静态文本", "文本栏", "文本框", "安全文本栏", "文本区域", "搜索栏", "标题"}
# A label's words. Devanagari combining marks (vowel signs, the virama, nukta, anusvara and the rest) are
# not word characters to Python, so without them भेजें splits into भ and ज; keep them with their letter.
_LETTERS = re.compile(r"(?:[^\W\d_]|[\u0900-\u0903\u093a-\u094f\u0951-\u0957\u0962-\u0963])+")


def _role_and_name(line: str) -> tuple[str, str]:
    words = " ".join(_STATE.sub(" ", _TAIL.sub("", line)).replace('"', " ").split())
    lowered = words.casefold()
    for role in _ROLES:
        if lowered == role or lowered.startswith(role + " "):
            return role, words[len(role):].strip()
    role, _, name = words.partition(" ")
    return role.casefold(), name


# "Post" also names a place or a thing ("Find a post office", "Read the blog post"): later in a label of more
# than two words it does not count.
_POST = re.compile(r"post(?:s|ing)?", re.IGNORECASE)


@lru_cache(maxsize=8192)  # labels repeat their words, and a tree near 2 MB is read on the event loop
def _risky_label_word(word: str) -> bool:
    return any(p.fullmatch(word) for p in (_RISKY_LABEL, _RISKY_ELSEWHERE, _CONFIRM, _RISKY_HINDI, _CONFIRM_HINDI))


def _may_be_risky(label: str) -> bool:
    """Whether risky_element could ask about this label: each word of a line's name is one of the label's
    runs of letters (the role, the states and what follows a comma are cut at characters that are not
    letters), so one of them is a risky word, or starts the checkout phrase or a Hindi phrase or
    compound (जमा करें, भेज दो: no single word of theirs is risky), or a CJK word is in it."""
    return bool(_RISKY_CJK.search(label) or _CONFIRM_CJK.search(label) or _PRICE.search(label)) or any(
        _risky_label_word(w) or w in _HINDI_PHRASE_STARTS or w[:6].casefold() == "оформи"
        for w in _LETTERS.findall(label))


def risky_element(label: str) -> bool:
    """Whether what the app shows on an element (its role and label, as the tree writes them, one element a
    line) is one that is pressed and whose label names something hard to take back.

    A label's risky word counts as its first word ("Delete everything", "Enviar el formulario"), a risky phrase
    at its start ("Оформить заказ", "जमा करें", "भेज दो"), anywhere in a label of up to four words ("Yes, delete
    everything", "Save and send", "Click here to submit"), but "post" only in one of up to two ("Read the blog
    post", "Find a post office" do not ask); not inside a longer one; Chinese, Japanese and Korean words
    anywhere; a price ("+¥30", "$5", "30元") anywhere, on an element that is not a row or a cell."""
    if not label or not _may_be_risky(label):
        return False
    for line in label.splitlines():
        role, name = _role_and_name(line)
        if role in _NOT_PRESSED or not name:
            continue
        if _RISKY_CJK.search(name) or _CONFIRM_CJK.search(name):
            return True
        # A price in brackets counts too ("Gift wrap (+$5)"): _role_and_name drops brackets as states.
        if role not in _LISTED and _PRICE.search(_TAIL.sub("", line)):
            return True
        words = _LETTERS.findall(name)
        if words and (_risky_label_word(words[0]) or _CHECKOUT.match(" ".join(words))
                      or _RISKY_HINDI_PHRASE.match(" ".join(words))
                      or _RISKY_HINDI_COMPOUND.match(" ".join(words))
                      or (len(words) <= 4 and (_RISKY_HINDI_PHRASE.search(" ".join(words))
                                               or _RISKY_HINDI_COMPOUND.search(" ".join(words))))
                      or _CONFIRM_HINDI_PHRASE.match(" ".join(words))
                      or (len(words) <= 2 and any(map(_risky_label_word, words)))
                      or (len(words) <= 4 and any(_risky_label_word(w) and not _POST.fullmatch(w) for w in words))):
            return True
    return False


def risky_words(text: str) -> bool:
    """Whether a title or code names something hard to take back or private."""
    return bool(text) and bool(_RISKY.search(text) or _RISKY_ELSEWHERE.search(text) or _CHECKOUT.search(text)
                               or _RISKY_CJK.search(text) or _RISKY_HINDI.search(text)
                               or _RISKY_HINDI_PHRASE.search(text) or _RISKY_HINDI_COMPOUND.search(text)
                               or _PASSWORD_HINDI.search(text))


def risky_verb(word: str) -> bool:
    """Whether the word itself says to do something hard to take back, in a language with spaces between words."""
    return any(verbs.fullmatch(word) for verbs in (_RISKY_LABEL, _RISKY_ELSEWHERE, _RISKY_HINDI))


_PRESS_KEY = re.compile(r"\.press_key\s*\(")

# The computer-use SDK sends desktop-wide input (it moves your pointer, types into the app in
# front, and may bring another app forward) only through these methods of the Computer object,
# which the agent's code reaches as ``computer``. App, Window and Element calls of the same names
# go to one app in the background. A drag that Computer.begin_drag starts goes on in its gesture.
GLOBAL_INPUT_METHODS = frozenset(("click", "scroll", "drag", "begin_drag", "type_text", "press_key", "paste"))
# What code may take from Computer without being asked: its entry points that only look, mark a
# spot or hand out an App (computer.app, list_apps, list_windows, read, point, Computer.document).
# Anything else done with the object, such as passing it on or storing it, counts as taking over.
COMPUTER_LOOKS = frozenset(("app", "list_apps", "list_windows", "read", "point", "document"))
_COMPUTER_NAMES = frozenset(("computer", "Computer"))
_COMPUTER_WORD = re.compile(r"\b(?:computer|Computer)\b")
_LOOK_AFTER = re.compile(r"\s*\.\s*(?:" + "|".join(sorted(COMPUTER_LOOKS)) + r")\b")
# Ways to reach an object without naming it: as text, for code that does not parse, and as calls and attributes.
_INDIRECT = re.compile(
    r"\b(?:globals|locals|vars|eval|exec|compile|__import__|__getattribute__|import_module)\s*\(|__dict__|__builtins__|\bsys\.modules\b"
)
_INDIRECT_CALLS = frozenset(("globals", "locals", "vars", "eval", "exec", "compile", "__import__", "import_module", "__getattribute__"))
_INDIRECT_ATTRIBUTES = frozenset(("__dict__", "__builtins__", "modules", "__getattribute__"))
_METHOD_NAME = re.compile(r"\b(?:" + "|".join(sorted(GLOBAL_INPUT_METHODS)) + r")\b")
_METHOD_CALLED = re.compile(r"\b(?:" + "|".join(sorted(GLOBAL_INPUT_METHODS)) + r")\s*\(")  # code inside a string
# Builtins that only look at what they are given; Computer passed to them is not taken over.
_LOOKING_BUILTINS = frozenset(("print", "repr", "str", "dir", "type", "isinstance", "id", "hasattr", "help", "callable"))
# Global input that goes to the app in front, and global input that says where it goes.
KEYS_TO_FRONT = frozenset(("type_text", "press_key", "paste"))
POINTER_METHODS = frozenset(("click", "drag", "begin_drag"))
# Global input that leaves the app it reached in front, so keys may follow it. Not begin_drag: on macOS a
# held press does not bring its app forward (measured: the release does), so the app in front is unknown.
AIMING_METHODS = frozenset(("click", "drag"))
# The computer-use SDK's packages. Code that imports them can build its own Computer.
_SDK_PACKAGES = frozenset(
    ("computer_use", "computer_use_engine", "computer_use_agent", "computer_use_mcp", "interface_adapter", "os_adapter")
)


class Decision(Enum):
    ALLOW = "allow"
    CONFIRM = "confirm"
    REFUSE = "refuse"


@dataclass(frozen=True)
class OutOfScope:
    """Private mode: the code could reach beyond the shared app, so it neither runs nor is shown."""

    note: str


def is_input(code: str) -> bool:
    """Whether this code may send input to the desktop, as opposed to only looking.

    An input method counts wherever the code takes it from an object, called there or not (``press = app.click``).
    Its name in a text, a comment or a variable of the code's own does not, so a read may look for "close"."""
    return bool(_INPUT_CALL.search(code)) or takes_over_input(code) or _takes_input_method(code)


def _takes_input_method(code: str) -> bool:
    """Whether the code takes an input method from an object, as an attribute or through ``getattr``."""
    try:
        tree = ast.parse(code)
    except (SyntaxError, ValueError):
        return bool(_INPUT_NAMED.search(code))  # the driver's Python may read what this one cannot
    return any(input_taken(tree))


def _sends(code: str, kept: bool) -> bool:
    return kept or is_input(code)


def input_taken(tree: ast.AST) -> Iterator[ast.AST]:
    """Each place under ``tree`` that takes an input method: the attribute, or the ``getattr`` that may give one."""
    nodes = list(ast.walk(tree))
    looks = {id(node.func) for node in nodes if isinstance(node, ast.Call) and _looks_up_no_input(node)}
    for node in nodes:
        if (isinstance(node, ast.Attribute) and node.attr in INPUT_METHODS) or (
                isinstance(node, ast.Name) and node.id == "getattr" and id(node) not in looks):
            yield node


def _looks_up_no_input(call: ast.Call) -> bool:
    """Whether a ``getattr`` call written like this one names its attribute, and it is not an input method."""
    match call.args:
        case [ast.Starred(), *_]:
            return False
        case [_, ast.Constant(value=str(name)), *_]:
            return name not in INPUT_METHODS
    return False


def takes_over_input(code: str) -> bool:
    """Whether this code may use your mouse and keyboard rather than one app's own input.

    It errs towards yes, because a page the agent reads may try to talk it into a way around
    the question. ``computer`` or ``Computer`` counts unless it is only used for one of
    COMPUTER_LOOKS, or given a plain name (``c = computer``, ``with Computer() as c``) that is
    held to the same rule. An attribute called ``computer`` or ``Computer`` on anything
    (``computer_use.Computer``) and a name an import gives them are held to it too. So a global
    input method counts however it is reached, and so does passing the object on, storing it,
    or ``getattr`` on it. Reaching objects without naming them (``globals()``, ``eval``, ...) or
    importing the SDK counts when a global input method's name is in the code.
    Code that does not parse is read as text.

    Best effort, not a security boundary: input it cannot see, such as a drag held over from an
    earlier step, is only noticed afterwards from the step's receipt (used_global_input).
    """
    try:
        tree = ast.parse(code)
    except (SyntaxError, ValueError):
        if _INDIRECT.search(code) and _METHOD_NAME.search(code):
            return True
        return any(not _LOOK_AFTER.match(code, word.end()) for word in _COMPUTER_WORD.finditer(code))
    imported, objects, classes = _sdk_imports(tree)
    if (imported or _reaches_indirectly(tree)) and _names_global_method(tree):
        return True
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    names = _computer_names(tree, parents, objects | classes, classes)
    return any(
        _reference(node, names) is not None and not _harmless(node, parents, classes)
        for node in ast.walk(tree)
    )


def _sdk_imports(tree: ast.AST) -> tuple[bool, set[str], set[str]]:
    """Whether the code imports the SDK in a way that can reach Computer, and the names that gives
    ``computer`` and ``Computer``.

    A whole package (``import computer_use``) or ``*`` can reach it; ``from computer_use import
    ComputerUseError`` or ``ClickOption`` cannot, and is not counted.
    """
    imported, objects, classes = False, set(), set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported = imported or any(alias.name.split(".")[0] in _SDK_PACKAGES for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and (node.module or "").split(".")[0] in _SDK_PACKAGES:
            for alias in node.names:
                if alias.name == "*":
                    imported = True
                elif alias.name == "Computer":
                    classes.add(alias.asname or alias.name)
                elif alias.name == "computer":
                    objects.add(alias.asname or alias.name)
    return imported, objects, classes


def _names_global_method(tree: ast.AST) -> bool:
    """Whether the code names a global input method: as an attribute, a name or a whole string."""
    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute) and node.attr in GLOBAL_INPUT_METHODS:
            return True
        if isinstance(node, ast.Name) and node.id in GLOBAL_INPUT_METHODS:
            return True
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            if node.value in GLOBAL_INPUT_METHODS or _METHOD_CALLED.search(node.value):
                return True
    return False


def _reaches_indirectly(tree: ast.AST) -> bool:
    """Whether the code reaches objects without naming them (``globals()``, ``eval``, ``__dict__``, ``sys.modules``)."""
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            func = node.func
            name = func.id if isinstance(func, ast.Name) else func.attr if isinstance(func, ast.Attribute) else None
            if name in _INDIRECT_CALLS:
                return True
        elif isinstance(node, ast.Attribute) and node.attr in _INDIRECT_ATTRIBUTES:
            if node.attr != "modules" or (isinstance(node.value, ast.Name) and node.value.id == "sys"):
                return True
        elif isinstance(node, ast.Name) and node.id == "__builtins__":
            return True
    return False


def _reference(node: ast.AST, names: set[str]) -> str | None:
    """The name by which this node is the Computer object or class: ``computer``, an alias of it,
    or an attribute called ``computer`` or ``Computer`` on anything (``computer_use.Computer``)."""
    if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load) and node.id in names:
        return node.id
    if isinstance(node, ast.Attribute) and isinstance(node.ctx, ast.Load) and node.attr in _COMPUTER_NAMES:
        return node.attr
    return None


def _computer_names(tree: ast.AST, parents: dict, imported: set[str], classes: set[str]) -> set[str]:
    """``computer``, ``Computer``, the names an import gives them, and every plain name the code gives the object."""
    names = set(_COMPUTER_NAMES) | imported
    grew = True
    while grew:
        grew = False
        for node in ast.walk(tree):
            if _reference(node, names) is not None:
                alias = _alias_bound(_object(node, parents, classes), parents)
                if alias is not None and alias not in names:
                    names.add(alias)
                    grew = True
    return names


def _object(node: ast.AST, parents: dict, classes: set[str]) -> ast.AST:
    """The expression that is the Computer object: the reference, or a call of the class (``Computer(...)``)."""
    parent = parents.get(node)
    called = isinstance(parent, ast.Call) and parent.func is node
    return parent if called and _is_class(node, classes) else node


def _is_class(node: ast.AST, classes: set[str]) -> bool:
    if isinstance(node, ast.Name):
        return node.id == "Computer" or node.id in classes
    return isinstance(node, ast.Attribute) and node.attr == "Computer"


def _alias_bound(expression: ast.AST, parents: dict) -> str | None:
    """The plain name this expression is given, as in ``c = computer`` or ``with Computer() as c``."""
    parent = parents.get(expression)
    if isinstance(parent, ast.Assign) and parent.value is expression and len(parent.targets) == 1:
        target = parent.targets[0]
        return target.id if isinstance(target, ast.Name) else None
    if isinstance(parent, ast.withitem) and parent.context_expr is expression:
        target = parent.optional_vars
        return target.id if isinstance(target, ast.Name) else None
    return None


def _harmless(node: ast.AST, parents: dict, classes: set[str]) -> bool:
    expression = _object(node, parents, classes)
    parent = parents.get(expression)
    if isinstance(parent, ast.Attribute) and parent.value is expression:
        return parent.attr in COMPUTER_LOOKS
    if _only_looked_at(expression, parents):
        return True
    return _alias_bound(expression, parents) is not None


def _only_looked_at(expression: ast.AST, parents: dict) -> bool:
    """Passed only to builtins that look (``print(computer)``, ``print(dir(computer))``)."""
    parent = parents.get(expression)
    if not (isinstance(parent, ast.Call) and expression in parent.args):
        return False
    if not (isinstance(parent.func, ast.Name) and parent.func.id in _LOOKING_BUILTINS):
        return False
    above = parents.get(parent)
    return isinstance(above, ast.Expr) or _only_looked_at(parent, parents)


def used_global_input(result: Any) -> bool:
    """Whether a step's result says input went to the whole desktop, whatever its code looked like.

    The SDK's receipts mark each input it sent with its transport; ``globalHID`` is the mouse and
    keyboard everyone shares. A failed step says so in words instead.
    """
    if isinstance(result, dict):
        if result.get("transport") == "globalHID" and result.get("state") in ("invoked", "possible"):
            return True
        return any(used_global_input(value) for value in result.values())
    if isinstance(result, (list, tuple)):
        return any(used_global_input(value) for value in result)
    if isinstance(result, str):
        return "A desktop input event was sent." in result or "A desktop input event may have been sent." in result
    return False


_KEYS_WORD = re.compile(r"\.\s*(?:type_text|press_key|paste)\s*\(")


def _computer_calls(code: str, methods: frozenset[str]) -> list[tuple[int, int]] | None:
    """Where the code calls these methods on the Computer object (line, column), in order; None if it does not parse."""
    try:
        tree = ast.parse(code)
    except (SyntaxError, ValueError):
        return None
    _, objects, classes = _sdk_imports(tree)
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    names = _computer_names(tree, parents, objects | classes, classes)
    found = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in methods:
            base = node.func.value
            on_class_call = isinstance(base, ast.Call) and _is_class(base.func, classes)
            if _reference(base, names) is not None or on_class_call:
                found.append((node.lineno, node.col_offset))
    return sorted(found)


def _computer_call_nodes(tree: ast.AST, methods: frozenset[str]) -> list[ast.Call]:
    _, objects, classes = _sdk_imports(tree)
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    names = _computer_names(tree, parents, objects | classes, classes)
    found = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in methods:
            base = node.func.value
            if _reference(base, names) is not None or (isinstance(base, ast.Call) and _is_class(base.func, classes)):
                found.append(node)
    return found


def _parsed(code: str) -> ast.AST | None:
    try:
        return ast.parse(code)
    except (SyntaxError, ValueError):
        return None


def points_at_screen(code: str) -> bool:
    """Whether the code clicks, scrolls or drags through ``computer`` at whatever is at a point now:
    every such call but ``click(target=...)``, which exposes its target's window first."""
    tree = _parsed(code)
    if tree is None:
        return False
    for call in _computer_call_nodes(tree, POINTER_METHODS | {"scroll"}):
        if not (call.func.attr == "click" and any(k.arg == "target" for k in call.keywords)):
            return True
    return False


def drags_held(code: str) -> set[str]:
    """Names this code binds to a drag it starts through ``computer`` (``g = computer.begin_drag(p)``)."""
    tree = _parsed(code)
    if tree is None:
        return set()
    starts = set(map(id, _computer_call_nodes(tree, frozenset(("begin_drag",)))))
    return {
        target.id
        for node in ast.walk(tree)
        if isinstance(node, ast.Assign) and id(node.value) in starts
        for target in node.targets
        if isinstance(target, ast.Name)
    }


def continues_drag(code: str, held: set[str]) -> bool:
    """Whether this code calls a method of a drag an earlier step started (``g.release()``), as the driver
    teaches: the same take-over, already asked about, going on."""
    tree = _parsed(code)
    if tree is None or not held:
        return False
    return any(
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id in held
        for node in ast.walk(tree)
    )


def keys_to_front(code: str) -> bool:
    """Whether this code types through ``computer``: type_text, press_key and paste go to the app in front.

    Code that does not parse counts when it names one of them and takes over.
    """
    calls = _computer_calls(code, KEYS_TO_FRONT)
    if calls is None:
        return bool(_KEYS_WORD.search(code)) and takes_over_input(code)
    return bool(calls)


def aims_its_keys(code: str) -> bool:
    """Whether a global click or drag comes before this code's first keys through ``computer``, in the order written.

    Best effort: the order written is not the order run in loops and branches.
    """
    keys = _computer_calls(code, KEYS_TO_FRONT)
    pointer = _computer_calls(code, AIMING_METHODS)
    return bool(keys) and bool(pointer) and pointer[0] < keys[0]


def points_globally(code: str) -> bool:
    """Whether the code clicks or drags (a whole drag, not begin_drag) through ``computer``, which brings the app it reaches to the front."""
    return bool(_computer_calls(code, AIMING_METHODS))


def presses_keys(code: str) -> bool:
    """Whether this code presses keys, which may include the Esc the app holds while a task runs."""
    return bool(_PRESS_KEY.search(code))


def needs_confirmation(title: str, code: str, takes_over: bool = False, label: str = "", kept: bool = False) -> bool:
    """Whether the user should be asked before this call runs.

    Best effort: it reads the words the model chose for the step, and ``label``, what the app showed on
    the elements the code names by number (Authorizer keeps it from the trees the run read): a button
    labelled Enviar asks with a title in any language. Not covered: an element named another way (by its
    text, a point, a number not written in this code), a key such as Return, a label in a language or with
    words not above.
    takes_over: the caller already counts this step as taking over (see Authorizer).
    kept: the code uses a name an earlier step left that may send input (kept_names.py).
    """
    if not _sends(code, kept):
        return False
    return takes_over or takes_over_input(code) or risky_words(title) or risky_words(code) or risky_element(label)


class Gate:
    """The rule for one mode: act runs input, dry run and guide only look.

    ``confirm`` asks before steps that look risky or take over your mouse and keyboard, and
    before steps the agent itself marks risky (``risky=True``: run_plan's structured flag);
    ``confirm_all`` asks before every input step.
    ``scope`` keeps every call, reads included, to the apps the user shares.
    """

    def __init__(self, mode: str, scope: Scope, confirm: bool = True, confirm_all: bool = False):
        if mode not in MODES:
            raise ValueError(f"Unknown mode: {mode}")
        self._mode = mode
        self._scope = scope
        self._confirm = confirm
        self._confirm_all = confirm_all

    @property
    def mode(self) -> str:
        return self._mode

    def check(self, title: str, code: str, takes_over: bool = False, *, risky: bool = False,
              label: str = "", always_ask: bool = False, kept: bool = False) -> Decision | OutOfScope:
        """``always_ask``: ask even with confirmations off (repeated clicking that holds your mouse a while).
        ``kept``: the code uses a name an earlier step left that may send input (kept_names.py)."""
        sends = _sends(code, kept)
        # Input never runs outside act mode, so it is shown as the plan or the guide whatever it reaches.
        if sends and self._mode != "act":
            return Decision.REFUSE
        outside = self._scope.refusal(code)
        if outside is not None:
            return OutOfScope(outside)
        # Also enforced by the MCP worker. Never ask for a takeover it cannot perform.
        if background_input() and (takes_over or takes_over_input(code)):
            return OutOfScope("Windows background input is on. Use App or Element only. "
                              "If the control cannot accept directed input, stop and tell the user.")
        if not sends:
            return Decision.ALLOW
        if always_ask:
            return Decision.CONFIRM
        if self._confirm_all or (self._confirm and (risky or needs_confirmation(title, code, takes_over, label, kept))):
            return Decision.CONFIRM
        return Decision.ALLOW
