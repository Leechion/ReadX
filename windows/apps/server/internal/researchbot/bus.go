package researchbot

import (
	"crypto/rand"
	"encoding/hex"
	"sync"
	"time"
)

const maxReplayFrames = 512

func nowISO() string {
	return time.Now().UTC().Format(time.RFC3339Nano)
}

func newID(prefix string) string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return prefix + "_" + hex.EncodeToString(b[:])
}

// EventBus broadcasts DS-Bot SSE frames with a monotonic seq + bootID cursor ring.
type EventBus struct {
	mu     sync.Mutex
	bootID string
	seq    int64
	replay []SSEEvent
	subs   map[chan SSEEvent]struct{}
}

func NewEventBus() *EventBus {
	return &EventBus{
		bootID: newID("boot"),
		subs:   make(map[chan SSEEvent]struct{}),
	}
}

func (b *EventBus) BootID() string {
	return b.bootID
}

func (b *EventBus) Publish(ev SSEEvent) SSEEvent {
	b.mu.Lock()
	b.seq++
	ev.Seq = b.seq
	ev.BootID = b.bootID
	if ev.Timestamp == "" {
		ev.Timestamp = nowISO()
	}
	if ev.SessionKey == "" && ev.ChatKind != "" && ev.ChatID != "" {
		ev.SessionKey = BuildSessionKey(ChatKind(ev.ChatKind), ev.ChatID, ev.PartID)
	}
	b.replay = append(b.replay, ev)
	if len(b.replay) > maxReplayFrames {
		b.replay = b.replay[len(b.replay)-maxReplayFrames:]
	}
	targets := make([]chan SSEEvent, 0, len(b.subs))
	for ch := range b.subs {
		targets = append(targets, ch)
	}
	b.mu.Unlock()

	for _, ch := range targets {
		select {
		case ch <- ev:
		default:
			// Drop slow frame; client cursor will trigger resync_required if lagging.
		}
	}
	return ev
}

// Subscribe attaches a live channel and returns the initial hello / replay frames.
func (b *EventBus) Subscribe(afterSeq int64, clientBoot string) (ch chan SSEEvent, backlog []SSEEvent, unsub func()) {
	ch = make(chan SSEEvent, 128)
	b.mu.Lock()
	defer b.mu.Unlock()

	b.subs[ch] = struct{}{}
	hello := SSEEvent{
		Seq:       b.seq,
		BootID:    b.bootID,
		Type:      "hello",
		Payload:   map[string]any{"bootId": b.bootID, "seq": b.seq},
		Timestamp: nowISO(),
	}
	backlog = append(backlog, hello)

	if clientBoot != "" && clientBoot != b.bootID {
		backlog = append(backlog, SSEEvent{
			Seq:       b.seq,
			BootID:    b.bootID,
			Type:      "resync_required",
			Payload:   map[string]any{"reason": "server_restarted"},
			Timestamp: nowISO(),
		})
	} else if afterSeq > 0 {
		if len(b.replay) > 0 && afterSeq < b.replay[0].Seq-1 {
			backlog = append(backlog, SSEEvent{
				Seq:       b.seq,
				BootID:    b.bootID,
				Type:      "resync_required",
				Payload:   map[string]any{"reason": "cursor_evicted"},
				Timestamp: nowISO(),
			})
		} else {
			for _, item := range b.replay {
				if item.Seq > afterSeq {
					backlog = append(backlog, item)
				}
			}
		}
	}

	unsub = func() {
		b.mu.Lock()
		delete(b.subs, ch)
		close(ch)
		b.mu.Unlock()
	}
	return ch, backlog, unsub
}
