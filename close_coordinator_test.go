package main

import (
	"sync/atomic"
	"testing"
	"time"
)

func TestCloseCoordinatorFailedSaveShowsDialogAndAllowsDiscard(t *testing.T) {
	reqCh := make(chan string, 2)
	dialogCh := make(chan struct {
		msg       string
		onDiscard func()
	}, 2)
	dismissCh := make(chan struct{})
	var discarded atomic.Int32
	var closed atomic.Int32

	c := &closeCoordinator{
		timeout: 5 * time.Second,
		emitCloseRequest: func(id string) {
			reqCh <- id
		},
		closeWindow: func() {
			closed.Add(1)
		},
		discardAndClose: func() {
			discarded.Add(1)
		},
		showUnsavedDialog: func(message string, onDiscard func()) {
			dialogCh <- struct {
				msg       string
				onDiscard func()
			}{msg: message, onDiscard: onDiscard}
			<-dismissCh
		},
	}

	if !c.OnWindowClosing() {
		t.Fatal("expected initial close to be cancelled while save flushes")
	}
	req1 := <-reqCh

	// Frontend reports save failure: dialog must appear immediately instead of trapping the user
	c.OnCloseResponse(CloseResponse{ID: req1, OK: false})

	select {
	case d := <-dialogCh:
		if d.msg != closeSaveFailedMsg {
			t.Fatalf("unexpected dialog message: %q", d.msg)
		}
		// Simulate user clicking "Keep Open" first
		dismissCh <- struct{}{}
	case <-time.After(time.Second):
		t.Fatal("expected unsaved-changes dialog after failed save")
	}

	// Wait briefly for dialog goroutine cleanup, then retry close and discard
	deadline := time.Now().Add(time.Second)
	for {
		c.mu.Lock()
		open := c.dialogOpen
		c.mu.Unlock()
		if !open || time.Now().After(deadline) {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}

	if !c.OnWindowClosing() {
		t.Fatal("expected second close attempt to initiate flush")
	}
	req2 := <-reqCh
	if req2 == req1 {
		t.Fatalf("expected distinct request IDs, got %q twice", req1)
	}

	c.OnCloseResponse(CloseResponse{ID: req2, OK: false})

	select {
	case d := <-dialogCh:
		d.onDiscard()
		dismissCh <- struct{}{}
	case <-time.After(time.Second):
		t.Fatal("expected unsaved-changes dialog on second failed save")
	}

	if discarded.Load() != 1 {
		t.Fatalf("expected discardAndClose to be called once, got %d", discarded.Load())
	}
	if closed.Load() != 0 {
		t.Fatalf("expected closeWindow not to be called directly on discard, got %d", closed.Load())
	}
	if c.OnWindowClosing() {
		t.Fatal("expected subsequent WindowClosing after discard to be allowed")
	}
}

func TestCloseCoordinatorIgnoresStaleResponseAfterTimeout(t *testing.T) {
	reqCh := make(chan string, 4)
	dialogCh := make(chan string, 2)
	dismissCh := make(chan struct{})
	var closed atomic.Int32

	c := &closeCoordinator{
		timeout: 30 * time.Millisecond,
		emitCloseRequest: func(id string) {
			reqCh <- id
		},
		closeWindow: func() {
			closed.Add(1)
		},
		discardAndClose: func() {},
		showUnsavedDialog: func(message string, onDiscard func()) {
			dialogCh <- message
			<-dismissCh
		},
	}

	// Request #1 times out
	if !c.OnWindowClosing() {
		t.Fatal("expected request #1 to cancel window close")
	}
	req1 := <-reqCh

	select {
	case msg := <-dialogCh:
		if msg != closeSaveTimeoutMsg {
			t.Fatalf("expected timeout message, got %q", msg)
		}
		dismissCh <- struct{}{}
	case <-time.After(time.Second):
		t.Fatal("expected timeout dialog for request #1")
	}

	// Wait for dialog goroutine to clear dialogOpen
	deadline := time.Now().Add(time.Second)
	for {
		c.mu.Lock()
		open := c.dialogOpen
		c.mu.Unlock()
		if !open || time.Now().After(deadline) {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}

	// Use a longer timeout for request #2 so it stays pending
	c.timeout = 5 * time.Second
	if !c.OnWindowClosing() {
		t.Fatal("expected request #2 to cancel window close")
	}
	req2 := <-reqCh
	if req2 == req1 {
		t.Fatalf("expected new request ID, got %q", req2)
	}

	// Delayed response from request #1 arrives: MUST NOT authorize request #2!
	c.OnCloseResponse(CloseResponse{ID: req1, OK: true})
	if closed.Load() != 0 {
		t.Fatal("stale response from request #1 must not close the window")
	}

	// Now matching response from request #2 arrives: MUST close the window
	c.OnCloseResponse(CloseResponse{ID: req2, OK: true})
	if closed.Load() != 1 {
		t.Fatalf("expected matching response from request #2 to close window, got %d", closed.Load())
	}
	if c.OnWindowClosing() {
		t.Fatal("expected WindowClosing to proceed after matching OK response")
	}
}

func TestParseCloseResponse(t *testing.T) {
	if resp, ok := parseCloseResponse(CloseResponse{ID: "7", OK: true}); !ok || resp.ID != "7" || !resp.OK {
		t.Fatalf("expected CloseResponse value to parse, got %+v (%v)", resp, ok)
	}
	if resp, ok := parseCloseResponse(&CloseResponse{ID: "8", OK: false}); !ok || resp.ID != "8" || resp.OK {
		t.Fatalf("expected *CloseResponse to parse, got %+v (%v)", resp, ok)
	}
	if resp, ok := parseCloseResponse(map[string]any{"id": "9", "ok": true}); !ok || resp.ID != "9" || !resp.OK {
		t.Fatalf("expected JSON map payload to parse, got %+v (%v)", resp, ok)
	}
	for _, bad := range []any{
		nil,
		true,
		CloseResponse{ID: "", OK: true},
		(*CloseResponse)(nil),
		map[string]any{"id": "", "ok": true},
		map[string]any{"id": "1"},
		map[string]any{"ok": true},
	} {
		if _, ok := parseCloseResponse(bad); ok {
			t.Fatalf("expected invalid payload %#v to be rejected", bad)
		}
	}
}

func TestCloseCoordinatorEmitsCloseCancelledOnKeepOpenAfterTimeout(t *testing.T) {
	reqCh := make(chan string, 2)
	cancelledCh := make(chan string, 2)
	dialogCh := make(chan struct{}, 2)
	dismissCh := make(chan struct{})

	c := &closeCoordinator{
		timeout: 25 * time.Millisecond,
		emitCloseRequest: func(id string) {
			reqCh <- id
		},
		emitCloseCancelled: func(id string) {
			cancelledCh <- id
		},
		closeWindow:     func() {},
		discardAndClose: func() {},
		showUnsavedDialog: func(_ string, _ func()) {
			dialogCh <- struct{}{}
			<-dismissCh
		},
	}

	if !c.OnWindowClosing() {
		t.Fatal("expected initial close to be deferred")
	}
	reqID := <-reqCh

	select {
	case <-dialogCh:
	case <-time.After(time.Second):
		t.Fatal("expected timeout dialog")
	}

	// Simulate user clicking "Keep Open"
	dismissCh <- struct{}{}

	select {
	case cancelledID := <-cancelledCh:
		if cancelledID != reqID {
			t.Fatalf("expected cancelled ID %q, got %q", reqID, cancelledID)
		}
	case <-time.After(time.Second):
		t.Fatal("expected emitCloseCancelled to fire when user chooses Keep Open")
	}
}
