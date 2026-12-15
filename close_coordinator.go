package main

import (
	"strconv"
	"sync"
	"time"
)

const (
	closeSaveFailedMsg  = "Saving pending changes failed. Keep Bergamot open to retry saving, or discard unsaved changes and close?"
	closeSaveTimeoutMsg = "Saving pending changes did not finish in time. Keep Bergamot open to retry saving, or discard unsaved changes and close?"
)

// CloseResponse is emitted by the frontend in reply to an app:close-requested event.
type CloseResponse struct {
	ID        string `json:"id"`
	OK        bool   `json:"ok"`
	Cancelled bool   `json:"cancelled,omitempty"`
	Waiting   bool   `json:"waiting,omitempty"`
	Resuming  bool   `json:"resuming,omitempty"`
}

func parseCloseResponse(data any) (CloseResponse, bool) {
	switch v := data.(type) {
	case CloseResponse:
		return v, v.ID != ""
	case *CloseResponse:
		if v == nil {
			return CloseResponse{}, false
		}
		return *v, v.ID != ""
	case map[string]any:
		id, okID := v["id"].(string)
		ok, okBool := v["ok"].(bool)
		if !okID || !okBool || id == "" {
			return CloseResponse{}, false
		}
		cancelled, _ := v["cancelled"].(bool)
		waiting, _ := v["waiting"].(bool)
		resuming, _ := v["resuming"].(bool)
		return CloseResponse{
			ID:        id,
			OK:        ok,
			Cancelled: cancelled,
			Waiting:   waiting,
			Resuming:  resuming,
		}, true
	default:
		return CloseResponse{}, false
	}
}

type closeCoordinator struct {
	mu                sync.Mutex
	allowClose        bool
	pendingID         string
	dialogOpen        bool
	nextSeq           uint64
	timer             *time.Timer
	timeout           time.Duration
	emitCloseRequest   func(id string)
	emitCloseCancelled func(id string)
	closeWindow        func()
	discardAndClose   func()
	showUnsavedDialog func(message string, onDiscard func())
}

func (c *closeCoordinator) OnWindowClosing() (shouldCancel bool) {
	c.mu.Lock()
	if c.allowClose {
		c.mu.Unlock()
		return false
	}
	if c.pendingID != "" || c.dialogOpen {
		c.mu.Unlock()
		return true
	}

	c.nextSeq++
	reqID := strconv.FormatUint(c.nextSeq, 10)
	c.pendingID = reqID
	c.timer = time.AfterFunc(c.timeout, func() {
		c.onTimeout(reqID)
	})
	c.mu.Unlock()

	c.emitCloseRequest(reqID)
	return true
}

func (c *closeCoordinator) OnCloseResponse(resp CloseResponse) {
	c.mu.Lock()
	if resp.ID == "" || resp.ID != c.pendingID {
		c.mu.Unlock()
		return
	}
	if c.timer != nil {
		c.timer.Stop()
		c.timer = nil
	}
	if resp.Waiting {
		// Frontend is showing an interactive confirmation dialog; pause the
		// timeout while keeping the close request pending until the user decides.
		c.mu.Unlock()
		return
	}
	if resp.Resuming {
		// User confirmed saving; resume the timeout so a hung save still falls
		// back to the native timeout dialog instead of trapping the app.
		reqID := resp.ID
		c.timer = time.AfterFunc(c.timeout, func() {
			c.onTimeout(reqID)
		})
		c.mu.Unlock()
		return
	}
	c.pendingID = ""
	if resp.Cancelled {
		c.mu.Unlock()
		return
	}
	if resp.OK {
		c.allowClose = true
		c.mu.Unlock()
		c.closeWindow()
		return
	}
	c.dialogOpen = true
	c.mu.Unlock()

	c.promptUnsaved(resp.ID, closeSaveFailedMsg)
}

func (c *closeCoordinator) onTimeout(reqID string) {
	c.mu.Lock()
	if c.pendingID != reqID {
		c.mu.Unlock()
		return
	}
	c.pendingID = ""
	c.timer = nil
	c.dialogOpen = true
	c.mu.Unlock()

	c.promptUnsaved(reqID, closeSaveTimeoutMsg)
}

func (c *closeCoordinator) promptUnsaved(reqID string, message string) {
	go func() {
		var discardOnce sync.Once
		defer func() {
			c.mu.Lock()
			c.dialogOpen = false
			cancelled := !c.allowClose
			emitCancelled := c.emitCloseCancelled
			c.mu.Unlock()
			if cancelled && emitCancelled != nil {
				emitCancelled(reqID)
			}
		}()
		c.showUnsavedDialog(message, func() {
			discardOnce.Do(func() {
				c.mu.Lock()
				c.allowClose = true
				c.mu.Unlock()
				c.discardAndClose()
			})
		})
	}()
}
