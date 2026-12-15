# TODO

- [ ] Fix undo/redo (`Ctrl/Cmd + Z`) inside Live Mode table cell editors (`tableWidget.ts`), including undoing inline formatting applied inside table cells.
- [ ] Protect reference identifiers (`LinkLabel`) before unlinking in `insertLink` (`formatting.ts`), so selecting or placing the cursor inside `id` in `[see][id]` and pressing `Ctrl/Cmd + Shift + K` does not unlink it.
- [ ] Preserve reference definitions when formatting collapsed (`[id][]`) or shortcut (`[id]`) reference links in `formatting.ts` by expanding them into explicit form (e.g. `[**id**][id]`).
