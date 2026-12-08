package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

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
	svc := &WorkspaceService{
		rootDir: root,
		notes:   make(map[string]*indexedNote),
	}

	// Valid path
	abs, rel, err := svc.resolvePath("notes/idea.md")
	if err != nil {
		t.Fatalf("expected valid path, got error: %v", err)
	}
	if rel != "notes/idea.md" {
		t.Fatalf("expected rel 'notes/idea.md', got %q", rel)
	}
	if filepath.Dir(abs) != filepath.Join(root, "notes") {
		t.Fatalf("unexpected abs path: %q", abs)
	}

	// Lexical traversal
	for _, bad := range []string{"../outside.md", "notes/../../outside.md", "..", "."} {
		if _, _, err := svc.resolvePath(bad); err == nil {
			t.Fatalf("expected traversal path %q to be rejected", bad)
		}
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

	svc := &WorkspaceService{
		rootDir: root,
		notes:   make(map[string]*indexedNote),
	}

	if _, _, err := svc.resolvePath("escape.md"); err == nil {
		t.Fatal("expected file symlink escaping workspace to be rejected")
	}
	if _, _, err := svc.resolvePath("escape-dir/new.md"); err == nil {
		t.Fatal("expected new file under escaping directory symlink to be rejected")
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

	svc := &WorkspaceService{
		rootDir: root,
		notes:   make(map[string]*indexedNote),
	}
	if err := svc.reindex(); err != nil {
		t.Fatalf("reindex failed: %v", err)
	}

	if _, ok := svc.notes["inside.md"]; !ok {
		t.Fatal("expected inside.md to be indexed")
	}
	if _, ok := svc.notes["escape.md"]; ok {
		t.Fatal("expected external symlink escape.md NOT to be indexed")
	}
	if hits := svc.Search("Confidential", ""); len(hits) != 0 {
		t.Fatalf("expected external symlink content not to appear in search, got %d hits", len(hits))
	}
	for _, tc := range svc.GetTags() {
		if tc.Tag == "#secret-tag" {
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

	svc := &WorkspaceService{
		rootDir: root,
		notes:   make(map[string]*indexedNote),
	}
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
