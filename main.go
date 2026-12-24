package main

import (
	"embed"
	"log"
	"os"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

//go:embed all:frontend/dist
var assets embed.FS

func init() {
	application.RegisterEvent[string]("workspace:changed")
	application.RegisterEvent[string]("workspace:watcher-error")
	application.RegisterEvent[string]("app:close-requested")
	application.RegisterEvent[CloseResponse]("app:close-response")
	application.RegisterEvent[string]("app:close-cancelled")
	application.RegisterEvent[string]("app:discard-and-close")
}

func main() {
	workspace := NewWorkspaceService()
	workspace.OpenStartupArgs(os.Args[1:])

	app := application.New(application.Options{
		Name:        "bergamot",
		Description: "Lightweight WYSIWYG Markdown & Zettelkasten editor powered by Wails v3 and CodeMirror 6",
		Services: []application.Service{
			application.NewService(workspace),
		},
		Assets: application.AssetOptions{
			Handler: application.AssetFileServerFS(assets),
		},
		Mac: application.MacOptions{
			ApplicationShouldTerminateAfterLastWindowClosed: true,
		},
	})

	workspace.SetApp(app)

	win := app.Window.NewWithOptions(application.WebviewWindowOptions{
		Title:            "Bergamot",
		Width:            1180,
		Height:           760,
		MinWidth:         720,
		MinHeight:        480,
		BackgroundColour: application.NewRGB(24, 24, 27),
		URL:              "/",
	})

	coordinator := &closeCoordinator{
		timeout: 5 * time.Second,
		emitCloseRequest: func(id string) {
			app.Event.Emit("app:close-requested", id)
		},
		emitCloseCancelled: func(id string) {
			app.Event.Emit("app:close-cancelled", id)
		},
		closeWindow: func() {
			win.Close()
		},
		discardAndClose: func() {
			workspace.SetDiscarding(true)
			app.Event.Emit("app:discard-and-close", "")
			win.Close()
		},
		showUnsavedDialog: func(message string, onDiscard func()) {
			loc := getLocaleStrings(workspace.GetLocale())
			localizedMsg := message
			if message == closeSaveFailedMsg {
				localizedMsg = loc.closeSaveFailed
			} else if message == closeSaveTimeoutMsg {
				localizedMsg = loc.closeSaveTimeout
			}
			dlg := app.Dialog.Question().
				SetTitle(loc.unsavedTitle).
				SetMessage(localizedMsg)
			keepBtn := dlg.AddButton(loc.unsavedKeepOpen)
			keepBtn.SetAsDefault()
			keepBtn.SetAsCancel()
			discardBtn := dlg.AddButton(loc.unsavedDiscard)
			discardBtn.OnClick(onDiscard)
			dlg.AttachToWindow(win)
			dlg.Show()
		},
	}

	app.Event.On("app:close-response", func(e *application.CustomEvent) {
		if resp, ok := parseCloseResponse(e.Data); ok {
			coordinator.OnCloseResponse(resp)
		}
	})

	win.RegisterHook(events.Common.WindowClosing, func(event *application.WindowEvent) {
		if coordinator.OnWindowClosing() {
			event.Cancel()
		}
	})

	if err := app.Run(); err != nil {
		log.Fatal(err)
	}
}
