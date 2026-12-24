"""New instructions for a task while its jiuwen run is going, handed to openJiuwen's steering queue.

openJiuwen's ReAct loop takes what is on the invoke's steering queue at the top of each
iteration, before the model call, and appends it to the conversation as a user message
("[STEERING] ..."); a reply with no tool calls does not end the loop while something is queued.
So an instruction pushed here is read at the next model call, after the tool call in flight ends,
and nothing earlier in the conversation is rewritten. ``DeepAgent.steer`` reaches that queue only
through its task loop, which this agent does not use, so the queue is taken from the invoke itself
(``SteeringRail``).

Between invokes, and when an invoke ends with instructions still queued (one came after the
last model call), they wait here; the agent runs them as the next turn of the same run. One that
comes before an invoke binds its queue (the run starting, the driver connecting) is put on that
queue when it is bound, and read at the invoke's first model call.

``on_read`` is called once every instruction pushed has gone to a model call (``model_call``, from
``SteeringRail`` before each one), so the app can show that the agent has it.
"""

import asyncio
from typing import Callable


class Steering:
    def __init__(self):
        self._live = False  # a run is going: instructions are taken
        self._queue: asyncio.Queue | None = None  # the current invoke's queue
        self._waiting: list[str] = []
        self._unread = 0  # instructions pushed that no model call has had yet
        self.on_read: Callable[[], None] = lambda: None

    def started(self) -> None:
        self._live, self._queue, self._waiting, self._unread = True, None, [], 0

    def ended(self) -> None:
        self._live, self._queue, self._waiting, self._unread = False, None, [], 0

    def bind(self, queue: asyncio.Queue | None) -> None:
        """The invoke's queue. Instructions that came before it (while the run started, or between
        invokes) go onto it, so the invoke's first model call reads them: until then they are no
        instruction this invoke's model has not read, and nothing is refused for them."""
        self._queue = queue
        if queue is not None:
            waiting, self._waiting = self._waiting, []
            for text in waiting:
                queue.put_nowait(text)

    def unbind(self) -> None:
        """The invoke is over: what it left queued waits for the next one."""
        queue, self._queue = self._queue, None
        while queue is not None and not queue.empty():
            item = queue.get_nowait()
            self._waiting.append(getattr(item, "content", item))

    def push(self, text: str) -> bool:
        """Hand the run a new instruction; False when no run is going."""
        if not self._live:
            return False
        if self._queue is not None:
            self._queue.put_nowait(text)
        else:
            self._waiting.append(text)
        self._unread += 1
        return True

    @property
    def live(self) -> bool:
        """A run is going and takes instructions."""
        return self._live

    def model_call(self) -> None:
        """A model call is about to be made: what it no longer has pending, it has read (``on_read``).

        The framework takes the steering queue before its model call, and what an invoke left over becomes the
        next invoke's query (``take``): either way, by the next model call it is no longer pending."""
        if self._unread and not self.pending():
            self._unread = 0
            self.on_read()

    def pending(self) -> bool:
        """An instruction the model has not read yet."""
        return bool(self._waiting) or (self._queue is not None and not self._queue.empty())

    def take(self) -> list[str]:
        """The instructions left after an invoke, oldest first. With none left, the run takes no more from here on
        (``push`` answers False, so the app gives the words back): it has read its last one, and what follows
        (clearing up, the answer) reads none."""
        self.unbind()
        waiting, self._waiting = self._waiting, []
        if not waiting:
            self._live = False
        return waiting
