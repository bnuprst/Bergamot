# Bergamot roadmap

This plan covers runtime worktree updates, filename labels, Ukrainian and Polish UI translations, and formatted copying in Live Mode. The behavior described under “Current behavior” comes from source inspection. The remaining sections are proposed changes and verification steps.

## 1. Runtime worktree updates

### Current behavior

**Yes, the worktree updates while Bergamot is running.** There is no fixed polling interval.

| Change | Trigger | When the sidebar updates |
| --- | --- | --- |
| Create, rename or delete inside Bergamot | The Go service emits `created`, `renamed` or `deleted`. The frontend also refreshes after mutations. | As soon as the refresh requests complete. No watcher delay is required. |
| External add, removal, rename or edit | `WorkspaceService.syncWatcher` receives filesystem events through fsnotify. Each relevant event restarts a 250 ms timer. | After 250 ms of quiet, a successful reindex, and the frontend refresh. Continuous changes can postpone this indefinitely. |

In `workspaceservice.go`, the watcher covers eligible workspace directories recursively at setup and watches parent directories for individually opened files. Outside workspaces it filters events by the tracked path. An external rename does not guarantee that an open tab follows the file to its new path.

In `frontend/src/App.vue`, the `workspace:changed` listener calls `refreshWorkspaceData`. It reloads workspaces, standalone files and tags, prunes tree state, updates note ownership and reruns active filters. The 250 ms delay is only one part of the total time.

### Verify and harden

1. Establish a baseline with temporary workspaces in `workspaceservice_test.go`. Add, edit, rename, move between folders and delete Markdown files externally. Include atomic replacement, switching workspaces and two workspaces with identical filenames. Assert eventual state with bounded waits, without relying on a particular OS event sequence.
2. Move a populated folder into a workspace, then edit a deeply nested file after the first refresh. The current create handler adds only the new directory itself. Reuse the initial recursive registration logic for incoming subtrees, respecting ignore rules. Verify subsequent edits trigger refreshes.
3. Surface watcher errors and registration failures, currently silently ignored in the event path. Offer **Refresh workspace** to rebuild watches and reindex. Recover automatically from event overflow with one coalesced rescan. Keep dirty tabs intact and report missing files explicitly.
4. Measure duplicate refreshes from mutations and watcher events. If overlapping requests return stale state, serialize refreshes with one pending rerun, including active search. Measure sustained imports before introducing a maximum wait alongside the quiet timer.

**Done when** normal changes appear without reopening the workspace, nested changes continue to appear after moves, and failures have a visible recovery path. Record event-to-render latency for a small workspace and a large import separately.

## 2. Choose filenames or document titles

**Proposed setting** under Settings → Appearance → Worktree labels

| Choice | Example for `2026-12-24.md` with heading “Winter notes” |
| --- | --- |
| Document title (existing default) | Winter notes |
| File name | 2026-12-24.md |

- Add `worktreeLabel: 'title' | 'filename'` to `frontend/src/settings.ts`. Preserve the existing storage key and normalize missing or invalid values to `title`. Round-trip both values in settings tests.
- Add the selector in `components/SettingsDialog.vue`. Use a shared label helper for standalone files in `App.vue` and every recursive `components/FileTreeItem.vue` instance. Forward the preference through nested items. For title mode retain `title || name`, including existing frontmatter title precedence and backend fallback. For filename mode use `name` including the extension.
- Keep folder names, paths, rename inputs, sorting, tab labels, search results and exports unchanged. Keep full paths available on hover. Changing labels should require no disk scan or editor reload.
- Test nested files, duplicate titles, missing headings, a frontmatter title different from the heading, Ukrainian and Polish filenames, and external renames in each mode.

**Done when** applying the setting updates all visible tree levels and standalone files, survives restart, and preserves expansion, selection and unsaved content.

## 3. Ukrainian and Polish localization

1. Extend the English-only language type and settings validation to `en`, `uk` and `pl`. Present **English**, **Українська** and **Polski** in their own languages. Keep English as fallback and the default for existing profiles. Set the document language on startup and on change.
2. Create typed message catalogs under `frontend/src/i18n/` with English as the key contract. Use named parameters for paths, actions and counts. Use `Intl.PluralRules` for counts and translate complete sentences. Check key and placeholder parity in tests.
3. Inventory visible strings in `App.vue`, settings and export dialogs, tabs, tree actions, search, empty states, errors, keyboard hints, tooltips and accessibility labels. Include CodeMirror phrases and dynamically created table controls in `editor/tableWidget.ts`. Refresh existing widgets without discarding cell edits or undo history.
4. Cover Go-owned file pickers, unsaved-close prompts in `main.go` and user-facing service errors. Pass the selected locale to the backend at startup and when applied. Prefer stable error codes with localized messages and retain underlying diagnostics. Preserve native OS button labels where the OS controls them.
5. Translate new label and copy actions in the same changes that introduce them. Keep Markdown, filenames, user content and exported document text unchanged. Review terminology with fluent speakers, especially destructive actions.

**Done when** all three languages work after switching and restarting. Test 1, 2, 5, 11, 21 and 22 items, narrow sidebars, long dialog text, missing keys and Cyrillic/Polish diacritics. Verify language changes leave the active tab, caret and dirty state intact.

## 4. Formatted copying across the document

Use the requested Joplin interaction as the benchmark. A user should be able to drag from a paragraph through a table into a list, copy once, and paste formatted content in reading order. Row and table commands are useful first deliveries. The feature remains open until arbitrary selections work.

### A. Establish clipboard behavior

- Capture the current single-cell behavior in both rendered and editing states. Inspect actual clipboard formats on supported desktop WebViews. Include an unsaved cell edit. Record results in a rich editor, a plain-text editor and Bergamot.
- `editor/tableWidget.ts` intercepts cell mousedown and uses a textarea for editing. `editor/livePreview.ts` and CodeMirror own the surrounding document. Prototype selection across widget boundaries early. Verify forward and backward drags, keyboard extension and native Copy menu events before finalizing the interaction.
- Preserve Source Mode's existing exact Markdown copy and normal text selection inside a focused cell editor. Keep cut, paste and undo behavior unchanged.

### B. Build one clipboard serializer

- Add a pure module under `frontend/src/editor/`. Accept a snapshot of the current editor document, selection bounds and any pending cell text. Reuse Markdown parsing and `tableModel.ts` for rows, alignment and escaped pipes. Exclude decorations, controls, hidden delimiters and unrelated document content.
- Write both `text/html` and `text/plain` on the same copy event. Use semantic HTML for headings, paragraphs, emphasis, links, code, lists, quotes and tables. Preserve selected header cells and alignment. Never insert an unselected header. Escape text, allow safe link destinations only and omit executable markup.
- Proposed plain-text default for table-only selections is tab-separated cells and newline-separated rows for spreadsheet paste. Use readable text for mixed content. Provide **Copy as Markdown** for source fidelity. Test round trips through Bergamot's existing paste path before settling the default.
- Prefer synchronous clipboard event data. Verify menu and toolbar commands can write both formats in the packaged app. Only suppress native copy when the custom handler owns the selection and can supply the payload. Report plain-text fallback if rich clipboard support is unavailable.

### C. Deliver table selection

1. Add accessible **Copy row** and **Copy table** actions alongside existing table controls. Include the current editor value without forcing a save. Verify header-only selections, empty cells, inline formatting and multiline content.
2. Distinguish a click to edit from a drag to select using a movement threshold. Track anchor and focus cells, support Shift extension and keyboard selection, show the selected rectangle and clear it with Escape. Keep native selection inside an active textarea.
3. Support Ctrl/Cmd+C and context-menu Copy for a cell range, column, row or full table. Provide keyboard access to the same actions. Verify selection survives scrolling and clears safely on document changes or tab switches.

### D. Complete arbitrary document selection

- Map pointer endpoints to document positions, including offsets inside rendered cells. Use a linear range for selections crossing blocks and a rectangle for explicit grid selections. Define the transition when dragging outside the table and test re-entry in both directions.
- Serialize only intersecting content. Clip boundary text while retaining enclosing inline formatting, preserve block order and rebuild valid table fragments. Handle virtualized offscreen content from editor state. Support Shift+arrows and select-all from the document editor.
- Add fixtures for partial bold text, linked text, escaped pipes, reverse selection, two tables with text between them, list-to-cell and cell-to-paragraph ranges, Unicode and large documents. Assert both payloads and verify that copying never changes content, dirty state or undo history.

**Done when** a row, rectangle, whole table and mixed partial document selection paste correctly into a rich editor such as Word or LibreOffice Writer. Verify table shape in a spreadsheet and readable output in a plain-text editor. Record destination-specific limitations and test keyboard and mouse paths in packaged builds.

## Delivery order and release checks

1. Capture watcher and clipboard baselines first. Prototype the cross-widget selection interaction in parallel with settings work.
2. Ship the label preference and locale infrastructure, then complete both translations. Address watcher coverage and recovery independently.
3. Ship the serializer and row/table actions, then rectangular selection, then cross-block selection. Include translations and regression tests at every step.
4. Run `go test ./...` from the repository root and `npm test` plus `npm run build` from `frontend/`. Run packaged desktop checks on Windows, macOS and Linux for native clipboard, dialogs and filesystem events. Track OS, app version, destination and observed results.

## Additional improvements to consider

- Show the alternate title or filename alongside the full path in tree tooltips to distinguish duplicate titles without widening the sidebar.
- Offer **Reveal active note** to expand its ancestor folders after a move or search navigation.
- Add **Copy as Markdown** to the editor context menu for mixed selections as well as tables, with a documented policy for partial rows.
