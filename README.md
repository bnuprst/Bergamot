# Bergamot

A lightweight, local-first Markdown and Zettelkasten desktop note editor powered by **Go**, **Wails v3**, **Vue 3**, and **CodeMirror 6**.

## Features

- **Multiple Workspaces & Individual Files** — Open multiple Markdown folders simultaneously alongside standalone individual files (via UI, `Ctrl/Cmd + O`, or CLI arguments), with live filesystem watching (`fsnotify`), collapsible file trees, and workspace/file path safety checks.
- **WYSIWYG Live Preview & Source Mode** — Built on CodeMirror 6 with one-click switching between Live Preview (headings, bold/italic/strikethrough, inline code, links, task checkboxes, blockquotes, fenced code blocks, horizontal rules, and `#tags`) and raw Markdown source, plus Live Mode keyboard shortcuts for inline and block formatting.
- **Interactive GFM Table Editor** — Renders Markdown pipe tables directly in Live mode with inline cell editing, keyboard navigation (`Tab`, `Shift+Tab`, `Enter`, `Escape`), and Zettlr-style floating edge controls for inserting/deleting rows and columns and toggling column alignment.
- **Instant Full-Text & `#tag` Search** — Fast in-memory Go indexing for instant full-text search with snippets and clickable `#tag` filtering.
- **Configurable Settings & Manual Saving** — Centralized settings dialog (`Ctrl/Cmd + ,`) for theme, default editing mode, font size, line wrapping, Source-mode line numbers, and configurable autosave (with customizable delay or full manual saving with unsaved-changes confirmation prompts on tab, workspace, and app close).
- **Dark & Light Themes** — Built-in theme toggle synchronized with Settings and persisted across sessions.

## Keyboard Shortcuts

### General & Navigation

| Shortcut | Action |
|---|---|
| `Ctrl/Cmd + K` or `Ctrl/Cmd + P` | Focus note search |
| `Ctrl/Cmd + ,` | Open Settings |
| `Ctrl/Cmd + O` | Open individual file(s) |
| `Ctrl/Cmd + N` | Create a new note |
| `Ctrl/Cmd + S` | Save immediately |
| `Ctrl/Cmd + W` | Close active tab |
| `Ctrl/Cmd + E` | Export active note |
| `Tab` / `Shift + Tab` (in table) | Move to next / previous cell (appends a row at the end) |
| `Enter` / `Escape` (in table) | Move down a row / cancel cell edit |

### Live Mode Formatting

| Shortcut | Action | Markdown |
|---|---|---|
| `Ctrl/Cmd + B` | Bold | `**text**` |
| `Ctrl/Cmd + I` | Italic | `*text*` |
| `Ctrl/Cmd + Shift + X` | Strikethrough | `~~text~~` |
| `` Ctrl/Cmd + ` `` | Inline code | `` `text` `` |
| `Ctrl/Cmd + Shift + K` | Insert / unwrap link | `[text](url)` |
| `Ctrl/Cmd + Alt + 1–6` | Heading level 1–6 | `#` through `######` |
| `Ctrl/Cmd + Shift + 7` | Ordered list | `1. text` |
| `Ctrl/Cmd + Shift + 8` | Bullet list | `- text` |
| `Ctrl/Cmd + Shift + 9` | Task list | `- [ ] text` |
| `Ctrl/Cmd + Shift + .` | Blockquote | `> text` |

## Installation

Download installers or portable binaries from [GitHub Releases](https://github.com/bnuprst/Bergamot/releases) (Windows `.exe`/`.zip`, macOS `.dmg`/`.zip`, Linux `.AppImage`/`.deb`/`.rpm`/`.tar.gz`), or install via a package manager:

### Windows (Scoop)

```powershell
scoop bucket add bnuprst https://github.com/bnuprst/scoop-bucket
scoop install bnuprst/bergamot
```

### macOS (Homebrew)

```sh
brew install --cask bnuprst/tap/bergamot
```

> **Note:** Builds are not yet Apple-notarized. If macOS Gatekeeper blocks the first launch, run `xattr -cr /Applications/Bergamot.app` or allow Bergamot in **System Settings → Privacy & Security**.

### Releasing

See [packaging/README.md](packaging/README.md) for automated release and package-manager tap setup.

## Tech Stack

- **Backend:** Go (`1.26+`), [Wails v3](https://v3.wails.io/), `fsnotify`
- **Frontend:** Vue 3, TypeScript, Vite, [CodeMirror 6](https://codemirror.net/)

## Getting Started

### Prerequisites

- [Go](https://go.dev/) 1.26+
- [Node.js](https://nodejs.org/) 22+ and `npm`
- [Wails v3 CLI](https://v3.wails.io/) (for `wails3 dev` / packaging)

### Install Frontend Dependencies

```sh
npm --prefix frontend install
```

### Run in Development Mode

```sh
wails3 dev
```

### Build for Production

Using Wails v3:

```sh
wails3 build
```

Or manually (frontend bundle + embedded Go desktop binary):

```sh
npm --prefix frontend run build
go build -tags production -trimpath -buildvcs=false -ldflags="-w -s -H windowsgui" -o bin/bergamot.exe .
```

### Run Tests

```sh
# Frontend unit & integration tests (table model, CodeMirror table widget, note lifecycle)
npm --prefix frontend test

# Backend Go tests (workspace service, path safety, close coordinator)
go test -v ./...
```

## Project Structure

```text
.
├── main.go                       # Wails v3 app setup, window hooks, and embedded frontend
├── close_coordinator.go          # Correlated close-flush and unsaved-changes dialog state machine
├── workspaceservice.go           # Workspace indexing, file watching, search, tags, and file CRUD
├── frontend/
│   ├── src/
│   │   ├── App.vue               # Main layout, sidebar, search/tags, top/status bars, and dialogs
│   │   ├── settings.ts           # Centralized versioned settings store and legacy migration
│   │   ├── noteLifecycle.ts      # Async note open/edit/autosave/rename/delete coordinator
│   │   ├── components/
│   │   │   ├── MarkdownEditor.vue # CodeMirror 6 wrapper with theme, preferences & Live/Source toggle
│   │   │   ├── SettingsDialog.vue # Categorized Settings dialog (General, Editor, Files)
│   │   │   └── FileTreeItem.vue   # Recursive workspace folder/note tree item
│   │   └── editor/
│   │       ├── formatting.ts     # Live Mode Markdown formatting commands & keymap
│   │       ├── livePreview.ts    # CodeMirror 6 Live Preview decorations & theme
│   │       ├── tableModel.ts     # GFM pipe table parser, cell escaping, and structural mutations
│   │       └── tableWidget.ts    # Interactive table widget with Zettlr-style floating controls
│   └── tests/                    # Node test suites for table model, integration, and lifecycle
└── build/                        # Wails v3 platform build configurations & icons
```
