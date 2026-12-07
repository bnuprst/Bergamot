package main

import (
	"embed"
	"log"

	"github.com/wailsapp/wails/v3/pkg/application"
)

//go:embed all:frontend/dist
var assets embed.FS

func init() {
	application.RegisterEvent[string]("workspace:changed")
}

func main() {
	workspace := NewWorkspaceService()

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

	app.Window.NewWithOptions(application.WebviewWindowOptions{
		Title:            "Bergamot",
		Width:            1180,
		Height:           760,
		MinWidth:         720,
		MinHeight:        480,
		BackgroundColour: application.NewRGB(24, 24, 27),
		URL:              "/",
	})

	if err := app.Run(); err != nil {
		log.Fatal(err)
	}
}
