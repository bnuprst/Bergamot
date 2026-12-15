# TODO

- [x] Fix undo/redo (`Ctrl/Cmd + Z`) inside Live Mode table cell editors (`tableWidget.ts`), including undoing inline formatting applied inside table cells.
- [x] Protect reference identifiers (`LinkLabel`) before unlinking in `insertLink` (`formatting.ts`), so selecting or placing the cursor inside `id` in `[see][id]` and pressing `Ctrl/Cmd + Shift + K` does not unlink it.
- [x] Preserve reference definitions when formatting collapsed (`[id][]`) or shortcut (`[id]`) reference links in `formatting.ts` by expanding them into explicit form (e.g. `[**id**][id]`).
- [ ] Optimize large-document shortcut reference lookup in `collectLinkReferenceLabels` (`formatting.ts`) — e.g. maintain an incremental reference index instead of synchronously parsing the full document (~1.2s on ~2 MB Markdown files).
