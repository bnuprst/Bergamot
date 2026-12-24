package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func newTestWorkspaceService(roots ...string) *WorkspaceService {
	s := &WorkspaceService{
		notes:      make(map[string]*indexedNote),
		skipConfig: true,
	}
	for _, r := range roots {
		if canon, err := canonicalPath(r); err == nil {
			s.workspaces = append(s.workspaces, canon)
		}
	}
	return s
}

func TestIsDialogCancelled(t *testing.T) {
	if !isDialogCancelled(context.Canceled) {
		t.Fatal("expected context.Canceled to be detected as cancelled")
	}
	if !isDialogCancelled(errors.New("cancelled by user")) {
		t.Fatal("expected 'cancelled by user' to be detected as cancelled")
	}
	if !isDialogCancelled(errors.New("Canceled By User")) {
		t.Fatal("expected 'Canceled By User' to be detected as cancelled")
	}
	if isDialogCancelled(errors.New("failed to open cancel-notes.md")) {
		t.Fatal("expected unrelated error mentioning 'cancel' not to be treated as dialog cancellation")
	}
	if isDialogCancelled(nil) {
		t.Fatal("expected nil error not to be treated as cancelled")
	}
}

func TestResolvePathBlocksTraversalAndAllowsValidPaths(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	svc := newTestWorkspaceService(root)

	// Valid relative path
	abs, key, wsRoot, isStandalone, err := svc.resolvePath("notes/idea.md")
	if err != nil {
		t.Fatalf("expected valid path, got error: %v", err)
	}
	if isStandalone {
		t.Fatal("expected workspace file not to be marked standalone")
	}
	if wsRoot == "" {
		t.Fatal("expected workspace root to be returned")
	}
	if filepath.Dir(abs) != filepath.Join(root, "notes") {
		t.Fatalf("unexpected abs path: %q", abs)
	}
	expectedKey, _ := canonicalPath(filepath.Join(root, "notes", "idea.md"))
	if key != expectedKey {
		t.Fatalf("expected key %q, got %q", expectedKey, key)
	}

	// Lexical traversal
	for _, bad := range []string{"../outside.md", "notes/../../outside.md", "..", "."} {
		if _, _, _, _, err := svc.resolvePath(bad); err == nil {
			t.Fatalf("expected traversal path %q to be rejected", bad)
		}
	}

	// Unopened absolute path outside workspace
	outsideFile := filepath.Join(outside, "nope.md")
	if _, _, _, _, err := svc.resolvePath(outsideFile); err == nil {
		t.Fatalf("expected unopened absolute path %q to be rejected", outsideFile)
	}
}

func TestResolvePathBlocksSymlinkEscape(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	outsideFile := filepath.Join(outside, "secret.md")
	if err := os.WriteFile(outsideFile, []byte("secret"), 0o644); err != nil {
		t.Fatalf("failed to create outside file: %v", err)
	}

	linkFile := filepath.Join(root, "escape.md")
	if err := os.Symlink(outsideFile, linkFile); err != nil {
		t.Skipf("symlinks unavailable in this environment: %v", err)
	}

	linkDir := filepath.Join(root, "escape-dir")
	if err := os.Symlink(outside, linkDir); err != nil {
		t.Skipf("directory symlinks unavailable in this environment: %v", err)
	}

	svc := newTestWorkspaceService(root)

	if _, _, _, _, err := svc.resolvePath("escape.md"); err == nil {
		t.Fatal("expected file symlink escaping workspace to be rejected")
	}
	if _, _, _, _, err := svc.resolvePath("escape-dir/new.md"); err == nil {
		t.Fatal("expected new file under escaping directory symlink to be rejected")
	}
	if _, _, _, _, err := svc.resolvePath(linkFile); err == nil {
		t.Fatal("expected absolute file symlink escaping workspace to be rejected")
	}
}

func TestReindexSkipsExternalSymlinks(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()

	insideFile := filepath.Join(root, "inside.md")
	if err := os.WriteFile(insideFile, []byte("# Inside\nHello #inside-tag"), 0o644); err != nil {
		t.Fatalf("failed to create inside file: %v", err)
	}

	outsideFile := filepath.Join(outside, "secret.md")
	if err := os.WriteFile(outsideFile, []byte("# Secret\nConfidential #secret-tag"), 0o644); err != nil {
		t.Fatalf("failed to create outside file: %v", err)
	}

	linkFile := filepath.Join(root, "escape.md")
	if err := os.Symlink(outsideFile, linkFile); err != nil {
		t.Skipf("symlinks unavailable in this environment: %v", err)
	}

	svc := newTestWorkspaceService(root)
	if err := svc.reindex(); err != nil {
		t.Fatalf("reindex failed: %v", err)
	}

	insideKey, _ := canonicalPath(insideFile)
	escapeKey, _ := canonicalPath(linkFile)

	if _, ok := svc.notes[insideKey]; !ok {
		t.Fatalf("expected %q to be indexed", insideKey)
	}
	if _, ok := svc.notes[escapeKey]; ok {
		t.Fatalf("expected external symlink %q NOT to be indexed", escapeKey)
	}
	if hits := svc.Search("Confidential", ""); len(hits) != 0 {
		t.Fatalf("expected external symlink content not to appear in search, got %d hits", len(hits))
	}
	for _, tc := range svc.GetTags() {
		if tc.Tag == "secret-tag" {
			t.Fatal("expected external symlink tag not to appear in tags")
		}
	}
}

func TestSaveFileIgnoredWhenDiscarding(t *testing.T) {
	root := t.TempDir()
	notePath := filepath.Join(root, "note.md")
	if err := os.WriteFile(notePath, []byte("original"), 0o644); err != nil {
		t.Fatalf("failed to seed note: %v", err)
	}

	svc := newTestWorkspaceService(root)
	svc.SetDiscarding(true)

	if err := svc.SaveFile("note.md", "should-not-write"); err != nil {
		t.Fatalf("unexpected error while discarding: %v", err)
	}

	raw, err := os.ReadFile(notePath)
	if err != nil {
		t.Fatalf("failed to read note: %v", err)
	}
	if string(raw) != "original" {
		t.Fatalf("expected original content to remain untouched, got %q", string(raw))
	}
}

func TestMultipleWorkspacesLifecycleAndSearch(t *testing.T) {
	ws1 := t.TempDir()
	ws2 := t.TempDir()

	if err := os.WriteFile(filepath.Join(ws1, "alpha.md"), []byte("# Alpha Note\nShared keyword #shared #ws1"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws2, "beta.md"), []byte("# Beta Note\nShared keyword #shared #ws2"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc := newTestWorkspaceService()
	c1, err := svc.AddWorkspace(ws1)
	if err != nil {
		t.Fatalf("AddWorkspace ws1 failed: %v", err)
	}
	c2, err := svc.AddWorkspace(ws2)
	if err != nil {
		t.Fatalf("AddWorkspace ws2 failed: %v", err)
	}
	// Adding duplicate workspace should not duplicate it.
	if _, err := svc.AddWorkspace(ws1); err != nil {
		t.Fatalf("duplicate AddWorkspace failed: %v", err)
	}

	roots, err := svc.GetWorkspaces()
	if err != nil {
		t.Fatalf("GetWorkspaces failed: %v", err)
	}
	if len(roots) != 2 {
		t.Fatalf("expected 2 workspaces, got %d", len(roots))
	}

	// Unified search across both workspaces
	hits := svc.Search("Shared keyword", "")
	if len(hits) != 2 {
		t.Fatalf("expected 2 search hits across workspaces, got %d", len(hits))
	}

	// Unified tags across both workspaces
	tags := svc.GetTags()
	tagCounts := make(map[string]int)
	for _, tc := range tags {
		tagCounts[tc.Tag] = tc.Count
	}
	if tagCounts["shared"] != 2 || tagCounts["ws1"] != 1 || tagCounts["ws2"] != 1 {
		t.Fatalf("unexpected tag counts: %+v", tagCounts)
	}

	// Create a new file specifically in ws2
	createdPath, err := svc.CreateFile(c2, "gamma")
	if err != nil {
		t.Fatalf("CreateFile in ws2 failed: %v", err)
	}
	doc, err := svc.ReadFile(createdPath)
	if err != nil {
		t.Fatalf("ReadFile created note failed: %v", err)
	}
	if doc.WorkspacePath != c2 || doc.RelPath != "gamma.md" || doc.IsStandalone {
		t.Fatalf("unexpected NoteDocument metadata: %+v", doc)
	}

	// Remove ws1 without deleting its files on disk
	if err := svc.RemoveWorkspace(c1); err != nil {
		t.Fatalf("RemoveWorkspace failed: %v", err)
	}
	roots, _ = svc.GetWorkspaces()
	if len(roots) != 1 || !samePath(roots[0].Path, c2) {
		t.Fatalf("expected only ws2 remaining, got %+v", roots)
	}
	if _, err := os.Stat(filepath.Join(ws1, "alpha.md")); err != nil {
		t.Fatal("expected ws1 files to remain on disk after RemoveWorkspace")
	}
	// Reading a file from removed workspace should now be rejected
	if _, err := svc.ReadFile(filepath.Join(ws1, "alpha.md")); err == nil {
		t.Fatal("expected ReadFile on removed workspace to fail")
	}
}

func TestStandaloneFilesLifecycleAndDeduplication(t *testing.T) {
	dir := t.TempDir()
	ws := t.TempDir()

	standalonePath := filepath.Join(dir, "scratch.md")
	if err := os.WriteFile(standalonePath, []byte("# Scratch\nSolo note #solo"), 0o644); err != nil {
		t.Fatal(err)
	}
	wsFile := filepath.Join(ws, "inside.md")
	if err := os.WriteFile(wsFile, []byte("# Inside\nWorkspace note #ws"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc := newTestWorkspaceService()

	// Open standalone file without any workspace open
	opened, err := svc.OpenStandaloneFile(standalonePath)
	if err != nil {
		t.Fatalf("OpenStandaloneFile failed: %v", err)
	}
	openList := svc.GetOpenFiles()
	if len(openList) != 1 || openList[0].Path != opened || !openList[0].IsStandalone {
		t.Fatalf("unexpected open files list: %+v", openList)
	}

	// Read, edit, save, search, and tag standalone file
	doc, err := svc.ReadFile(opened)
	if err != nil {
		t.Fatalf("ReadFile standalone failed: %v", err)
	}
	if !doc.IsStandalone || doc.Title != "Scratch" {
		t.Fatalf("unexpected standalone doc: %+v", doc)
	}
	if err := svc.SaveFile(opened, "# Scratch Updated\nEdited body #solo #updated"); err != nil {
		t.Fatalf("SaveFile standalone failed: %v", err)
	}
	if hits := svc.Search("Edited body", "updated"); len(hits) != 1 || !hits[0].IsStandalone {
		t.Fatalf("expected standalone search hit, got %+v", hits)
	}

	// Rename standalone file (must reject path separators)
	if _, err := svc.RenameFile(opened, "../escape.md"); err == nil {
		t.Fatal("expected rename with path separator to fail")
	}
	renamed, err := svc.RenameFile(opened, "renamed-scratch.md")
	if err != nil {
		t.Fatalf("RenameFile standalone failed: %v", err)
	}
	openList = svc.GetOpenFiles()
	if len(openList) != 1 || openList[0].Path != renamed {
		t.Fatalf("expected open files list to update after rename, got %+v", openList)
	}

	// Close standalone file without deleting it on disk
	if err := svc.CloseStandaloneFile(renamed); err != nil {
		t.Fatalf("CloseStandaloneFile failed: %v", err)
	}
	if len(svc.GetOpenFiles()) != 0 {
		t.Fatal("expected open files to be empty after CloseStandaloneFile")
	}
	if _, err := os.Stat(osPath(renamed)); err != nil {
		t.Fatal("expected closed standalone file to remain on disk")
	}
	if _, err := svc.ReadFile(renamed); err == nil {
		t.Fatal("expected ReadFile on closed standalone file to be rejected")
	}

	// Re-open standalone file inside a folder, then add that folder as workspace -> should fold into workspace
	wsFileOpened, err := svc.OpenStandaloneFile(wsFile)
	if err != nil {
		t.Fatalf("OpenStandaloneFile wsFile failed: %v", err)
	}
	if len(svc.GetOpenFiles()) != 1 {
		t.Fatalf("expected 1 open file before adding workspace, got %d", len(svc.GetOpenFiles()))
	}
	if _, err := svc.AddWorkspace(ws); err != nil {
		t.Fatalf("AddWorkspace failed: %v", err)
	}
	if len(svc.GetOpenFiles()) != 0 {
		t.Fatalf("expected standalone file covered by added workspace to be pruned, got %+v", svc.GetOpenFiles())
	}
	// Opening a file that is already inside an open workspace should not add it to openFiles
	if _, err := svc.OpenStandaloneFile(wsFile); err != nil {
		t.Fatalf("OpenStandaloneFile inside workspace failed: %v", err)
	}
	if len(svc.GetOpenFiles()) != 0 {
		t.Fatalf("expected file inside open workspace not to be duplicated in openFiles, got %+v", svc.GetOpenFiles())
	}
	if _, err := svc.ReadFile(wsFileOpened); err != nil {
		t.Fatalf("expected file inside workspace to remain readable: %v", err)
	}
}

func TestOpenStartupArgs(t *testing.T) {
	ws := t.TempDir()
	fileDir := t.TempDir()
	soloFile := filepath.Join(fileDir, "cli-note.md")
	if err := os.WriteFile(soloFile, []byte("# CLI Note\nHello"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc := newTestWorkspaceService()
	svc.OpenStartupArgs([]string{"--some-flag", ws, soloFile})

	roots, _ := svc.GetWorkspaces()
	if len(roots) != 1 {
		t.Fatalf("expected 1 workspace from startup args, got %d", len(roots))
	}
	expectedSolo, _ := canonicalPath(soloFile)
	initial := svc.GetInitialNote()
	if !samePath(initial, expectedSolo) {
		t.Fatalf("expected initial note %q, got %q", expectedSolo, initial)
	}
	if second := svc.GetInitialNote(); second != "" {
		t.Fatalf("expected GetInitialNote to clear after first call, got %q", second)
	}
}

func TestOpenStartupArgsMultipleFiles(t *testing.T) {
	dir := t.TempDir()
	fileA := filepath.Join(dir, "a.md")
	fileB := filepath.Join(dir, "b.md")
	if err := os.WriteFile(fileA, []byte("# A"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fileB, []byte("# B"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc := newTestWorkspaceService()
	svc.OpenStartupArgs([]string{fileA, fileB, fileA})

	got := svc.GetInitialNotes()
	if len(got) != 2 {
		t.Fatalf("expected 2 deduplicated initial notes, got %d (%v)", len(got), got)
	}
	canonA, _ := canonicalPath(fileA)
	canonB, _ := canonicalPath(fileB)
	if !samePath(got[0], canonA) || !samePath(got[1], canonB) {
		t.Fatalf("expected [%q, %q], got %v", canonA, canonB, got)
	}
	if second := svc.GetInitialNotes(); len(second) != 0 {
		t.Fatalf("expected GetInitialNotes to clear after first call, got %v", second)
	}
}

func TestGetWorkspacesMarksTreeIncompleteWhenRootUnreadable(t *testing.T) {
	dir := t.TempDir()
	wsDir := filepath.Join(dir, "temp-ws")
	if err := os.MkdirAll(wsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	svc := newTestWorkspaceService()
	if _, err := svc.AddWorkspace(wsDir); err != nil {
		t.Fatal(err)
	}

	// Remove the workspace directory to simulate a temporarily inaccessible root
	if err := os.RemoveAll(wsDir); err != nil {
		t.Fatal(err)
	}

	roots, err := svc.GetWorkspaces()
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(roots) != 1 {
		t.Fatalf("expected 1 workspace root, got %d", len(roots))
	}
	if !roots[0].TreeIncomplete {
		t.Fatalf("expected TreeIncomplete=true when workspace root cannot be read")
	}
}

func TestRenamedStandaloneFileReceivesWatcherUpdates(t *testing.T) {
	dir := t.TempDir()
	origPath := filepath.Join(dir, "solo.md")
	if err := os.WriteFile(origPath, []byte("# Solo\nInitial content #initial"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc := newTestWorkspaceService()
	defer func() {
		svc.mu.Lock()
		if svc.stopWatch != nil {
			close(svc.stopWatch)
			svc.stopWatch = nil
		}
		if svc.watcher != nil {
			_ = svc.watcher.Close()
			svc.watcher = nil
		}
		svc.mu.Unlock()
	}()

	opened, err := svc.OpenStandaloneFile(origPath)
	if err != nil {
		t.Fatalf("OpenStandaloneFile failed: %v", err)
	}

	renamed, err := svc.RenameFile(opened, "solo-renamed.md")
	if err != nil {
		t.Fatalf("RenameFile failed: %v", err)
	}

	// Simulate an external edit to the renamed standalone file on disk.
	if err := os.WriteFile(osPath(renamed), []byte("# Solo Renamed\nExternal update #external-watch"), 0o644); err != nil {
		t.Fatalf("external WriteFile failed: %v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if hits := svc.Search("External update", "external-watch"); len(hits) == 1 && samePath(hits[0].Path, renamed) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("expected watcher to reindex external edit to renamed standalone file")
}

func TestNonMarkdownAndIgnoredFilesStayInOpenFiles(t *testing.T) {
	ws := t.TempDir()
	hiddenDir := filepath.Join(ws, ".hidden")
	if err := os.MkdirAll(hiddenDir, 0o755); err != nil {
		t.Fatal(err)
	}

	visibleMd := filepath.Join(ws, "visible.md")
	txtFile := filepath.Join(ws, "notes.txt")
	hiddenMd := filepath.Join(hiddenDir, "secret.md")

	if err := os.WriteFile(visibleMd, []byte("# Visible\nWorkspace note"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(txtFile, []byte("Plain text notes #txt-tag"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(hiddenMd, []byte("# Hidden\nHidden note #hidden-tag"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc := newTestWorkspaceService()
	wsCanon, err := svc.AddWorkspace(ws)
	if err != nil {
		t.Fatalf("AddWorkspace failed: %v", err)
	}

	// Opening non-Markdown and ignored-dir files inside an open workspace must keep them in OpenFiles.
	openedTxt, err := svc.OpenStandaloneFile(txtFile)
	if err != nil {
		t.Fatalf("OpenStandaloneFile txt failed: %v", err)
	}
	openedHidden, err := svc.OpenStandaloneFile(hiddenMd)
	if err != nil {
		t.Fatalf("OpenStandaloneFile hidden md failed: %v", err)
	}

	openList := svc.GetOpenFiles()
	if len(openList) != 2 {
		t.Fatalf("expected 2 standalone open files (txt + hidden md), got %+v", openList)
	}

	docTxt, err := svc.ReadFile(openedTxt)
	if err != nil || !docTxt.IsStandalone {
		t.Fatalf("expected txt file to be readable as standalone, got doc=%+v err=%v", docTxt, err)
	}
	docHidden, err := svc.ReadFile(openedHidden)
	if err != nil || !docHidden.IsStandalone {
		t.Fatalf("expected hidden md file to be readable as standalone, got doc=%+v err=%v", docHidden, err)
	}

	// Removing the workspace must leave explicitly opened non-tree files in OpenFiles and readable.
	if err := svc.RemoveWorkspace(wsCanon); err != nil {
		t.Fatalf("RemoveWorkspace failed: %v", err)
	}
	if len(svc.GetOpenFiles()) != 2 {
		t.Fatalf("expected both standalone files to remain open after removing workspace, got %+v", svc.GetOpenFiles())
	}
	if _, err := svc.ReadFile(openedTxt); err != nil {
		t.Fatalf("expected txt file to remain readable after removing workspace: %v", err)
	}

	// Re-adding the workspace should NOT prune txtFile or hiddenMd, while visibleMd should be pruned.
	if _, err := svc.OpenStandaloneFile(visibleMd); err != nil {
		t.Fatalf("OpenStandaloneFile visibleMd failed: %v", err)
	}
	if len(svc.GetOpenFiles()) != 3 {
		t.Fatalf("expected 3 standalone files before re-adding workspace, got %d", len(svc.GetOpenFiles()))
	}
	if _, err := svc.AddWorkspace(ws); err != nil {
		t.Fatalf("re-AddWorkspace failed: %v", err)
	}
	if len(svc.GetOpenFiles()) != 2 {
		t.Fatalf("expected only visible.md to be pruned when re-adding workspace, got %+v", svc.GetOpenFiles())
	}
}

func TestStandaloneFileReplacedBySymlinkBlocked(t *testing.T) {
	dir := t.TempDir()
	otherDir := t.TempDir()

	soloPath := filepath.Join(dir, "solo.md")
	secretPath := filepath.Join(otherDir, "secret.md")
	if err := os.WriteFile(soloPath, []byte("# Solo\nOriginal"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(secretPath, []byte("DO NOT OVERWRITE"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc := newTestWorkspaceService()
	opened, err := svc.OpenStandaloneFile(soloPath)
	if err != nil {
		t.Fatalf("OpenStandaloneFile failed: %v", err)
	}

	// Replace the opened standalone file with a symlink to an unrelated file.
	if err := os.Remove(soloPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secretPath, soloPath); err != nil {
		t.Skipf("symlinks unavailable in this environment: %v", err)
	}

	if err := svc.SaveFile(opened, "corrupted"); err == nil {
		t.Fatal("expected SaveFile to reject standalone file replaced with symlink")
	}
	if _, err := svc.ReadFile(opened); err == nil {
		t.Fatal("expected ReadFile to reject standalone file replaced with symlink")
	}

	raw, err := os.ReadFile(secretPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != "DO NOT OVERWRITE" {
		t.Fatalf("unrelated symlink target was modified: %q", string(raw))
	}
}

func TestRejectsBinaryAndInvalidUTF8Files(t *testing.T) {
	dir := t.TempDir()
	ws := t.TempDir()

	nulFile := filepath.Join(dir, "image.png")
	if err := os.WriteFile(nulFile, []byte{0x89, 'P', 'N', 'G', 0x00, 0x01, 0x02}, 0o644); err != nil {
		t.Fatal(err)
	}
	badUTF8File := filepath.Join(dir, "latin1.txt")
	if err := os.WriteFile(badUTF8File, []byte{0xff, 0xfe, 'a', 'b'}, 0o644); err != nil {
		t.Fatal(err)
	}
	badWsMd := filepath.Join(ws, "corrupt.md")
	if err := os.WriteFile(badWsMd, []byte{0x00, 0xff, 'x'}, 0o644); err != nil {
		t.Fatal(err)
	}

	svc := newTestWorkspaceService(ws)

	if _, err := svc.OpenStandaloneFile(nulFile); err == nil {
		t.Fatal("expected binary file with NUL bytes to be rejected by OpenStandaloneFile")
	}
	if _, err := svc.OpenStandaloneFile(badUTF8File); err == nil {
		t.Fatal("expected invalid UTF-8 file to be rejected by OpenStandaloneFile")
	}
	if len(svc.GetOpenFiles()) != 0 {
		t.Fatalf("expected rejected binary files not to be added to openFiles, got %+v", svc.GetOpenFiles())
	}
	if _, err := svc.ReadFile(badWsMd); err == nil {
		t.Fatal("expected ReadFile to reject binary file inside workspace")
	}
}

func TestRenamingStandaloneFileIntoWorkspaceTransfersOwnership(t *testing.T) {
	ws := t.TempDir()
	draftTxt := filepath.Join(ws, "draft.txt")
	if err := os.WriteFile(draftTxt, []byte("# Draft\nHello #draft"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc := newTestWorkspaceService()
	wsCanon, err := svc.AddWorkspace(ws)
	if err != nil {
		t.Fatalf("AddWorkspace failed: %v", err)
	}

	opened, err := svc.OpenStandaloneFile(draftTxt)
	if err != nil {
		t.Fatalf("OpenStandaloneFile failed: %v", err)
	}
	if len(svc.GetOpenFiles()) != 1 {
		t.Fatalf("expected draft.txt in openFiles, got %+v", svc.GetOpenFiles())
	}

	// Rename draft.txt -> draft.md; it is now visible in ws tree and must leave openFiles.
	renamed, err := svc.RenameFile(opened, "draft.md")
	if err != nil {
		t.Fatalf("RenameFile failed: %v", err)
	}
	if len(svc.GetOpenFiles()) != 0 {
		t.Fatalf("expected renamed draft.md to be removed from openFiles, got %+v", svc.GetOpenFiles())
	}

	doc, err := svc.ReadFile(renamed)
	if err != nil {
		t.Fatalf("ReadFile renamed note failed: %v", err)
	}
	if doc.IsStandalone || !samePath(doc.WorkspacePath, wsCanon) || doc.RelPath != "draft.md" {
		t.Fatalf("expected renamed note to be workspace-owned, got %+v", doc)
	}
}

func TestLoadFromConfigRejectsSymlinkSwappedWhileClosed(t *testing.T) {
	dir := t.TempDir()
	otherDir := t.TempDir()

	soloPath := filepath.Join(dir, "solo.md")
	secretPath := filepath.Join(otherDir, "secret.md")
	if err := os.WriteFile(soloPath, []byte("# Solo\nOriginal"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(secretPath, []byte("# Secret\nPrivate"), 0o644); err != nil {
		t.Fatal(err)
	}

	canonSolo, err := canonicalPath(soloPath)
	if err != nil {
		t.Fatal(err)
	}
	realSolo, err := filepath.EvalSymlinks(soloPath)
	if err != nil {
		t.Fatal(err)
	}

	// Simulate replacing solo.md with a symlink to secret.md while Bergamot is closed.
	if err := os.Remove(soloPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secretPath, soloPath); err != nil {
		t.Skipf("symlinks unavailable in this environment: %v", err)
	}

	// 1. Config with persisted target must reject the swapped symlink on startup.
	restarted := newTestWorkspaceService()
	restarted.loadFromConfig(appConfig{
		OpenFiles:       []string{canonSolo},
		OpenFileTargets: map[string]string{canonSolo: filepath.Clean(realSolo)},
	})
	if len(restarted.GetOpenFiles()) != 0 {
		t.Fatalf("expected symlink-swapped file to be rejected on startup, got %+v", restarted.GetOpenFiles())
	}
	if _, err := restarted.ReadFile(canonSolo); err == nil {
		t.Fatal("expected rejected symlink-swapped file not to be readable")
	}

	// 2. Legacy config without OpenFileTargets must also not auto-trust a symlink.
	legacy := newTestWorkspaceService()
	legacy.loadFromConfig(appConfig{
		OpenFiles: []string{canonSolo},
	})
	if len(legacy.GetOpenFiles()) != 0 {
		t.Fatalf("expected legacy config not to auto-trust symlink on startup, got %+v", legacy.GetOpenFiles())
	}
}

func TestStaleReindexSnapshotDoesNotOverwriteNewerMutations(t *testing.T) {
	ws1 := t.TempDir()
	ws2 := t.TempDir()

	note1 := filepath.Join(ws1, "one.md")
	note2 := filepath.Join(ws2, "two.md")
	if err := os.WriteFile(note1, []byte("# One\nOld body #old"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(note2, []byte("# Two\nWS2 body #ws2"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc := newTestWorkspaceService()
	c1, err := svc.AddWorkspace(ws1)
	if err != nil {
		t.Fatal(err)
	}
	c2, err := svc.AddWorkspace(ws2)
	if err != nil {
		t.Fatal(err)
	}

	// Capture an index snapshot before mutations occur (simulating an in-flight fsnotify reindex).
	svc.mu.RLock()
	staleEpoch := svc.indexEpoch
	staleWorkspaces := append([]string(nil), svc.workspaces...)
	staleOpenFiles := append([]string(nil), svc.openFiles...)
	staleTargets := make(map[string]string, len(svc.openFileTargets))
	for k, v := range svc.openFileTargets {
		staleTargets[k] = v
	}
	svc.mu.RUnlock()
	staleSnapshot := buildIndexSnapshot(staleWorkspaces, staleOpenFiles, staleTargets)

	// Perform newer mutations: save updated content in ws1 and remove ws2.
	if err := svc.SaveFile(note1, "# One\nFresh saved body #fresh"); err != nil {
		t.Fatalf("SaveFile failed: %v", err)
	}
	if err := svc.RemoveWorkspace(c2); err != nil {
		t.Fatalf("RemoveWorkspace failed: %v", err)
	}

	// Late stale reindex snapshot must be rejected and leave newer state intact.
	if committed := svc.commitIndexSnapshot(staleEpoch, staleSnapshot); committed {
		t.Fatal("expected stale reindex snapshot to be rejected")
	}

	if hits := svc.Search("Fresh saved body", "fresh"); len(hits) != 1 {
		t.Fatalf("expected newer saved content to remain indexed, got %+v", hits)
	}
	if hits := svc.Search("WS2 body", "ws2"); len(hits) != 0 {
		t.Fatalf("expected removed workspace notes not to be restored, got %+v", hits)
	}
	_ = c1
}

func TestReindexRetriesAfterConcurrentMutation(t *testing.T) {
	ws1 := t.TempDir()
	ws2 := t.TempDir()

	note1 := filepath.Join(ws1, "one.md")
	note2 := filepath.Join(ws2, "two.md")
	if err := os.WriteFile(note1, []byte("# One\nInitial"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(note2, []byte("# Two\nNew workspace note #ws2-added"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc := newTestWorkspaceService()
	if _, err := svc.AddWorkspace(ws1); err != nil {
		t.Fatal(err)
	}

	// Run SaveFile concurrently while adding ws2 to exercise reindex retry on epoch contention.
	done := make(chan error, 1)
	go func() {
		done <- svc.SaveFile(note1, "# One\nConcurrent save #concurrent-save")
	}()
	if _, err := svc.AddWorkspace(ws2); err != nil {
		t.Fatalf("AddWorkspace ws2 failed: %v", err)
	}
	if err := <-done; err != nil {
		t.Fatalf("concurrent SaveFile failed: %v", err)
	}

	if hits := svc.Search("Concurrent save", "concurrent-save"); len(hits) != 1 {
		t.Fatalf("expected concurrent save to be indexed, got %+v", hits)
	}
	if hits := svc.Search("New workspace note", "ws2-added"); len(hits) != 1 {
		t.Fatalf("expected newly added workspace note to be indexed after retry, got %+v", hits)
	}
}

func TestSaveFileCheckedDetectsExternalModification(t *testing.T) {
	ws := t.TempDir()
	notePath := filepath.Join(ws, "note.md")
	if err := os.WriteFile(notePath, []byte("# Initial\nOriginal"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc := newTestWorkspaceService()
	if _, err := svc.AddWorkspace(ws); err != nil {
		t.Fatal(err)
	}

	doc, err := svc.ReadFile(notePath)
	if err != nil {
		t.Fatalf("ReadFile failed: %v", err)
	}
	if doc.ContentHash == "" {
		t.Fatal("expected ReadFile to populate ContentHash")
	}

	// Simulate another application writing to the file before autosave fires.
	if err := os.WriteFile(notePath, []byte("# External\nChanged outside"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Checked save with stale hash must report conflict and leave external content untouched.
	res, err := svc.SaveFileChecked(notePath, "# Local\nUnsaved", doc.ContentHash, false, false)
	if err != nil {
		t.Fatalf("SaveFileChecked failed: %v", err)
	}
	if res.Saved || !res.Conflict {
		t.Fatalf("expected conflict without saving, got %+v", res)
	}
	raw, err := os.ReadFile(notePath)
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != "# External\nChanged outside" {
		t.Fatalf("external file was unexpectedly overwritten: %q", string(raw))
	}

	// Forced save (Keep My Changes) must overwrite and return the updated ContentHash.
	res2, err := svc.SaveFileChecked(notePath, "# Local\nUnsaved", doc.ContentHash, true, false)
	if err != nil {
		t.Fatalf("forced SaveFileChecked failed: %v", err)
	}
	if !res2.Saved || res2.Conflict || res2.ContentHash == "" || res2.ContentHash == doc.ContentHash {
		t.Fatalf("expected forced save to succeed with new hash, got %+v", res2)
	}
	raw2, err := os.ReadFile(notePath)
	if err != nil {
		t.Fatal(err)
	}
	if string(raw2) != "# Local\nUnsaved" {
		t.Fatalf("expected forced save content on disk, got %q", string(raw2))
	}
}

func TestSaveFileCheckedReportsConflictWhenFileDeletedExternally(t *testing.T) {
	ws := t.TempDir()
	notePath := filepath.Join(ws, "note.md")
	if err := os.WriteFile(notePath, []byte("# Initial\nOriginal"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc := newTestWorkspaceService()
	if _, err := svc.AddWorkspace(ws); err != nil {
		t.Fatal(err)
	}

	doc, err := svc.ReadFile(notePath)
	if err != nil {
		t.Fatalf("ReadFile failed: %v", err)
	}

	// Simulate another app deleting or renaming the file externally.
	if err := os.Remove(notePath); err != nil {
		t.Fatal(err)
	}

	// Checked save must report conflict + missing and must NOT recreate the deleted file.
	res, err := svc.SaveFileChecked(notePath, "# Local\nDraft", doc.ContentHash, false, false)
	if err != nil {
		t.Fatalf("SaveFileChecked failed: %v", err)
	}
	if res.Saved || !res.Conflict || !res.Missing {
		t.Fatalf("expected conflict with Missing=true for missing expected file, got %+v", res)
	}
	if _, err := os.Stat(notePath); !os.IsNotExist(err) {
		t.Fatalf("expected deleted file to remain absent, stat err=%v", err)
	}

	// If another app restores a different file before Recreate File is clicked,
	// createOnly save must refuse to overwrite and return a non-missing conflict.
	if err := os.WriteFile(notePath, []byte("# Restored\nDifferent"), 0o644); err != nil {
		t.Fatal(err)
	}
	resExist, err := svc.SaveFileChecked(notePath, "# Local\nDraft", "", false, true)
	if err != nil {
		t.Fatalf("createOnly SaveFileChecked failed: %v", err)
	}
	if resExist.Saved || !resExist.Conflict || resExist.Missing {
		t.Fatalf("expected non-missing conflict when recreating over existing file, got %+v", resExist)
	}
	rawRestored, err := os.ReadFile(notePath)
	if err != nil {
		t.Fatal(err)
	}
	if string(rawRestored) != "# Restored\nDifferent" {
		t.Fatalf("restored file was unexpectedly overwritten: %q", string(rawRestored))
	}

	// When the path is actually absent, createOnly recreates the file atomically.
	if err := os.Remove(notePath); err != nil {
		t.Fatal(err)
	}
	res2, err := svc.SaveFileChecked(notePath, "# Local\nDraft", "", false, true)
	if err != nil {
		t.Fatalf("createOnly SaveFileChecked failed: %v", err)
	}
	if !res2.Saved || res2.Conflict || res2.Missing {
		t.Fatalf("expected createOnly save to recreate missing file, got %+v", res2)
	}
	raw, err := os.ReadFile(notePath)
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != "# Local\nDraft" {
		t.Fatalf("expected recreated content on disk, got %q", string(raw))
	}
}

func waitForCondition(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out after %v waiting for %s", timeout, desc)
}

func TestWatcherExternalFileMutationsAndAtomicReplace(t *testing.T) {
	root := t.TempDir()
	svc := newTestWorkspaceService(root)
	svc.watchDebounce = 60 * time.Millisecond
	svc.watchMaxWait = 300 * time.Millisecond
	defer svc.CloseWatcher()

	if err := svc.reindex(); err != nil {
		t.Fatal(err)
	}
	svc.syncWatcher()

	// 1. External add
	notePath := filepath.Join(root, "alpha.md")
	if err := os.WriteFile(notePath, []byte("# Alpha\nInitial #tag1"), 0o644); err != nil {
		t.Fatal(err)
	}
	waitForCondition(t, 4*time.Second, "external add indexed", func() bool {
		hits := svc.Search("Initial", "tag1")
		return len(hits) == 1 && hits[0].Title == "Alpha"
	})

	// 2. External edit
	if err := os.WriteFile(notePath, []byte("# Alpha Edited\nUpdated body #tag2"), 0o644); err != nil {
		t.Fatal(err)
	}
	waitForCondition(t, 4*time.Second, "external edit indexed", func() bool {
		hits := svc.Search("Updated body", "tag2")
		return len(hits) == 1 && hits[0].Title == "Alpha Edited"
	})

	// 3. Atomic replacement (write temp file + rename over target)
	tmpPath := filepath.Join(root, ".alpha.md.tmp")
	if err := os.WriteFile(tmpPath, []byte("# Alpha Atomic\nReplaced atomically #atomic"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmpPath, notePath); err != nil {
		t.Fatal(err)
	}
	waitForCondition(t, 4*time.Second, "atomic replace indexed", func() bool {
		hits := svc.Search("Replaced atomically", "atomic")
		return len(hits) == 1 && hits[0].Title == "Alpha Atomic"
	})

	// 4. External rename
	renamedPath := filepath.Join(root, "beta.md")
	if err := os.Rename(notePath, renamedPath); err != nil {
		t.Fatal(err)
	}
	waitForCondition(t, 4*time.Second, "external rename indexed", func() bool {
		hits := svc.Search("Replaced atomically", "atomic")
		return len(hits) == 1 && hits[0].Name == "beta.md"
	})

	// 5. Move between folders
	subDir := filepath.Join(root, "archive")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	movedPath := filepath.Join(subDir, "beta.md")
	if err := os.Rename(renamedPath, movedPath); err != nil {
		t.Fatal(err)
	}
	waitForCondition(t, 4*time.Second, "external move between folders indexed", func() bool {
		hits := svc.Search("Replaced atomically", "atomic")
		return len(hits) == 1 && hits[0].RelPath == "archive/beta.md"
	})

	// 6. External delete
	if err := os.Remove(movedPath); err != nil {
		t.Fatal(err)
	}
	waitForCondition(t, 4*time.Second, "external delete removed from index", func() bool {
		return len(svc.Search("Replaced atomically", "")) == 0
	})
}

func TestWatcherSwitchWorkspacesAndDuplicateFilenames(t *testing.T) {
	ws1 := t.TempDir()
	ws2 := t.TempDir()
	ws3 := t.TempDir()

	if err := os.WriteFile(filepath.Join(ws1, "notes.md"), []byte("# WS1 Notes\nFirst workspace"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws2, "notes.md"), []byte("# WS2 Notes\nSecond workspace"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc := newTestWorkspaceService()
	svc.watchDebounce = 60 * time.Millisecond
	svc.watchMaxWait = 300 * time.Millisecond
	defer svc.CloseWatcher()

	if _, err := svc.AddWorkspace(ws1); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.AddWorkspace(ws2); err != nil {
		t.Fatal(err)
	}

	// Both workspaces have notes.md; editing ws2/notes.md externally should update only ws2's entry.
	if err := os.WriteFile(filepath.Join(ws2, "notes.md"), []byte("# WS2 Updated\nSecond workspace updated"), 0o644); err != nil {
		t.Fatal(err)
	}
	waitForCondition(t, 4*time.Second, "duplicate filename edit in ws2", func() bool {
		h1 := svc.Search("First workspace", "")
		h2 := svc.Search("Second workspace updated", "")
		return len(h1) == 1 && h1[0].Title == "WS1 Notes" && len(h2) == 1 && h2[0].Title == "WS2 Updated"
	})

	// Switch to ws3 and verify external changes in ws3 are watched while ws1 is no longer indexed.
	if err := svc.SetWorkspace(ws3); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws3, "fresh.md"), []byte("# Fresh\nIn ws3"), 0o644); err != nil {
		t.Fatal(err)
	}
	waitForCondition(t, 4*time.Second, "switched workspace ws3 external add", func() bool {
		h3 := svc.Search("In ws3", "")
		h1 := svc.Search("First workspace", "")
		return len(h3) == 1 && len(h1) == 0
	})
}

func TestWatcherIncomingPopulatedSubtreeRecursiveWatch(t *testing.T) {
	ws := t.TempDir()
	staging := t.TempDir()

	// Prepare a populated nested folder outside the workspace, plus an ignored folder inside it.
	incoming := filepath.Join(staging, "imported")
	deepDir := filepath.Join(incoming, "level1", "level2")
	ignoredDir := filepath.Join(incoming, ".hidden")
	if err := os.MkdirAll(deepDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(ignoredDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(deepDir, "deep.md"), []byte("# Deep Initial\nNested content"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ignoredDir, "secret.md"), []byte("# Secret\nIgnored content"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc := newTestWorkspaceService(ws)
	svc.watchDebounce = 60 * time.Millisecond
	svc.watchMaxWait = 300 * time.Millisecond
	defer svc.CloseWatcher()

	if err := svc.reindex(); err != nil {
		t.Fatal(err)
	}
	svc.syncWatcher()

	// Move populated folder into workspace.
	destDir := filepath.Join(ws, "imported")
	if err := os.Rename(incoming, destDir); err != nil {
		t.Fatal(err)
	}
	waitForCondition(t, 4*time.Second, "incoming subtree indexed", func() bool {
		hits := svc.Search("Nested content", "")
		ignored := svc.Search("Ignored content", "")
		return len(hits) == 1 && hits[0].Title == "Deep Initial" && len(ignored) == 0
	})

	// Now edit the deeply nested file; recursive watch registration must pick this up.
	deepFile := filepath.Join(destDir, "level1", "level2", "deep.md")
	if err := os.WriteFile(deepFile, []byte("# Deep Updated\nAfter subtree move"), 0o644); err != nil {
		t.Fatal(err)
	}
	waitForCondition(t, 4*time.Second, "deeply nested edit after subtree move", func() bool {
		hits := svc.Search("After subtree move", "")
		return len(hits) == 1 && hits[0].Title == "Deep Updated"
	})
}

func TestWatcherSustainedImportBoundedByMaxWait(t *testing.T) {
	ws := t.TempDir()
	svc := newTestWorkspaceService(ws)
	svc.watchDebounce = 200 * time.Millisecond
	svc.watchMaxWait = 350 * time.Millisecond
	defer svc.CloseWatcher()

	fsChanges := make(chan string, 16)
	svc.onChange = func(reason string) {
		select {
		case fsChanges <- reason:
		default:
		}
	}

	if err := svc.reindex(); err != nil {
		t.Fatal(err)
	}
	svc.syncWatcher()

	// Continuously write files every 50ms (< watchDebounce 200ms) for ~700ms.
	// Without watchMaxWait, the quiet timer would keep resetting and never fire during the burst.
	start := time.Now()
	doneWriting := make(chan struct{})
	go func() {
		defer close(doneWriting)
		for i := 0; i < 14; i++ {
			name := filepath.Join(ws, "burst-"+time.Now().Format("150405.000000")+".md")
			_ = os.WriteFile(name, []byte("# Burst\nContinuous write"), 0o644)
			time.Sleep(50 * time.Millisecond)
		}
	}()

	select {
	case reason := <-fsChanges:
		if reason != "fs" {
			t.Fatalf("expected fs change reason, got %q", reason)
		}
		if elapsed := time.Since(start); elapsed > 2*time.Second {
			t.Fatalf("expected bounded refresh during sustained import, took %v", elapsed)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for maxWait refresh during sustained import")
	}
	<-doneWriting
}

func TestRefreshWorkspaceRebuildsWatchesAndClearsError(t *testing.T) {
	ws := t.TempDir()
	svc := newTestWorkspaceService(ws)
	svc.watchDebounce = 60 * time.Millisecond
	defer svc.CloseWatcher()

	reasons := make(chan string, 4)
	svc.onChange = func(reason string) {
		reasons <- reason
	}

	svc.recordWatcherError("simulated watcher failure")
	if got := svc.GetWatcherError(); got == "" {
		t.Fatal("expected watcher error to be recorded")
	}

	if err := os.WriteFile(filepath.Join(ws, "recovered.md"), []byte("# Recovered\nBody"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := svc.RefreshWorkspace(); err != nil {
		t.Fatalf("RefreshWorkspace failed: %v", err)
	}
	if got := svc.GetWatcherError(); got != "" {
		t.Fatalf("expected watcher error to clear after RefreshWorkspace, got %q", got)
	}
	if hits := svc.Search("Recovered", ""); len(hits) != 1 {
		t.Fatalf("expected recovered note to be indexed, got %d hits", len(hits))
	}
	select {
	case reason := <-reasons:
		if reason != "refresh" {
			t.Fatalf("expected refresh reason, got %q", reason)
		}
	case <-time.After(time.Second):
		t.Fatal("expected refresh change event")
	}
}

func TestWatcherAutomaticOverflowRecoveryClearsTransientError(t *testing.T) {
	ws := t.TempDir()
	svc := newTestWorkspaceService(ws)
	svc.watchDebounce = 50 * time.Millisecond
	svc.watchMaxWait = 200 * time.Millisecond
	defer svc.CloseWatcher()

	errEvents := make(chan string, 8)
	svc.onWatcherError = func(msg string) {
		errEvents <- msg
	}

	if err := svc.reindex(); err != nil {
		t.Fatal(err)
	}
	svc.syncWatcher()

	// Drain any initial state notification before injecting the error.
	for len(errEvents) > 0 {
		<-errEvents
	}

	// Inject a synthetic overflow error into the active watcher's Errors channel.
	svc.mu.RLock()
	w := svc.watcher
	svc.mu.RUnlock()
	if w == nil {
		t.Fatal("expected active watcher")
	}
	w.Errors <- errors.New("simulated event overflow")

	// 1. Assert the injected error is actually observed first.
	select {
	case msg := <-errEvents:
		if msg == "" {
			t.Fatal("expected non-empty watcher error to be observed before clearing")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for injected watcher error to be observed")
	}

	// 2. Assert automatic recovery clears the transient error after rescan.
	select {
	case msg := <-errEvents:
		if msg != "" {
			t.Fatalf("expected watcher error to clear to empty string, got %q", msg)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("timed out waiting for transient watcher error to clear after recovery")
	}
}
