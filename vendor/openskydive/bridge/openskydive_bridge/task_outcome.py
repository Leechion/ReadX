"""Check observable goals against driver output, independently of the model's final prose.

Only handle unambiguous forms. Never use an observation to grant permission or replay input.
"""
import ast
import copy
import re
import sys
from collections import Counter
from collections.abc import Iterator
from typing import NamedTuple

from .element_labels import MAX_TEXT, result_text, without_element_reads
from .gate import input_taken
from .plan_steps import caption_fields
from .quoted_text import closed_quotes
from .voice_numbers import han_digits, joined_signs

_BOX = re.compile(r'\b(\d{1,8}) \[([ xX✓])\] checkbox ([^,|\n]{1,100})')
_POPUP = re.compile(r'\bpop up button ([^,|\n]{1,100}), Value: ([^,|\n]{1,100})')
_FIELD = re.compile(r'\btext field (?:\([^\n)]{1,100}\) )?([^,|\n]{1,80}), Value: ([^|\n]{0,500}?)'
                    r'(?=, (?:Selected text|Actions):|$)', re.M)
_EDIT = re.compile(r'替换|改为|改成|换成|填成|填为|修改|编辑|填写|填入|输入|写入|勾选|选中|取消选择|(?:方式|选项|下拉框)(?:切换到|设为)'
                   r'|\b(?:edit|replace|fill|type|check|uncheck)\b', re.I)
_ACTIONS = {
    "save": r'保存|另存为|存储|\bsave\b',
    "submit": r'提交|\bsubmit\b',
    "send": r'发送|\bsend\b',
    "overwrite": r'覆盖|\boverwrite\b',
}
_BUTTON = re.compile(r'(?:^|\b(\d{1,8}) )(?:button|按钮|menu item) ([^,|\n]{1,80})', re.I | re.M)
_VERB = "(?:" + "|".join(_ACTIONS.values()) + ")"
_CLICK = r'\s*(?:点击?|按下|click)?\s*[“"]?'
# A single negation can govern several actions: "不要提交或发送", "don't save or submit".
_NEGATIVE = (r"(?:不(?:要|用|能|必|需要|允许)?|别|禁止|勿|不要再|do not|don['’]t|without|never)"
             + r'(?:' + _CLICK + _VERB + r'[”"]?\s*(?:、|或者|或|以及|和|与|and|or)){0,3}' + _CLICK)
_ACTION_ONLY = re.compile(r"(?:(?:but|and|then|now|please|但|也|请|并且?|然后|现在|再)\s*)*(?:" + _NEGATIVE + "|" + _CLICK + ")" + _VERB
                          + r'[”"]?\s*(?:it|them|它|吧|了|按钮|button)?', re.I)
_NAMES = {"save": "保存", "submit": "提交", "send": "发送", "overwrite": "覆盖"}
_SAVE_KEY = re.compile(r'(?:cmd|command|ctrl|control)\+(?:shift\+)?s\b', re.I)
_ENTERS = re.compile(r'(改成|改为|替换为|换成|填成|填为|填写为|输入|填写|填入|写入|type|fill)\s*(?=[“"])', re.I)
_QUOTE = re.compile(r'[“"][^”"\n]*(?P<closed>[”"]?)')


def _actions(label: str, saving: bool) -> set[str]:
    # macOS uses Replace on the file overwrite sheet, but editors also have a text Replace button.
    if saving and re.fullmatch(r'替换|取代|replace', label.strip(), re.I):
        return {"overwrite"}
    # A single button can both save and submit.
    parts = re.split(r'\s*(?:并且|并|和|及|&|/|\band\b)\s*', label.strip(), flags=re.I)
    return {name for name, pattern in _ACTIONS.items() if any(re.match(pattern, part, re.I) for part in parts)}
_CALC = re.compile(r'(?<![.\d-])(\d{1,10}|当前(?:显示的)?(?:数字|数值|结果))\s*(加|减|乘以?|[+×*-])\s*(\d{1,10})(?![.\d])')
_DIGIT = re.compile(r'\b(\d{1,8}) (?:button|按钮) ([0-9])(?=\s|,|$)')
_OPERATOR = re.compile(r'\b(\d{1,8}) (?:button|按钮) (?:加|减|乘|[+×−-])(?=\s|,|$)')
_EQUALS = re.compile(r'\b(\d{1,8}) (?:button|按钮) (?:等于|=|Equals)(?=\s|,|$)')
_DIGIT_TITLE = re.compile(r'(?:点击|按下|click|press)\s*(?:数字键?|digit|button)?\s*[“"]?([0-9])[”"]?\s*(?:按钮)?[.。]?', re.I)
_DISPLAY = re.compile(r'^[+~]?[ \t]*\d+ text ([-+×*0-9,.\u00a0\u202f]+)[ \t]*$', re.M)
# Only remove separators from complete thousands groups. A comma can be a decimal mark.
_GROUP = re.compile(r'(?<![\d.,\u00a0\u202f])\d{1,3}([,\u00a0\u202f])\d{3}(?:\1\d{3})*(?![\d.,\u00a0\u202f])')
_CALC_TEXT = re.compile(r'^[+~]?[ \t]*\d+ text ([^\n]*\d[^\n]*)$', re.M)
_NUMBER = re.compile(r"\d+(?:\.\d+)?")
_HAN = "[零〇一二两三四五六七八九十百千万]+"
_THEN = r"(?:(?:再|然后|接着)\s*)*"
_SIGN = r"(?:[-+−×*xX÷/]|[加减][上去掉]?|[乘除]以?)[\s(（]*[-−负]?"
# Digits, or a Chinese numeral that is a number by itself: not the 一 in 一共 or 加一行.
_FIGURE = (r"(?:\d+(?:[.,]\d+)*|当前(?:显示的)?(?:数字|数值|结果)"
           rf"|{_HAN}(?:点{_HAN})?(?=$|[^一-龥]|[加减乘除再的是得吧吗呢]|然后|接着|等于))")
# From the start of a number only, so that the work grows with the length of the request.
_LONGER = re.compile(rf"(?<![\d零〇一二两三四五六七八九十百千万])(?<!\d[.,]){_FIGURE}[\s)）]*{_SIGN}{_FIGURE}(?:[\s)）]*(?:[,，]\s*)?{_THEN}{_SIGN}{_FIGURE})+")
_OP = {"加": "+", "减": "-", "乘以": "×", "乘": "×", "*": "×"}


# Don't split quoted text (which can itself look like an instruction) or a number like 1,000.
_BREAK = re.compile(r'[。；;！？!?\n]|(?<!\d)[,，]|[,，](?!\d)'
                    r'|(?:并且?|然后|后再?|再)(?=把|将|取消|勾选|选中|点击|保存|提交|发送)')
_BOUNDARY = re.compile(_QUOTE.pattern + '|' + _BREAK.pattern)
_SET = re.compile(r'(?:把|将)?\s*([“"][^”"\n]{1,100}[”"](?:栏|字段|输入框)?|[^“”"\n]{1,100}?)'
                  r'(?:里?的(?:原有?|旧)?(?:内容|值|文字))?(?:全部)?\s*'
                  r'(替换为|改为|改成|换成|填写为|填成|填为|填入|填(?=\s)|切换到|设为)\s*'
                  r'(?:[“"]([^”"\n]{1,400})[”"]|(?:纯)?英文\s+([A-Za-z ]+)(?:（[^）]*）)?|([^“”"\n]{1,400}))')
_CHECK = re.compile(r'(取消\s*)?(勾选|选中|选择)\s*(.{1,400}?)(?:复选框)?')
_IF_UNCHECKED = re.compile(r'(?:如果|若)?(.{1,100}?)(?:已选中|已勾选|若未选中|如果没选)')


class _Longer(NamedTuple):
    """A calculation that goes on beside the one sum the check can read, as in 1+2+3 or 3+(37+48)."""
    digits: str
    others: frozenset[str]  # its numbers besides the two of the sum
    starts_elsewhere: bool  # another part can come before the sum, as in 60/2+3 or 1+2×3


def _arithmetic(words: str) -> str:
    # Keep decimals and signed operands out of the unsigned key hint. 点一下 means click.
    expression = han_digits(words.replace("点一下", "点击"))
    return joined_signs(re.sub(r"(?<=\d)点(?=\d)", ".", expression))


def _ungrouped(text: str) -> str:
    return _GROUP.sub(lambda m: m[0].replace(m[1], ""), text)


def _longer(request: str, calc: tuple[str, str, str] | None) -> _Longer | None:
    if calc is None:
        return None
    for match in _LONGER.finditer(request):
        expression = _arithmetic(match[0])
        for found in _CALC.finditer(expression):
            if found.groups() == calc:
                before, after = expression[:found.start()].strip(" (（"), expression[found.end():]
                times_next = calc[1] in "+-加减" and re.match(r"\s*[×*xX÷/乘除]", after) is not None
                others = Counter(_NUMBER.findall(_ungrouped(expression))) - Counter(calc)
                return _Longer(expression, frozenset(others), bool(before) or times_next)
    return None


def _without_entered_text(request: str) -> str:
    kept, at = "", 0
    for verb, quote in closed_quotes(_ENTERS, _QUOTE, request, 0):
        kept, at = kept + request[at:verb.end(1)], quote.end()
    return kept + request[at:]


def _presses(tree: ast.AST) -> bool:
    """Whether the code takes a method that presses, called or only stored: the step that uses a stored one names no button."""
    return any(isinstance(node, ast.Name) or node.attr in ("click", "perform_action", "press_key") for node in input_taken(tree))


def _breaks(request: str) -> Iterator[re.Match[str]]:
    for match in _BOUNDARY.finditer(request):
        if match["closed"] is None:
            yield match
        elif not match["closed"]:  # no quote: the text after its mark is read like any other
            yield from _BREAK.finditer(request, match.start(), match.end())


def _clauses(request: str):
    start = 0
    for match in _breaks(request):
        yield request[start:match.start()].strip()
        start = match.end()
    yield request[start:].strip()


def _form_goals(request: str) -> tuple[dict[str, str], dict[str, bool], set[str]]:
    """Collect named edits before looking at the screen, including controls that may be missing."""
    edits, checks, required = {}, {}, set()
    for clause in _clauses(request):
        clause = re.sub(r'^(?:并且?|然后|再|先|接着)?(?:请)?(?:帮我)?(?:在表单[里中])?\s*', '', clause)
        if clause.startswith(('不要', '别', '勿', '禁止', '是否', '只读', '查看', '检查')):
            continue
        if box := _CHECK.fullmatch(clause):
            for item in re.split(r'(?<=[”"])\s*(?:和|以及|与|、)\s*(?=[“"])', box[3]):
                name = item.strip(' “”"')
                checks[name] = not box[1]
                # Selecting files or text isn't necessarily a checkbox operation.
                if box[2] == '勾选':
                    required.add('box:' + name)
        elif edit := _SET.fullmatch(clause):
            name = re.sub(r'[“”"]', '', edit[1].strip())
            value = edit[3] or (edit[4] or edit[5]).strip()
            edits[name] = value
            if (name.endswith(('栏', '字段', '输入框', '备注', '方式', '选项', '下拉框'))
                    or edit[2].startswith('填') or edit[1].startswith(('“', '"'))):
                required.add('edit:' + name)
        elif (condition := _IF_UNCHECKED.match(clause)) and re.search(
                r'(?:否则|若未选中|如果没选)[，, ]*(?:请)?(?:选中|勾选)', request):
            name = condition[1].strip(' “”"')
            checks[name] = True
            required.add('box:' + name)
    if required:
        required.update('edit:' + name for name in edits)
    return edits, checks, required


def _named_in(instruction: str) -> set[str]:
    return {name for name, pattern in _ACTIONS.items() if re.search(pattern, instruction, re.I)}


def _label(name: str) -> str:
    return re.sub(r'(?:栏|字段|输入框)$', '', name)


def only_actions(change: str) -> bool:
    """Whether the words do no more than allow or forbid actions, so that no value asked for before can be meant."""
    return all(not clause or _ACTION_ONLY.fullmatch(clause) for clause in _clauses(change))


def app_blocker(request: str, result) -> str:
    """Only explicit contrary evidence from a single app's full tree. Never retry a send."""
    chat = re.search(r"微信|wechat|weixin", request, re.I)
    project = re.search(r"(?<![a-z])idea\b|intellij", request, re.I) and re.search(
        r"(?:新建|创建)[^，。\n]{0,20}项目|(?:new|create) [^\n]{0,24}project", request, re.I)
    if not (chat or project):
        return ""
    text = result_text(result)
    if len(text) > MAX_TEXT or "Tree: full" not in text:
        return ""
    tree = without_element_reads(text)
    headers = re.findall(r'(?m)^(?:Window \d+[:,] )?App: "([^"\n]+)"', tree)
    if len(headers) != 1 or tree.count("Tree:") != 1:
        return ""
    app = headers[0].lower()
    if chat and app in ("wechat", "微信", "weixin"):
        # A successful send can clear the composer. Only a draft should still be there.
        draft = re.search(r"草稿|不要发送|先别发|仅输入|draft|do not send", request, re.I)
        if draft and re.search(r"输入|写入|填写|撰写|type|write|compose", request, re.I):
            boxes = re.findall(r"(?im)^\s*\d+ (?:textbox|edit|编辑|文本输入区) (?:\([^\n)]*\) )?"
                               r"(?:Message|消息|输入消息), Value:([^\n]*)", tree)
            if len(boxes) == 1 and boxes[0].strip() in ("", '""'):
                return "微信消息框仍为空，请检查联系人和草稿。" if "微信" in request else "The WeChat message box is empty. Check the recipient and draft."
        elif re.search(r"发送|发.{0,80}消息|\bsend\b", request, re.I) and re.search(
                r"(?im)^\s*\d+ (?:alert|警告) (?:发送失败|Message not sent|Send failed)\b", tree):
            return "微信提示发送失败，请先核对会话。" if "微信" in request else "WeChat reported a failed send. Check the conversation."
    if project and app.startswith("intellij idea"):
        if re.search(r"(?i)No (?:SDK|JDK) selected|未选择 ?(?:SDK|JDK)", tree) and re.search(
                r"(?im)^\s*\d+ (?:button|按钮) (?:\((?:reported )?disabled\) (?:Create|创建)|(?:Create|创建), (?:disabled|不可用))", tree):
            return "项目尚未创建，请先选择 SDK。" if "项目" in request else "Select an SDK before creating the project."
    return ""


class TaskOutcome:
    def __init__(self, request: str, shared_app: str | None = None):
        self.shared_app = shared_app
        self.request = request
        # Text being entered (for example “保存”) is not an instruction to press a button.
        instruction = _without_entered_text(request)
        denied = {name for name, pattern in _ACTIONS.items()
                  if re.search(_NEGATIVE + f"(?:{pattern})", instruction, re.I)}
        self.forbidden = denied
        self.once_forbidden = denied.copy()
        self.named = _named_in(instruction)
        self.restricted = denied.copy()
        if _EDIT.search(instruction):
            self.restricted.update(name for name, pattern in _ACTIONS.items() if not re.search(pattern, instruction, re.I))
        self.save_requested = any(re.search(_ACTIONS[name], instruction, re.I) and name not in denied
                                  for name in ("save", "overwrite"))
        if self.save_requested and "overwrite" not in denied:
            self.restricted.discard("overwrite")
        self.edits, self.checks, required = _form_goals(request)
        self.targets: dict[str, bool] = dict.fromkeys(required, False)
        self._owners: dict[str, str] = {}
        self.captions: dict[int, int] = {}
        self.boxes: dict[str, str] = {}
        self.actions: dict[str, set[str]] = {}
        self.blocked_action = ""
        self.asking: list[str] = []  # the actions of the step at hand that need the person's yes
        self.skipped: set[str] = set()
        self.active = bool(self.restricted or self.save_requested or self.edits or self.checks
                           or "计算器" in request)
        calculations = []
        if "计算器" in request:
            calculations = _CALC.findall(_arithmetic(request))
        self.calc = calculations[0] if len(calculations) == 1 else None
        self.longer = _longer(request, self.calc)
        # A keypad in an explicitly shared app can have a single "expression=result"
        # display. Do not infer the destination from the model or the window title.
        self.sum_display = ""
        if (shared_app and shared_app not in ("计算器", "Calculator") and shared_app in request
                and "按等号" in request):
            sums = re.findall(r"计算\s*([0-9]{1,10}(?:\s*\+\s*[0-9]{1,10}){1,11})(?=\s*[,，。;；]|$)", request)
            if len(sums) == 1:
                expression = "".join(sums[0].split())
                self.sum_display = f"{expression}={sum(map(int, expression.split('+')))}"
                self.targets["calculation"] = False
                self.active = True
        self.digits: dict[str, str] = {}
        self.equals: set[str] = set()
        self.operators: set[str] = set()
        self.pending = ""
        self.expression = ""
        self.start = None
        self.chinese = bool(re.search(r'[一-龥]', request))

    def after(self, change: str) -> "TaskOutcome":
        """The check of the same task once the person has changed it. The change is read as a request is."""
        said = TaskOutcome(change, self.shared_app)
        changed = self._with_values_of(said) if self._keeps_values(change) else said
        # Named without a ban, an action that was once forbidden is a question, and any other one runs.
        changed.once_forbidden = self.once_forbidden | said.forbidden
        changed.forbidden = self.forbidden - said.named | said.forbidden
        changed.restricted = self.restricted - (said.named - changed.once_forbidden) | said.restricted
        if self.save_requested or said.save_requested:
            changed._expect_save()
        changed.skipped, changed.asking = self.skipped - said.named, []
        changed.actions = dict(self.actions)
        changed.blocked_action = self.blocked_action if self.blocked_action in changed.forbidden else ""
        changed.active = True
        changed.chinese = self.chinese or said.chinese
        return changed

    def _expect_save(self) -> None:
        """A save was asked for: unless the words forbid it now, replacing a file for it is asked about each time."""
        self.save_requested = "save" not in self.forbidden
        if self.save_requested and "overwrite" not in self.forbidden:
            self.restricted.discard("overwrite")
        else:
            self.restricted.add("overwrite")

    @staticmethod
    def _keeps_values(change: str) -> bool:
        """Whether every clause names an action or a control. Any other words can revise a value asked for before."""
        return all(_ACTION_ONLY.fullmatch(clause) or _form_goals(clause)[2] for clause in _clauses(change) if clause)

    def _with_values_of(self, said: "TaskOutcome") -> "TaskOutcome":
        """This check with the fields and boxes of a change beside its own. The newest value of a field counts."""
        changed = copy.deepcopy(self)
        labels = set(map(_label, said.edits))
        for name in [name for name in changed.edits if _label(name) in labels]:
            del changed.edits[name]
            changed.targets.pop("edit:" + name, None)
        changed.edits.update(said.edits)
        changed.checks.update(said.checks)
        changed.targets.update(said.targets)
        return changed

    def needs_readback(self) -> bool:
        return bool(self.targets or self.edits)

    def saw(self, result, *, final: bool = False) -> None:
        if not self.active:
            return
        text = result_text(result)
        # A full window replaces old observations. Deltas only update the controls they include.
        # An empty final read must not certify a state seen before the last action.
        if final:
            self.targets = dict.fromkeys(self.targets, False)
        if len(text) > MAX_TEXT:
            return
        # A read of one element (the model's ``app.element(N).read()``, or the bridge's look) shows no window: read as
        # one, it emptied what is known of the app (a Calculator's keys, so a wrong digit was no longer refused). Only
        # the parts that show whole windows are read; a result may hold both.
        text = without_element_reads(text)
        if "Tree:" not in text:
            return
        # Keep the first member window with its tree. Later windows still start separate parts.
        text = re.sub(r'(?m)^(Tree: (?:full|diff)\n)Window \d+:.*; window=\d+\n', r'\1', text)
        refreshed = set()
        for part in re.split(r'(?m)(?=^(?:Window \d+[:,]|App: ))', text):
            if "Tree:" not in part:
                continue
            header = re.search(r'App: "([^"\n]+)"', part.split("Tree:", 1)[0])
            app = header[1] if header else self.shared_app or ""
            if "Tree: full" in part:
                if app not in refreshed:
                    refreshed.add(app)
                    for target, owner in self._owners.items():
                        if owner == app:
                            self.targets[target] = False
                self.digits.clear()
                self.equals.clear()
                self.operators.clear()
                self.boxes.clear()
                self.captions = caption_fields(part) if self.edits and app == self.shared_app else {}
                self.actions.clear()
            if self.restricted or self.save_requested:
                for number, name in _BUTTON.findall(part):
                    if number and (effects := _actions(name, self.save_requested)):
                        self.actions[number] = effects
            if self.edits:
                values = {name.strip(): value for name, value in _FIELD.findall(part)}
                values.update((name.strip(), value.strip()) for name, value in _POPUP.findall(part))
                # Generic changes (e.g. volume or font size) alone don't establish a form.
                if self.edits.keys() & values.keys():
                    for name in self.edits:
                        self.targets.setdefault("edit:" + name, False)
                for name, expected in self.edits.items():
                    # "城市栏" can refer to "城市", but prefer an exact control named "城市栏".
                    label = name if name in values else _label(name)
                    if label in values:
                        self._owners["edit:" + name] = app
                        self.targets["edit:" + name] = values[label] == expected
            if self.sum_display:
                if app == self.shared_app and "Tree: full" in part:
                    self._owners["calculation"] = app
                    self.targets["calculation"] = self.sum_display in _CALC_TEXT.findall(part)
                    self.digits.update(_DIGIT.findall(part))
                    values = _DISPLAY.findall(part)
                    self.pending = values[0] if len(values) == 1 else ""
            elif self.calc and re.search(r'App: "(?:计算器|Calculator)"', part):
                self.digits.update(_DIGIT.findall(part))
                self.equals.update(_EQUALS.findall(part))
                self.operators.update(_OPERATOR.findall(part))
                self._owners["calculation"] = app
                self._calculator(part)
            for number, mark, name in _BOX.findall(part):
                label = name.strip()
                want = self.checks.get(label)
                if want is not None:
                    self._owners["box:" + label] = app
                    self.targets["box:" + label] = (mark != " ") == want
                    self.boxes[number] = label

    def _calculator(self, part: str) -> None:
        part = part.replace("\u200e", "")
        values = [_ungrouped(value) for value in _DISPLAY.findall(part)]
        self.pending = values[0] if len(values) == 1 else ""
        if not values:
            if "Tree: full" in part:
                self.targets["calculation"] = False
            return
        left, op, right = self.calc
        if not left.isdigit():
            if self.start is None and values[-1].isdigit() and len(values[-1]) <= 12:
                self.start = values[-1]
            left = self.start
        self.targets["calculation"] = False
        if left is None:
            return
        op = _OP.get(op, op)
        self.expression = left + op + right
        a, b = int(left), int(right)
        answer = {"+": a + b, "-": a - b, "×": a * b}[op]
        self.targets["calculation"] = any((values[-2:] == [self.expression, str(answer)], self._went_on(part, str(answer))))

    def _went_on(self, part: str, answer: str) -> bool:
        """Whether Calculator shows another finished calculation that can be the longer one."""
        if self.longer is None:
            return False
        shown = [_ungrouped(line).strip().replace("−", "-") for line in _CALC_TEXT.findall(part)][:-1]
        return self.expression not in shown and any(
            self._continues(line, answer) for line in shown if not re.fullmatch(r"-?[\d.,]+", line))

    def _continues(self, line: str, answer: str) -> bool:
        for known in (self.expression, answer):
            rest, found = re.subn(rf"(?<![\d.]){re.escape(known)}(?![\d.])", " ", line, count=1)
            if found:
                return not self.longer.others.isdisjoint(_NUMBER.findall(rest))
        # A later step shows a further number of the request and none of the sum's.
        numbers = set(_NUMBER.findall(line))
        later = bool(numbers & self.longer.others) and not (numbers - self.longer.others) & set(self.calc)
        return self.longer.starts_elsewhere or later

    def calculation_hint(self) -> str:
        if re.search(r"只读|只看|仅查看|不要点击|不操作|不执行|不要操作|勿点击", self.request):
            return ""
        if self.sum_display:
            sequence = list(self.sum_display.partition("=")[0] + "=")
        elif self.calc and not self.longer and re.search(r"计算(?!器)|按等号|按下等号", self.request):
            left, op, right = self.calc
            sequence = [*left] if left.isdigit() else ["current display"]
            sequence.extend([_OP.get(op, op), *right, "="])
        else:
            return ""
        return ("Only if the user requested calculation input, the key order is " + " → ".join(sequence)
                + ". Match button labels to IDs in the latest tree. Check each operand before advancing. "
                "After a partial input, read the display and continue at the next missing key. "
                "Do not repeat equals."
                + (" On a stable keypad use one run_plan per operand, including its following operator. "
                   "Match each digit to the button ID. Check the cumulative display after each batch "
                   "in the tree's exact format. For a text display, after the first plus expect "
                   f"'text {self.sum_display.partition('+')[0]}+'. Do not invent a 'Value:' field."
                   if self.sum_display else "") + "\n")

    def _expected_digits(self) -> str:
        if self.longer:
            return self.longer.digits
        left, _, right = self.calc
        return (left if left.isdigit() else "") + right

    def _wrong_digit(self, calls, title: str) -> str | None:
        """Reject a contradictory literal calculator target. Never rewrite a click or run it here."""
        if not (self.calc or self.sum_display) or len(self.digits) > 20:
            return None
        left = self.calc[0] if self.calc else ""
        expected = self.sum_display or self._expected_digits()
        named = _DIGIT_TITLE.fullmatch(title.strip()) if len(calls) == 1 else None
        in_turn = len(calls) == 1 and not self.longer  # what the next key of a longer calculation is, is not known
        for call in calls:
            target = call.func.value
            if not (isinstance(target, ast.Call) and isinstance(target.func, ast.Attribute)
                    and target.func.attr == "element" and target.args and isinstance(target.args[0], ast.Constant)):
                continue
            number = str(target.args[0].value)
            if self.sum_display:
                pending = self.pending
                digit = self.digits.get(number)
                if (len(calls) == 1 and digit and pending and self.sum_display.startswith(pending)
                        and not self.sum_display.startswith(pending + digit)):
                    remaining = self.sum_display[len(pending):].partition("=")[0] + "="
                    matches = [n for n, value in self.digits.items() if value == remaining[0]]
                    hint = (f"The last tree showed digit {remaining[0]} at element {matches[0]}. "
                            if len(matches) == 1 else "")
                    return (f"Not run: the display shows {pending}. Continue with {remaining}. "
                            f"{hint}Check the latest tree and retry only the next key.")
                self.pending = ""  # wait for a fresh observation before checking another click
                continue
            if in_turn and number in self.equals and self.targets.get("calculation"):
                return ("Not run: the requested expression and result are already displayed. "
                        "Read the result and finish. Pressing equals again repeats the operation.")
            if in_turn and self.pending and self.expression.startswith(self.pending):
                short_left = left.isdigit() and self.pending != left and left.startswith(self.pending)
                short_expression = self.pending != self.expression and not self.pending.isdigit()
                if (number in self.operators and short_left) or (number in self.equals and short_expression):
                    return (f"Not run: the requested expression {self.expression} is incomplete. "
                            "Read the display, then enter the missing digits before advancing.")
            digit = self.digits.get(number)
            if (in_turn and digit and self.pending.endswith(digit)
                    and self.expression.startswith(self.pending)
                    and not self.expression.startswith(self.pending + digit)):
                return ("Not run: that digit is already present. Re-read the display and continue "
                        "from the next requested input without repeating the last digit.")
            if digit and (digit not in expected or (named and named[1] != digit)):
                choices = ", ".join(f"{n}={v}" for n, v in self.digits.items() if v in expected)
                return (f"Not run: element {number} is digit {digit}, inconsistent with the requested input. "
                        f"Last observed IDs and digits: {choices}. Read the current tree before retrying.")
        return None

    def _decide(self, actions: set[str]) -> str | None:
        """Refuse what the person forbade or skipped. Ask before what an edit request does not name."""
        for action in ("save", "submit", "send", "overwrite"):
            if action in actions & self.forbidden:
                self.blocked_action = action
                return f"Not run: the user did not request {action}. Only edit the requested fields."
            if action in actions & self.skipped:
                return f"Not run: the user skipped {action}. Do not try it again. Do something else, or finish."
        always = {"overwrite"} if self.save_requested else set()
        self.asking = [action for action in _ACTIONS if action in actions & (self.restricted | always)]
        return None

    def answered(self, yes: bool) -> None:
        """The person's answer to the question about ``asking``. An overwrite of a requested save is asked each time."""
        if yes:
            self.save_requested = self.save_requested or "save" in self.asking
        else:
            self.skipped |= self.restricted.intersection(self.asking)

    def question(self, title: str, path: str) -> str | None:
        """The title of the card for the step that ``refusal`` just let through, or None when it needs none of ours."""
        if not self.asking:
            return None
        if "overwrite" in self.asking:
            place = path or self.shared_app or ""
            return f"覆盖已有内容 {place}".strip() if self.chinese else f"Overwrite existing content {place}".strip()
        if all(re.search(_ACTIONS[action], title, re.I) for action in self.asking):
            return title
        actions = "和".join(_NAMES[a] for a in self.asking) if self.chinese else " and ".join(self.asking).capitalize()
        return f"{actions} （{title}）" if self.chinese else f"{actions} ({title})"

    def refusal(self, code: str, labels: str, title: str = "") -> str | None:
        self.asking = []
        if len(code) > 16000 or not (self.restricted or self.save_requested or self.boxes
                                     or self.digits or self.equals or self.operators or self.captions):
            return None
        if not re.search(r'\.(?:click|perform_action|press_key|type_text)\b|\bgetattr\b', code):
            return None
        try:
            tree = ast.parse(code)
        except (SyntaxError, ValueError, RecursionError):
            return None
        calls = [node for node in ast.walk(tree) if isinstance(node, ast.Call)
                 and isinstance(node.func, ast.Attribute) and node.func.attr in ("click", "perform_action", "press_key")]
        if self.captions:
            for call in ast.walk(tree):
                if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                        and call.func.attr == "type_text"):
                    continue
                node = call.func.value
                if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                        and node.func.attr == "element" and node.args and isinstance(node.args[0], ast.Constant)):
                    continue
                number = node.args[0].value
                if type(number) is int and number in self.captions:
                    return (f"Not run: element {number} is a caption. Check the current tree and type "
                            f"into the adjacent text field (element {self.captions[number]}).")
        if reason := self._wrong_digit(calls, title):
            return reason
        if (self.restricted or self.save_requested) and _presses(tree):
            actions = {action for _, name in _BUTTON.findall(labels) for action in _actions(name, self.save_requested)}
            for node in ast.walk(tree):
                if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)):
                    continue
                if node.func.attr == "element" and node.args and isinstance(node.args[0], ast.Constant):
                    arg = str(node.args[0].value)
                    actions.update(self.actions.get(arg) or _actions(arg, self.save_requested))
                elif node.func.attr == "press_key":
                    key = node.args[0] if node.args else next((kw.value for kw in node.keywords if kw.arg == "key"), None)
                    if isinstance(key, ast.Constant) and _SAVE_KEY.fullmatch(str(key.value)):
                        actions.add("save")
            if reason := self._decide(actions):
                return reason
        for call in calls:
            target = call.func.value
            if not (sys.platform == "darwin" and self.boxes and isinstance(target, ast.Call)
                    and isinstance(target.func, ast.Attribute) and target.func.attr == "element"
                    and target.args and isinstance(target.args[0], ast.Constant)):
                continue
            selector = target.args[0].value
            label = self.boxes.get(str(selector)) if isinstance(selector, int) else selector
            if label not in self.boxes.values():
                continue
            press = (call.func.attr == "perform_action" and call.args
                     and isinstance(call.args[0], ast.Constant) and call.args[0].value == "AXPress")
            if (press or call.func.attr == "click") and self.targets.get("box:" + label):
                return "Not run: the checkbox already has the requested state. Do not toggle it again."
            if call.func.attr == "click":
                return ('Not run: read the checkbox again. Only if its state differs from the request, '
                        'use .perform_action("AXPress") on that checkbox, then read the full tree to verify.')
        return None

    def failure(self) -> str | None:
        if self.blocked_action:
            return (f"已阻止未要求的{_NAMES[self.blocked_action]}，请核对编辑内容。" if self.chinese else
                    f"An unrequested {self.blocked_action} was blocked. Check the edited text.")
        if (self.calc or self.sum_display) and not self.targets.get("calculation"):
            return "未能核实计算器中的算式和结果。"
        if not all(self.targets.values()):
            return "未能核实所有字段和选项都已按要求设置。"
        return None
