package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/fsnotify/fsnotify"
	"github.com/wailsapp/wails/v3/pkg/application"
)

// FileNode represents a folder or Markdown file in a workspace tree or standalone open file list.
type FileNode struct {
	Name         string     `json:"name"`
	Path         string     `json:"path"`                   // Canonical slash-separated absolute path
	RelPath      string     `json:"relPath,omitempty"`      // Relative slash-separated path within workspace
	IsDir        bool       `json:"isDir"`
	IsStandalone bool       `json:"isStandalone,omitempty"` // True for individually opened files
	Title        string     `json:"title,omitempty"`
	Tags         []string   `json:"tags,omitempty"`
	ModTime      int64      `json:"modTime"`
	Children     []FileNode `json:"children,omitempty"`
}

// WorkspaceRoot represents an open workspace directory and its file tree.
type WorkspaceRoot struct {
	Path           string     `json:"path"`
	Name           string     `json:"name"`
	Children       []FileNode `json:"children"`
	TreeIncomplete bool       `json:"treeIncomplete,omitempty"`
}

// NoteDocument is the payload returned when opening a Markdown file.
type NoteDocument struct {
	Path          string   `json:"path"`
	RelPath       string   `json:"relPath,omitempty"`
	WorkspacePath string   `json:"workspacePath,omitempty"`
	WorkspaceName string   `json:"workspaceName,omitempty"`
	IsStandalone  bool     `json:"isStandalone,omitempty"`
	Name          string   `json:"name"`
	Title         string   `json:"title"`
	Content       string   `json:"content"`
	Tags          []string `json:"tags"`
	WordCount     int      `json:"wordCount"`
	ModTime       int64    `json:"modTime"`
	ContentHash   string   `json:"contentHash,omitempty"`
}

// SaveFileResult describes the outcome of a version-checked file save.
type SaveFileResult struct {
	Saved       bool   `json:"saved"`
	Conflict    bool   `json:"conflict,omitempty"`
	Missing     bool   `json:"missing,omitempty"`
	ContentHash string `json:"contentHash,omitempty"`
	ModTime     int64  `json:"modTime,omitempty"`
}

// TagCount represents a tag and how many notes contain it.
type TagCount struct {
	Tag   string `json:"tag"`
	Count int    `json:"count"`
}

// SearchResult represents a matched note in full-text / tag search.
type SearchResult struct {
	Path          string   `json:"path"`
	RelPath       string   `json:"relPath,omitempty"`
	WorkspaceName string   `json:"workspaceName,omitempty"`
	IsStandalone  bool     `json:"isStandalone,omitempty"`
	Name          string   `json:"name"`
	Title         string   `json:"title"`
	Snippet       string   `json:"snippet"`
	Tags          []string `json:"tags"`
	ModTime       int64    `json:"modTime"`
}

type indexedNote struct {
	Path          string
	RelPath       string
	WorkspacePath string
	WorkspaceName string
	IsStandalone  bool
	Name          string
	Title         string
	Content       string
	ContentLower  string
	TitleLower    string
	PathLower     string
	Tags          []string
	TagSet        map[string]struct{}
	ModTime       int64
}

type appConfig struct {
	LastWorkspace   string            `json:"lastWorkspace,omitempty"`
	Workspaces      []string          `json:"workspaces,omitempty"`
	OpenFiles       []string          `json:"openFiles,omitempty"`
	OpenFileTargets map[string]string `json:"openFileTargets,omitempty"`
}

// WorkspaceService manages multiple local Markdown workspaces, standalone open files,
// file watching, and the unified search/tag index.
type WorkspaceService struct {
	app *application.App

	fileOpMu        sync.Mutex
	mu              sync.RWMutex
	workspaces      []string          // Canonical slash-separated absolute directory paths
	openFiles       []string          // Canonical slash-separated absolute file paths (standalone)
	openFileTargets map[string]string // Canonical standalone path -> authorized symlink-resolved real OS path
	indexEpoch      uint64            // Monotonic counter bumped on mutations to reject stale reindex snapshots
	initialNotes    []string          // Optional files to open on startup (e.g., from CLI args)
	notes           map[string]*indexedNote
	watcher               *fsnotify.Watcher
	stopWatch             chan struct{}
	watcherError          string
	locale                string
	watchDebounce         time.Duration
	watchMaxWait          time.Duration
	onChange              func(reason string)
	onWatcherError        func(errMsg string)
	discarding            atomic.Bool
	reindexRetryScheduled atomic.Bool
	skipConfig            bool // Used in tests to avoid touching user config
	pendingExportSeq      uint64
	pendingExport         *pendingExportConfirmation
}

func NewWorkspaceService() *WorkspaceService {
	s := &WorkspaceService{
		openFileTargets: make(map[string]string),
		notes:           make(map[string]*indexedNote),
	}
	s.loadFromConfig(loadConfig())
	if len(s.workspaces) > 0 || len(s.openFiles) > 0 {
		_ = s.reindex()
		s.syncWatcher()
	}
	return s
}

func lookupPersistedTarget(targets map[string]string, key string) (string, bool) {
	if len(targets) == 0 {
		return "", false
	}
	if v, ok := targets[key]; ok {
		return v, true
	}
	for k, v := range targets {
		if samePath(k, key) {
			return v, true
		}
	}
	return "", false
}

func (s *WorkspaceService) loadFromConfig(cfg appConfig) {
	var initialWorkspaces []string
	if len(cfg.Workspaces) > 0 {
		initialWorkspaces = cfg.Workspaces
	} else if cfg.LastWorkspace != "" {
		initialWorkspaces = []string{cfg.LastWorkspace}
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if s.openFileTargets == nil {
		s.openFileTargets = make(map[string]string)
	}

	for _, ws := range initialWorkspaces {
		if canon, err := canonicalPath(ws); err == nil {
			if info, err := os.Stat(osPath(canon)); err == nil && info.IsDir() {
				if !containsPath(s.workspaces, canon) {
					s.workspaces = append(s.workspaces, canon)
				}
			}
		}
	}

	for _, f := range cfg.OpenFiles {
		canon, err := canonicalPath(f)
		if err != nil {
			continue
		}
		absOS := osPath(canon)
		info, err := os.Stat(absOS)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		realPath, rerr := filepath.EvalSymlinks(absOS)
		if rerr != nil {
			continue
		}
		if persisted, ok := lookupPersistedTarget(cfg.OpenFileTargets, canon); ok {
			if !samePath(persisted, realPath) {
				// File target changed while app was closed (e.g. replaced by symlink); require explicit reopen.
				continue
			}
		} else if linfo, lerr := os.Lstat(absOS); lerr == nil && linfo.Mode()&os.ModeSymlink != 0 {
			// Legacy config without persisted targets: never auto-trust an unverified symlink on startup.
			continue
		}
		raw, rerr := os.ReadFile(realPath)
		if rerr != nil || validateTextContent(raw) != nil {
			continue
		}
		if _, visible := s.findVisibleWorkspaceLocked(absOS); !visible && !containsPath(s.openFiles, canon) {
			s.openFiles = append(s.openFiles, canon)
			s.openFileTargets[canon] = filepath.Clean(realPath)
		}
	}
}

func (s *WorkspaceService) SetApp(app *application.App) {
	s.mu.Lock()
	s.app = app
	s.mu.Unlock()
}

// SetLocale sets the active UI locale ("en", "uk", or "pl") for native dialogs and messages.
func (s *WorkspaceService) SetLocale(locale string) {
	s.mu.Lock()
	s.locale = normalizeLocale(locale)
	s.mu.Unlock()
}

// GetLocale returns the currently active UI locale.
func (s *WorkspaceService) GetLocale() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return normalizeLocale(s.locale)
}

// SetDiscarding marks the workspace as discarding unsaved changes during shutdown,
// preventing late unload SaveFile calls from writing to disk.
func (s *WorkspaceService) SetDiscarding(discarding bool) {
	s.discarding.Store(discarding)
}

// OpenStartupArgs registers any file or folder paths passed on the command line.
func (s *WorkspaceService) OpenStartupArgs(args []string) {
	for _, arg := range args {
		if arg == "" || strings.HasPrefix(arg, "-") {
			continue
		}
		info, err := os.Stat(arg)
		if err != nil {
			continue
		}
		if info.IsDir() {
			_, _ = s.AddWorkspace(arg)
		} else if info.Mode().IsRegular() {
			if opened, err := s.OpenStandaloneFile(arg); err == nil && opened != "" {
				s.mu.Lock()
				if !containsPath(s.initialNotes, opened) {
					s.initialNotes = append(s.initialNotes, opened)
				}
				s.mu.Unlock()
			}
		}
	}
}

// GetInitialNote returns and clears the first note path queued for opening on startup.
func (s *WorkspaceService) GetInitialNote() string {
	notes := s.GetInitialNotes()
	if len(notes) == 0 {
		return ""
	}
	return notes[0]
}

// GetInitialNotes returns and clears all note paths queued for opening on startup.
func (s *WorkspaceService) GetInitialNotes() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.initialNotes) == 0 {
		return nil
	}
	out := make([]string, len(s.initialNotes))
	copy(out, s.initialNotes)
	s.initialNotes = nil
	return out
}

// GetWorkspace returns the first open workspace path (for backward compatibility).
func (s *WorkspaceService) GetWorkspace() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if len(s.workspaces) == 0 {
		return ""
	}
	return s.workspaces[0]
}

// isDialogCancelled checks whether a Wails file dialog error represents user cancellation.
// Wails v3 returns internal/go-common-file-dialog/cfd.ErrorCancelled ("cancelled by user")
// on Windows without re-exporting a sentinel error from pkg/application.
func isDialogCancelled(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.Canceled) {
		return true
	}
	msg := strings.ToLower(strings.TrimSpace(err.Error()))
	return msg == "cancelled by user" || msg == "canceled by user"
}

// PickWorkspace opens a native OS folder picker and adds the selected workspace.
func (s *WorkspaceService) PickWorkspace() (string, error) {
	s.mu.RLock()
	app := s.app
	loc := getLocaleStrings(s.locale)
	s.mu.RUnlock()
	if app == nil {
		return "", errors.New("[ERR_APP_NOT_READY]: application not initialized")
	}

	selected, err := app.Dialog.OpenFile().
		SetTitle(loc.pickWorkspaceTitle).
		CanChooseDirectories(true).
		CanChooseFiles(false).
		CanCreateDirectories(true).
		PromptForSingleSelection()
	if err != nil {
		if isDialogCancelled(err) {
			return "", nil
		}
		return "", err
	}
	if selected == "" {
		return "", nil
	}
	return s.AddWorkspace(selected)
}

// PickFiles opens a native OS file picker to open one or more individual files.
func (s *WorkspaceService) PickFiles() ([]string, error) {
	s.mu.RLock()
	app := s.app
	loc := getLocaleStrings(s.locale)
	s.mu.RUnlock()
	if app == nil {
		return nil, errors.New("[ERR_APP_NOT_READY]: application not initialized")
	}

	selected, err := app.Dialog.OpenFile().
		SetTitle(loc.pickFilesTitle).
		CanChooseFiles(true).
		CanChooseDirectories(false).
		AddFilter(loc.filterMarkdown, "*.md;*.markdown;*.mdx").
		AddFilter(loc.filterAllFiles, "*.*").
		PromptForMultipleSelection()
	if err != nil {
		if isDialogCancelled(err) {
			return nil, nil
		}
		return nil, err
	}
	if len(selected) == 0 {
		return nil, nil
	}

	opened := make([]string, 0, len(selected))
	for _, p := range selected {
		if p == "" {
			continue
		}
		canon, err := s.OpenStandaloneFile(p)
		if err != nil {
			return opened, err
		}
		opened = append(opened, canon)
	}
	return opened, nil
}

// SetWorkspace replaces the workspace list with a single workspace directory.
func (s *WorkspaceService) SetWorkspace(dir string) error {
	canon, err := canonicalPath(dir)
	if err != nil {
		return err
	}
	info, err := os.Stat(osPath(canon))
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("workspace path is not a directory")
	}

	s.mu.Lock()
	s.workspaces = []string{canon}
	s.pruneOpenFilesCoveredByWorkspacesLocked()
	s.pruneNotesOutsideSourcesLocked()
	s.indexEpoch++
	s.saveConfigLocked()
	s.mu.Unlock()

	if err := s.reindex(); err != nil {
		return err
	}
	s.syncWatcher()
	s.emitChanged("workspace")
	return nil
}

// AddWorkspace adds a folder to the list of open workspaces, indexes its .md files, and watches it.
func (s *WorkspaceService) AddWorkspace(dir string) (string, error) {
	canon, err := canonicalPath(dir)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(osPath(canon))
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", errors.New("workspace path is not a directory")
	}

	s.mu.Lock()
	if existing, ok := findMatchingPath(s.workspaces, canon); ok {
		s.mu.Unlock()
		return existing, nil
	}
	s.workspaces = append(s.workspaces, canon)
	s.pruneOpenFilesCoveredByWorkspacesLocked()
	s.indexEpoch++
	s.saveConfigLocked()
	s.mu.Unlock()

	if err := s.reindex(); err != nil {
		return "", err
	}
	s.syncWatcher()
	s.emitChanged("workspace")
	return canon, nil
}

// RemoveWorkspace closes a workspace folder without deleting anything on disk.
func (s *WorkspaceService) RemoveWorkspace(dir string) error {
	canon, err := canonicalPath(dir)
	if err != nil {
		return err
	}

	s.mu.Lock()
	next := make([]string, 0, len(s.workspaces))
	removed := false
	for _, ws := range s.workspaces {
		if samePath(ws, canon) {
			removed = true
			continue
		}
		next = append(next, ws)
	}
	if !removed {
		s.mu.Unlock()
		return nil
	}
	s.workspaces = next
	s.pruneNotesOutsideSourcesLocked()
	s.indexEpoch++
	s.saveConfigLocked()
	s.mu.Unlock()

	if err := s.reindex(); err != nil {
		return err
	}
	s.syncWatcher()
	s.emitChanged("workspace")
	return nil
}

// OpenStandaloneFile opens an individual file outside (or inside) open workspaces.
// If the file is already within an open workspace, its canonical path is returned without duplicating it.
func (s *WorkspaceService) OpenStandaloneFile(filePath string) (string, error) {
	canon, err := canonicalPath(filePath)
	if err != nil {
		return "", err
	}
	absOS := osPath(canon)
	info, err := os.Stat(absOS)
	if err != nil {
		return "", err
	}
	if info.IsDir() {
		return "", errors.New("selected path is a directory, not a file")
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("selected path is not a regular file")
	}
	realPath, err := filepath.EvalSymlinks(absOS)
	if err != nil {
		return "", err
	}
	raw, err := os.ReadFile(realPath)
	if err != nil {
		return "", err
	}
	if err := validateTextContent(raw); err != nil {
		return "", err
	}

	s.mu.Lock()
	if _, visible := s.findVisibleWorkspaceLocked(absOS); visible {
		s.mu.Unlock()
		return canon, nil
	}
	if existing, ok := findMatchingPath(s.openFiles, canon); ok {
		s.mu.Unlock()
		return existing, nil
	}
	if s.openFileTargets == nil {
		s.openFileTargets = make(map[string]string)
	}
	s.openFiles = append(s.openFiles, canon)
	s.openFileTargets[canon] = filepath.Clean(realPath)
	s.notes[canon] = buildIndexedNote(canon, "", "", true, string(raw), info.ModTime().UnixMilli())
	s.indexEpoch++
	s.saveConfigLocked()
	s.mu.Unlock()

	s.syncWatcher()
	s.emitChanged("open-file")
	return canon, nil
}

// CloseStandaloneFile removes an individually opened file from the sidebar without deleting it from disk.
func (s *WorkspaceService) CloseStandaloneFile(filePath string) error {
	canon, err := canonicalPath(filePath)
	if err != nil {
		return err
	}

	s.mu.Lock()
	next := make([]string, 0, len(s.openFiles))
	removed := false
	for _, f := range s.openFiles {
		if samePath(f, canon) {
			removed = true
			delete(s.notes, f)
			delete(s.openFileTargets, f)
			continue
		}
		next = append(next, f)
	}
	if !removed {
		s.mu.Unlock()
		return nil
	}
	s.openFiles = next
	s.indexEpoch++
	s.saveConfigLocked()
	s.mu.Unlock()

	s.syncWatcher()
	s.emitChanged("close-file")
	return nil
}

// GetWorkspaces returns all open workspaces with their recursive folder & Markdown file hierarchies.
func (s *WorkspaceService) GetWorkspaces() ([]WorkspaceRoot, error) {
	s.mu.RLock()
	wsList := append([]string(nil), s.workspaces...)
	notesSnapshot := make(map[string]*indexedNote, len(s.notes))
	for k, v := range s.notes {
		notesSnapshot[k] = v
	}
	s.mu.RUnlock()

	out := make([]WorkspaceRoot, 0, len(wsList))
	for _, ws := range wsList {
		wsOS := osPath(ws)
		children, incomplete, err := buildTree(wsOS, "", notesSnapshot)
		if err != nil {
			children = []FileNode{}
			incomplete = true
		}
		out = append(out, WorkspaceRoot{
			Path:           ws,
			Name:           filepath.Base(wsOS),
			Children:       children,
			TreeIncomplete: incomplete,
		})
	}
	return out, nil
}

// GetOpenFiles returns all individually opened standalone files.
func (s *WorkspaceService) GetOpenFiles() []FileNode {
	s.mu.RLock()
	files := append([]string(nil), s.openFiles...)
	notesSnapshot := make(map[string]*indexedNote, len(s.notes))
	for k, v := range s.notes {
		notesSnapshot[k] = v
	}
	s.mu.RUnlock()

	out := make([]FileNode, 0, len(files))
	for _, canon := range files {
		absOS := osPath(canon)
		info, err := os.Stat(absOS)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		name := filepath.Base(absOS)
		node := FileNode{
			Name:         name,
			Path:         canon,
			IsDir:        false,
			IsStandalone: true,
			Title:        strings.TrimSuffix(name, filepath.Ext(name)),
			ModTime:      info.ModTime().UnixMilli(),
		}
		if note, ok := notesSnapshot[canon]; ok {
			node.Title = note.Title
			node.Tags = note.Tags
		}
		out = append(out, node)
	}
	return out
}

// GetTree returns the recursive folder & Markdown file hierarchy of the first workspace.
func (s *WorkspaceService) GetTree() ([]FileNode, error) {
	workspaces, err := s.GetWorkspaces()
	if err != nil {
		return nil, err
	}
	if len(workspaces) == 0 {
		return []FileNode{}, nil
	}
	return workspaces[0].Children, nil
}

func buildTree(rootOS, relDir string, notes map[string]*indexedNote) ([]FileNode, bool, error) {
	fullDir := rootOS
	if relDir != "" {
		fullDir = filepath.Join(rootOS, filepath.FromSlash(relDir))
	}
	entries, err := os.ReadDir(fullDir)
	if err != nil {
		return nil, true, err
	}

	var dirs []FileNode
	var files []FileNode
	incomplete := false

	for _, entry := range entries {
		name := entry.Name()
		if shouldIgnoreName(name) {
			continue
		}
		relPath := name
		if relDir != "" {
			relPath = relDir + "/" + name
		}
		fullPath := filepath.Join(fullDir, name)
		canonPath := filepath.ToSlash(fullPath)

		if entry.IsDir() {
			children, subIncomplete, err := buildTree(rootOS, relPath, notes)
			if err != nil {
				incomplete = true
				continue
			}
			if subIncomplete {
				incomplete = true
			}
			dirs = append(dirs, FileNode{
				Name:     name,
				Path:     canonPath,
				RelPath:  relPath,
				IsDir:    true,
				Children: children,
			})
		} else if isMarkdownFile(name) {
			info, err := os.Stat(fullPath)
			if err != nil || !info.Mode().IsRegular() {
				continue
			}
			node := FileNode{
				Name:    name,
				Path:    canonPath,
				RelPath: relPath,
				IsDir:   false,
				Title:   strings.TrimSuffix(name, filepath.Ext(name)),
				ModTime: info.ModTime().UnixMilli(),
			}
			if note, ok := notes[canonPath]; ok {
				node.Title = note.Title
				node.Tags = note.Tags
			}
			files = append(files, node)
		}
	}

	sort.Slice(dirs, func(i, j int) bool {
		return strings.ToLower(dirs[i].Name) < strings.ToLower(dirs[j].Name)
	})
	sort.Slice(files, func(i, j int) bool {
		return strings.ToLower(files[i].Name) < strings.ToLower(files[j].Name)
	})

	return append(dirs, files...), incomplete, nil
}

// ReadFile loads a Markdown document from an open workspace or standalone open file.
func (s *WorkspaceService) ReadFile(targetPath string) (NoteDocument, error) {
	fullPath, canonKey, wsRoot, isStandalone, err := s.resolvePath(targetPath)
	if err != nil {
		return NoteDocument{}, err
	}
	info, err := os.Stat(fullPath)
	if err != nil {
		return NoteDocument{}, err
	}
	if !info.Mode().IsRegular() {
		return NoteDocument{}, errors.New("path is not a regular file")
	}
	raw, err := os.ReadFile(fullPath)
	if err != nil {
		return NoteDocument{}, err
	}
	if err := validateTextContent(raw); err != nil {
		return NoteDocument{}, err
	}
	content := string(raw)
	name := filepath.Base(fullPath)
	tags := extractTags(content)

	var relPath, wsName string
	if !isStandalone && wsRoot != "" {
		if r, rerr := filepath.Rel(osPath(wsRoot), fullPath); rerr == nil {
			relPath = filepath.ToSlash(r)
		}
		wsName = filepath.Base(osPath(wsRoot))
	}

	return NoteDocument{
		Path:          canonKey,
		RelPath:       relPath,
		WorkspacePath: wsRoot,
		WorkspaceName: wsName,
		IsStandalone:  isStandalone,
		Name:          name,
		Title:         extractTitle(content, name),
		Content:       content,
		Tags:          tags,
		WordCount:     countWords(content),
		ModTime:       info.ModTime().UnixMilli(),
		ContentHash:   sha256Hex(raw),
	}, nil
}

func sha256Hex(raw []byte) string {
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// SaveFile writes updated content to a file and updates the index immediately.
func (s *WorkspaceService) SaveFile(targetPath string, content string) error {
	_, err := s.SaveFileChecked(targetPath, content, "", true, false)
	return err
}

// SaveFileChecked writes updated content to a file, optionally verifying that the
// on-disk content still matches expectedHash before overwriting, or using an atomic
// create-only write (O_CREATE|O_EXCL) when recreating a deleted file.
func (s *WorkspaceService) SaveFileChecked(targetPath string, content string, expectedHash string, force bool, createOnly bool) (SaveFileResult, error) {
	s.fileOpMu.Lock()
	defer s.fileOpMu.Unlock()

	if s.discarding.Load() {
		return SaveFileResult{Saved: false}, nil
	}
	fullPath, canonKey, wsRoot, isStandalone, err := s.resolvePath(targetPath)
	if err != nil {
		return SaveFileResult{}, err
	}

	raw := []byte(content)

	if createOnly {
		f, openErr := os.OpenFile(fullPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
		if openErr != nil {
			if os.IsExist(openErr) {
				var diskHash string
				if existingRaw, rerr := os.ReadFile(fullPath); rerr == nil {
					diskHash = sha256Hex(existingRaw)
				}
				return SaveFileResult{
					Saved:       false,
					Conflict:    true,
					Missing:     false,
					ContentHash: diskHash,
				}, nil
			}
			return SaveFileResult{}, openErr
		}
		_, writeErr := f.Write(raw)
		closeErr := f.Close()
		if writeErr != nil {
			return SaveFileResult{}, writeErr
		}
		if closeErr != nil {
			return SaveFileResult{}, closeErr
		}
	} else {
		if !force && expectedHash != "" {
			existingRaw, readErr := os.ReadFile(fullPath)
			if readErr != nil {
				if os.IsNotExist(readErr) {
					return SaveFileResult{
						Saved:    false,
						Conflict: true,
						Missing:  true,
					}, nil
				}
				return SaveFileResult{}, readErr
			}
			diskHash := sha256Hex(existingRaw)
			if diskHash != expectedHash {
				return SaveFileResult{
					Saved:       false,
					Conflict:    true,
					ContentHash: diskHash,
				}, nil
			}
		}

		if err := os.WriteFile(fullPath, raw, 0o644); err != nil {
			return SaveFileResult{}, err
		}
	}

	info, _ := os.Stat(fullPath)
	var modTime int64
	if info != nil {
		modTime = info.ModTime().UnixMilli()
	}

	var relPath string
	if !isStandalone && wsRoot != "" {
		if r, rerr := filepath.Rel(osPath(wsRoot), fullPath); rerr == nil {
			relPath = filepath.ToSlash(r)
		}
	}

	note := buildIndexedNote(canonKey, relPath, wsRoot, isStandalone, content, modTime)
	s.mu.Lock()
	s.notes[canonKey] = note
	s.indexEpoch++
	s.mu.Unlock()
	return SaveFileResult{
		Saved:       true,
		ContentHash: sha256Hex(raw),
		ModTime:     modTime,
	}, nil
}

// CreateFile creates a new Markdown note inside dirPath (a workspace/folder path, relative path, or empty for first workspace root).
func (s *WorkspaceService) CreateFile(dirPath string, name string) (string, error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return "", errors.New("file name cannot be empty")
	}
	if !isMarkdownFile(trimmed) {
		trimmed += ".md"
	}

	var target string
	if dirPath == "" {
		target = trimmed
	} else if filepath.IsAbs(filepath.FromSlash(dirPath)) {
		target = filepath.ToSlash(filepath.Join(filepath.FromSlash(dirPath), filepath.FromSlash(trimmed)))
	} else {
		target = strings.Trim(filepath.ToSlash(dirPath), "/") + "/" + trimmed
	}

	s.fileOpMu.Lock()
	fullPath, canonKey, wsRoot, isStandalone, err := s.resolvePath(target)
	if err != nil {
		s.fileOpMu.Unlock()
		return "", err
	}
	if isStandalone || wsRoot == "" {
		s.fileOpMu.Unlock()
		return "", errors.New("cannot create file outside an open workspace")
	}
	if _, err := os.Stat(fullPath); err == nil {
		s.fileOpMu.Unlock()
		return "", fmt.Errorf("file already exists: %s", canonKey)
	}
	if err := os.MkdirAll(filepath.Dir(fullPath), 0o755); err != nil {
		s.fileOpMu.Unlock()
		return "", err
	}
	title := strings.TrimSuffix(filepath.Base(trimmed), filepath.Ext(trimmed))
	initial := fmt.Sprintf("# %s\n\n", title)
	if err := os.WriteFile(fullPath, []byte(initial), 0o644); err != nil {
		s.fileOpMu.Unlock()
		return "", err
	}

	var relPath string
	if r, rerr := filepath.Rel(osPath(wsRoot), fullPath); rerr == nil {
		relPath = filepath.ToSlash(r)
	}
	note := buildIndexedNote(canonKey, relPath, wsRoot, false, initial, time.Now().UnixMilli())
	s.mu.Lock()
	s.notes[canonKey] = note
	s.indexEpoch++
	s.mu.Unlock()
	s.fileOpMu.Unlock()

	s.emitChanged("created")
	return canonKey, nil
}

// RenameFile renames a file within its directory.
func (s *WorkspaceService) RenameFile(oldPath string, newName string) (string, error) {
	trimmed := strings.TrimSpace(newName)
	if trimmed == "" {
		return "", errors.New("new name cannot be empty")
	}
	if strings.ContainsAny(trimmed, "/\\") || trimmed == "." || trimmed == ".." {
		return "", errors.New("new name must not contain path separators")
	}

	s.fileOpMu.Lock()
	oldFull, oldKey, wsRoot, isStandalone, err := s.resolvePath(oldPath)
	if err != nil {
		s.fileOpMu.Unlock()
		return "", err
	}

	if isMarkdownFile(oldFull) && !isMarkdownFile(trimmed) {
		trimmed += ".md"
	} else if !isStandalone && !isMarkdownFile(trimmed) {
		trimmed += ".md"
	}

	newFull := filepath.Join(filepath.Dir(oldFull), trimmed)
	var newKey string

	if !isStandalone {
		resolvedNewFull, resolvedNewKey, newWsRoot, _, rerr := s.resolvePath(filepath.ToSlash(newFull))
		if rerr != nil {
			s.fileOpMu.Unlock()
			return "", rerr
		}
		if !samePath(newWsRoot, wsRoot) {
			s.fileOpMu.Unlock()
			return "", errors.New("rename target escapes workspace")
		}
		newFull = resolvedNewFull
		newKey = resolvedNewKey
	} else {
		absNew, aerr := filepath.Abs(newFull)
		if aerr != nil {
			s.fileOpMu.Unlock()
			return "", aerr
		}
		if !samePath(filepath.Dir(absNew), filepath.Dir(oldFull)) {
			s.fileOpMu.Unlock()
			return "", errors.New("rename target escapes parent directory")
		}
		if info, lerr := os.Lstat(absNew); lerr == nil && info.Mode()&os.ModeSymlink != 0 {
			s.fileOpMu.Unlock()
			return "", errors.New("symlink target is not allowed")
		}
		newFull = absNew
		newKey = filepath.ToSlash(absNew)
	}

	if _, err := os.Stat(newFull); err == nil {
		s.fileOpMu.Unlock()
		return "", fmt.Errorf("target file already exists: %s", filepath.Base(newFull))
	}
	if err := os.Rename(oldFull, newFull); err != nil {
		s.fileOpMu.Unlock()
		return "", err
	}

	s.mu.Lock()
	promotedWs := ""
	if isStandalone {
		delete(s.openFileTargets, oldKey)
		if ws, visible := s.findVisibleWorkspaceLocked(newFull); visible {
			promotedWs = ws
			next := make([]string, 0, len(s.openFiles))
			for _, f := range s.openFiles {
				if !samePath(f, oldKey) {
					next = append(next, f)
				}
			}
			s.openFiles = next
		} else {
			for i, f := range s.openFiles {
				if samePath(f, oldKey) {
					s.openFiles[i] = newKey
					break
				}
			}
			if s.openFileTargets == nil {
				s.openFileTargets = make(map[string]string)
			}
			if realNew, rerr := filepath.EvalSymlinks(newFull); rerr == nil {
				s.openFileTargets[newKey] = filepath.Clean(realNew)
			} else {
				s.openFileTargets[newKey] = filepath.Clean(newFull)
			}
		}
		s.saveConfigLocked()
	}
	if note, ok := s.notes[oldKey]; ok {
		delete(s.notes, oldKey)
		note.Path = newKey
		note.Name = filepath.Base(newFull)
		if promotedWs != "" {
			note.IsStandalone = false
			note.WorkspacePath = promotedWs
			note.WorkspaceName = filepath.Base(osPath(promotedWs))
			if r, rerr := filepath.Rel(osPath(promotedWs), newFull); rerr == nil {
				note.RelPath = filepath.ToSlash(r)
			}
		} else if !isStandalone && wsRoot != "" {
			if r, rerr := filepath.Rel(osPath(wsRoot), newFull); rerr == nil {
				note.RelPath = filepath.ToSlash(r)
			}
		}
		note.PathLower = strings.ToLower(note.displayPathForSearch())
		s.notes[newKey] = note
	}
	s.indexEpoch++
	s.mu.Unlock()
	s.fileOpMu.Unlock()

	if isStandalone {
		s.syncWatcher()
	}
	s.emitChanged("renamed")
	return newKey, nil
}

// DeleteFile deletes a file from disk and removes it from the index (and open files if standalone).
func (s *WorkspaceService) DeleteFile(targetPath string) error {
	s.fileOpMu.Lock()
	fullPath, canonKey, _, isStandalone, err := s.resolvePath(targetPath)
	if err != nil {
		s.fileOpMu.Unlock()
		return err
	}
	if err := os.Remove(fullPath); err != nil {
		s.fileOpMu.Unlock()
		return err
	}
	s.mu.Lock()
	delete(s.notes, canonKey)
	if isStandalone {
		next := make([]string, 0, len(s.openFiles))
		for _, f := range s.openFiles {
			if !samePath(f, canonKey) {
				next = append(next, f)
			} else {
				delete(s.openFileTargets, f)
			}
		}
		s.openFiles = next
		s.saveConfigLocked()
	}
	s.indexEpoch++
	s.mu.Unlock()
	s.fileOpMu.Unlock()

	if isStandalone {
		s.syncWatcher()
	}
	s.emitChanged("deleted")
	return nil
}

// GetTags returns all #tags across all open workspaces and standalone files sorted by frequency then alphabetically.
func (s *WorkspaceService) GetTags() []TagCount {
	s.mu.RLock()
	defer s.mu.RUnlock()

	counts := make(map[string]int)
	for _, note := range s.notes {
		for _, tag := range note.Tags {
			counts[tag]++
		}
	}

	out := make([]TagCount, 0, len(counts))
	for tag, count := range counts {
		out = append(out, TagCount{Tag: tag, Count: count})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		return out[i].Tag < out[j].Tag
	})
	return out
}

// Search filters notes across all open workspaces and standalone files by optional full-text query and/or optional #tag.
func (s *WorkspaceService) Search(query string, tag string) []SearchResult {
	q := strings.ToLower(strings.TrimSpace(query))
	tokens := strings.Fields(q)
	cleanTag := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(tag), "#"))

	s.mu.RLock()
	defer s.mu.RUnlock()

	results := make([]SearchResult, 0, 32)
	for _, note := range s.notes {
		if cleanTag != "" {
			if _, ok := note.TagSet[cleanTag]; !ok {
				continue
			}
		}

		if len(tokens) > 0 {
			matched := true
			for _, tok := range tokens {
				if !strings.Contains(note.TitleLower, tok) &&
					!strings.Contains(note.PathLower, tok) &&
					!strings.Contains(note.ContentLower, tok) {
					matched = false
					break
				}
			}
			if !matched {
				continue
			}
		}

		snippet := buildSnippet(note.Content, note.ContentLower, tokens)
		results = append(results, SearchResult{
			Path:          note.Path,
			RelPath:       note.RelPath,
			WorkspaceName: note.WorkspaceName,
			IsStandalone:  note.IsStandalone,
			Name:          note.Name,
			Title:         note.Title,
			Snippet:       snippet,
			Tags:          note.Tags,
			ModTime:       note.ModTime,
		})
	}

	sort.Slice(results, func(i, j int) bool {
		if len(tokens) > 0 {
			iTitle := strings.Contains(strings.ToLower(results[i].Title), q)
			jTitle := strings.Contains(strings.ToLower(results[j].Title), q)
			if iTitle != jTitle {
				return iTitle
			}
		}
		return results[i].ModTime > results[j].ModTime
	})

	if len(results) > 100 {
		results = results[:100]
	}
	return results
}

func canonicalPath(p string) (string, error) {
	abs, err := filepath.Abs(filepath.FromSlash(p))
	if err != nil {
		return "", err
	}
	return filepath.ToSlash(filepath.Clean(abs)), nil
}

func osPath(canon string) string {
	return filepath.FromSlash(canon)
}

func samePath(a, b string) bool {
	ca := filepath.Clean(filepath.FromSlash(a))
	cb := filepath.Clean(filepath.FromSlash(b))
	if runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

func containsPath(list []string, target string) bool {
	_, ok := findMatchingPath(list, target)
	return ok
}

func findMatchingPath(list []string, target string) (string, bool) {
	for _, item := range list {
		if samePath(item, target) {
			return item, true
		}
	}
	return "", false
}

func isPathWithin(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil || filepath.IsAbs(rel) {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func isVisibleInWorkspace(wsOS, absOS string) bool {
	if !isPathWithin(wsOS, absOS) {
		return false
	}
	rel, err := filepath.Rel(wsOS, absOS)
	if err != nil || rel == "." || rel == "" {
		return false
	}
	for _, part := range strings.Split(filepath.ToSlash(rel), "/") {
		if part == "" || shouldIgnoreName(part) {
			return false
		}
	}
	if !isMarkdownFile(filepath.Base(absOS)) {
		return false
	}
	realWs, err1 := filepath.EvalSymlinks(wsOS)
	if err1 != nil {
		return false
	}
	realFile, err2 := filepath.EvalSymlinks(absOS)
	if err2 != nil {
		return false
	}
	return isPathWithin(realWs, realFile)
}

func (s *WorkspaceService) findVisibleWorkspaceLocked(absOS string) (string, bool) {
	for _, ws := range s.workspaces {
		if isVisibleInWorkspace(osPath(ws), absOS) {
			return ws, true
		}
	}
	return "", false
}

func (s *WorkspaceService) pruneOpenFilesCoveredByWorkspacesLocked() {
	if len(s.openFiles) == 0 || len(s.workspaces) == 0 {
		return
	}
	kept := make([]string, 0, len(s.openFiles))
	for _, f := range s.openFiles {
		if _, visible := s.findVisibleWorkspaceLocked(osPath(f)); !visible {
			kept = append(kept, f)
		} else {
			delete(s.openFileTargets, f)
		}
	}
	s.openFiles = kept
}

func verifyWithinWorkspace(rootOS, absFull string) error {
	if !isPathWithin(rootOS, absFull) {
		return errors.New("path escapes workspace root")
	}

	realRoot, err := filepath.EvalSymlinks(rootOS)
	if err != nil {
		return err
	}

	// Verify real (symlink-resolved) containment for both existing paths and
	// not-yet-created paths (by resolving the nearest existing ancestor).
	if realFull, err := filepath.EvalSymlinks(absFull); err == nil {
		if !isPathWithin(realRoot, realFull) {
			return errors.New("path escapes workspace root via symlink")
		}
	} else if os.IsNotExist(err) {
		// Reject dangling symlinks at the target itself.
		if info, lerr := os.Lstat(absFull); lerr == nil && info.Mode()&os.ModeSymlink != 0 {
			return errors.New("dangling symlink target is not allowed")
		}
		ancestor := filepath.Dir(absFull)
		for {
			realAncestor, aerr := filepath.EvalSymlinks(ancestor)
			if aerr == nil {
				if !isPathWithin(realRoot, realAncestor) {
					return errors.New("path escapes workspace root via symlink")
				}
				break
			}
			if !os.IsNotExist(aerr) {
				return aerr
			}
			parent := filepath.Dir(ancestor)
			if parent == ancestor {
				return errors.New("path escapes workspace root")
			}
			ancestor = parent
		}
	} else {
		return err
	}
	return nil
}

func (s *WorkspaceService) resolvePath(targetPath string) (string, string, string, bool, error) {
	s.mu.RLock()
	workspaces := append([]string(nil), s.workspaces...)
	openFiles := append([]string(nil), s.openFiles...)
	openFileTargets := make(map[string]string, len(s.openFileTargets))
	for k, v := range s.openFileTargets {
		openFileTargets[k] = v
	}
	s.mu.RUnlock()

	nativeInput := filepath.FromSlash(targetPath)
	if !filepath.IsAbs(nativeInput) {
		if len(workspaces) == 0 {
			return "", "", "", false, errors.New("no workspace open")
		}
		root := workspaces[0]
		rootOS := osPath(root)
		cleanRel := filepath.ToSlash(filepath.Clean(strings.TrimPrefix(targetPath, "/")))
		if cleanRel == "." || strings.HasPrefix(cleanRel, "../") || cleanRel == ".." {
			return "", "", "", false, errors.New("invalid path outside workspace")
		}
		fullPath := filepath.Join(rootOS, filepath.FromSlash(cleanRel))
		absFull, err := filepath.Abs(fullPath)
		if err != nil {
			return "", "", "", false, err
		}
		if err := verifyWithinWorkspace(rootOS, absFull); err != nil {
			return "", "", "", false, err
		}
		return absFull, filepath.ToSlash(absFull), root, false, nil
	}

	absFull, err := filepath.Abs(nativeInput)
	if err != nil {
		return "", "", "", false, err
	}

	// 1. Check explicitly opened standalone files first (covers non-Markdown or ignored-dir files
	// that live inside a workspace folder but are explicitly managed as standalone open files).
	if matched, ok := findMatchingPath(openFiles, filepath.ToSlash(absFull)); ok {
		authorizedReal, hasAuth := openFileTargets[matched]
		if realFull, err := filepath.EvalSymlinks(absFull); err == nil {
			if hasAuth && !samePath(authorizedReal, realFull) {
				return "", "", "", false, errors.New("standalone file symlink target changed")
			}
		} else if os.IsNotExist(err) {
			if info, lerr := os.Lstat(absFull); lerr == nil && info.Mode()&os.ModeSymlink != 0 {
				return "", "", "", false, errors.New("dangling symlink target is not allowed")
			}
			if hasAuth {
				realParent, perr := filepath.EvalSymlinks(filepath.Dir(absFull))
				if perr != nil || !samePath(filepath.Dir(authorizedReal), realParent) {
					return "", "", "", false, errors.New("standalone file parent directory changed")
				}
			}
		} else {
			return "", "", "", false, err
		}
		return absFull, matched, "", true, nil
	}

	// 2. Check all open workspaces.
	for _, ws := range workspaces {
		wsOS := osPath(ws)
		if isPathWithin(wsOS, absFull) {
			if err := verifyWithinWorkspace(wsOS, absFull); err != nil {
				return "", "", "", false, err
			}
			return absFull, filepath.ToSlash(absFull), ws, false, nil
		}
	}

	return "", "", "", false, errors.New("[ERR_OUTSIDE_WORKSPACE]: path is outside open workspaces and open files")
}

func (s *WorkspaceService) pruneNotesOutsideSourcesLocked() {
	for key, note := range s.notes {
		if note.IsStandalone {
			if !containsPath(s.openFiles, key) {
				delete(s.notes, key)
			}
			continue
		}
		if _, visible := s.findVisibleWorkspaceLocked(osPath(key)); !visible {
			delete(s.notes, key)
		}
	}
}

func (s *WorkspaceService) reindex() error {
	const maxAttempts = 5
	for attempt := 0; attempt < maxAttempts; attempt++ {
		s.mu.RLock()
		startEpoch := s.indexEpoch
		workspaces := append([]string(nil), s.workspaces...)
		openFiles := append([]string(nil), s.openFiles...)
		openFileTargets := make(map[string]string, len(s.openFileTargets))
		for k, v := range s.openFileTargets {
			openFileTargets[k] = v
		}
		s.mu.RUnlock()

		fresh := buildIndexSnapshot(workspaces, openFiles, openFileTargets)
		if s.commitIndexSnapshot(startEpoch, fresh) {
			return nil
		}
	}
	if s.reindexRetryScheduled.CompareAndSwap(false, true) {
		time.AfterFunc(100*time.Millisecond, func() {
			s.reindexRetryScheduled.Store(false)
			if err := s.reindex(); err == nil {
				s.emitChanged("fs")
			}
		})
	}
	return nil
}

func (s *WorkspaceService) commitIndexSnapshot(startEpoch uint64, fresh map[string]*indexedNote) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.indexEpoch != startEpoch {
		return false
	}
	s.notes = fresh
	return true
}

func buildIndexSnapshot(workspaces, openFiles []string, openFileTargets map[string]string) map[string]*indexedNote {
	fresh := make(map[string]*indexedNote)

	for _, ws := range workspaces {
		rootOS := osPath(ws)
		realRoot, err := filepath.EvalSymlinks(rootOS)
		if err != nil {
			continue
		}

		_ = filepath.WalkDir(rootOS, func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return nil
			}
			name := d.Name()
			if path != rootOS && shouldIgnoreName(name) {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if d.IsDir() || !isMarkdownFile(name) {
				return nil
			}
			realPath, err := filepath.EvalSymlinks(path)
			if err != nil || !isPathWithin(realRoot, realPath) {
				return nil
			}
			info, err := os.Stat(realPath)
			if err != nil || !info.Mode().IsRegular() {
				return nil
			}
			rel, err := filepath.Rel(rootOS, path)
			if err != nil {
				return nil
			}
			raw, err := os.ReadFile(realPath)
			if err != nil || validateTextContent(raw) != nil {
				return nil
			}
			canonKey := filepath.ToSlash(path)
			relSlash := filepath.ToSlash(rel)
			fresh[canonKey] = buildIndexedNote(canonKey, relSlash, ws, false, string(raw), info.ModTime().UnixMilli())
			return nil
		})
	}

	for _, f := range openFiles {
		absOS := osPath(f)
		info, err := os.Stat(absOS)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		realPath, err := filepath.EvalSymlinks(absOS)
		if err != nil {
			continue
		}
		if authorizedReal, hasAuth := openFileTargets[f]; hasAuth && !samePath(authorizedReal, realPath) {
			continue
		}
		raw, err := os.ReadFile(realPath)
		if err != nil || validateTextContent(raw) != nil {
			continue
		}
		if _, already := fresh[f]; !already {
			fresh[f] = buildIndexedNote(f, "", "", true, string(raw), info.ModTime().UnixMilli())
		}
	}

	return fresh
}

// CloseWatcher stops the active filesystem watcher, if any.
func (s *WorkspaceService) CloseWatcher() {
	s.mu.Lock()
	if s.stopWatch != nil {
		close(s.stopWatch)
		s.stopWatch = nil
	}
	if s.watcher != nil {
		_ = s.watcher.Close()
		s.watcher = nil
	}
	s.mu.Unlock()
}

// GetWatcherError returns the last filesystem watcher error, or an empty string if healthy.
func (s *WorkspaceService) GetWatcherError() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.watcherError
}

// RefreshWorkspace rebuilds filesystem watches, reindexes all workspaces and open files,
// and emits a workspace:changed event.
func (s *WorkspaceService) RefreshWorkspace() error {
	s.mu.Lock()
	s.indexEpoch++
	s.mu.Unlock()
	if err := s.reindex(); err != nil {
		return err
	}
	s.syncWatcher()
	s.emitChanged("refresh")
	return nil
}

func (s *WorkspaceService) recordWatcherError(errMsg string) {
	s.mu.Lock()
	changed := s.watcherError != errMsg
	s.watcherError = errMsg
	app := s.app
	cb := s.onWatcherError
	s.mu.Unlock()
	if changed {
		if app != nil {
			app.Event.Emit("workspace:watcher-error", errMsg)
		}
		if cb != nil {
			cb(errMsg)
		}
	}
}

func watchDirKey(dir string) string {
	key := filepath.Clean(dir)
	if runtime.GOOS == "windows" {
		key = strings.ToLower(key)
	}
	return key
}

func hasIgnoredSegmentWithin(wsRootOS, targetOS string) bool {
	rel, err := filepath.Rel(wsRootOS, targetOS)
	if err != nil || rel == "." {
		return false
	}
	for _, seg := range strings.Split(filepath.ToSlash(rel), "/") {
		if seg != "" && seg != "." && shouldIgnoreName(seg) {
			return true
		}
	}
	return false
}

func (s *WorkspaceService) syncWatcher() {
	s.mu.Lock()
	if s.stopWatch != nil {
		close(s.stopWatch)
		s.stopWatch = nil
	}
	if s.watcher != nil {
		_ = s.watcher.Close()
		s.watcher = nil
	}

	workspaces := append([]string(nil), s.workspaces...)
	openFiles := append([]string(nil), s.openFiles...)
	debounce := s.watchDebounce
	if debounce <= 0 {
		debounce = 250 * time.Millisecond
	}
	maxWait := s.watchMaxWait
	if maxWait <= 0 {
		maxWait = 1500 * time.Millisecond
	}

	if len(workspaces) == 0 && len(openFiles) == 0 {
		s.mu.Unlock()
		s.recordWatcherError("")
		return
	}

	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		s.mu.Unlock()
		s.recordWatcherError(fmt.Sprintf("filesystem watcher unavailable: %v", err))
		return
	}
	stopCh := make(chan struct{})
	s.watcher = watcher
	s.stopWatch = stopCh
	s.mu.Unlock()

	watchedDirs := make(map[string]struct{})
	var firstAddErr string
	addWatchDir := func(dir string) bool {
		key := watchDirKey(dir)
		if _, exists := watchedDirs[key]; exists {
			return true
		}
		if err := watcher.Add(dir); err == nil {
			watchedDirs[key] = struct{}{}
			return true
		} else if !errors.Is(err, os.ErrNotExist) {
			msg := fmt.Sprintf("failed to watch %s: %v", filepath.ToSlash(dir), err)
			if firstAddErr == "" {
				firstAddErr = msg
			}
			s.recordWatcherError(msg)
			return false
		}
		return true
	}

	addWatchTree := func(wsRootOS, startDir string) bool {
		allOK := true
		_ = filepath.WalkDir(startDir, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				if !errors.Is(err, os.ErrNotExist) {
					msg := fmt.Sprintf("failed to scan %s: %v", filepath.ToSlash(path), err)
					if firstAddErr == "" {
						firstAddErr = msg
					}
					s.recordWatcherError(msg)
					allOK = false
				}
				return nil
			}
			if !d.IsDir() {
				return nil
			}
			if path != wsRootOS && shouldIgnoreName(d.Name()) {
				return filepath.SkipDir
			}
			if !addWatchDir(path) {
				allOK = false
			}
			return nil
		})
		return allOK
	}

	removeWatchedSubtree := func(targetOS string) {
		prefix := watchDirKey(targetOS)
		sep := string(os.PathSeparator)
		for k := range watchedDirs {
			if k == prefix || strings.HasPrefix(k, prefix+sep) {
				delete(watchedDirs, k)
			}
		}
	}

	for _, ws := range workspaces {
		rootOS := osPath(ws)
		addWatchTree(rootOS, rootOS)
	}

	for _, f := range openFiles {
		addWatchDir(filepath.Dir(osPath(f)))
	}

	if firstAddErr == "" {
		s.recordWatcherError("")
	}

	go func() {
		var quietTimer *time.Timer
		var quietC <-chan time.Time
		var maxTimer *time.Timer
		var maxC <-chan time.Time
		clearErrorOnRescan := false

		stopTimers := func() {
			if quietTimer != nil {
				quietTimer.Stop()
				quietTimer = nil
			}
			quietC = nil
			if maxTimer != nil {
				maxTimer.Stop()
				maxTimer = nil
			}
			maxC = nil
		}

		scheduleRescan := func() {
			if quietTimer != nil {
				quietTimer.Stop()
			}
			quietTimer = time.NewTimer(debounce)
			quietC = quietTimer.C
			if maxTimer == nil {
				maxTimer = time.NewTimer(maxWait)
				maxC = maxTimer.C
			}
		}

		runRescan := func() {
			shouldClear := clearErrorOnRescan
			clearErrorOnRescan = false
			stopTimers()
			if err := s.reindex(); err == nil {
				if shouldClear {
					s.recordWatcherError("")
				}
				s.emitChanged("fs")
			}
		}

		for {
			select {
			case <-stopCh:
				stopTimers()
				return
			case ev, ok := <-watcher.Events:
				if !ok {
					stopTimers()
					return
				}
				relevant := false
				matchedWsOS := ""
				for _, ws := range workspaces {
					wsOS := osPath(ws)
					if isPathWithin(wsOS, ev.Name) {
						if !hasIgnoredSegmentWithin(wsOS, ev.Name) {
							relevant = true
							matchedWsOS = wsOS
						}
						break
					}
				}
				if !relevant {
					evSlash := filepath.ToSlash(ev.Name)
					for _, f := range openFiles {
						if samePath(f, evSlash) {
							relevant = true
							break
						}
					}
				}
				if !relevant {
					continue
				}
				if matchedWsOS != "" {
					if ev.Has(fsnotify.Remove) || ev.Has(fsnotify.Rename) {
						removeWatchedSubtree(ev.Name)
					}
					if ev.Has(fsnotify.Create) {
						if info, err := os.Stat(ev.Name); err == nil && info.IsDir() && !hasIgnoredSegmentWithin(matchedWsOS, ev.Name) {
							if !addWatchTree(matchedWsOS, ev.Name) {
								clearErrorOnRescan = false
							}
						}
					}
				}
				scheduleRescan()
			case <-quietC:
				runRescan()
			case <-maxC:
				runRescan()
			case watchErr, ok := <-watcher.Errors:
				if !ok {
					stopTimers()
					return
				}
				if watchErr != nil {
					s.recordWatcherError(fmt.Sprintf("filesystem watcher error: %v", watchErr))
					// Recover automatically from overflow or transient watcher errors:
					// clear cached registrations so missing or invalidated watches are re-added.
					clear(watchedDirs)
					recoveredWatches := true
					for _, ws := range workspaces {
						rootOS := osPath(ws)
						if !addWatchTree(rootOS, rootOS) {
							recoveredWatches = false
						}
					}
					for _, f := range openFiles {
						if !addWatchDir(filepath.Dir(osPath(f))) {
							recoveredWatches = false
						}
					}
					clearErrorOnRescan = recoveredWatches
					scheduleRescan()
				}
			}
		}
	}()
}

func (s *WorkspaceService) emitChanged(reason string) {
	s.mu.RLock()
	app := s.app
	cb := s.onChange
	s.mu.RUnlock()
	if app != nil {
		app.Event.Emit("workspace:changed", reason)
	}
	if cb != nil {
		cb(reason)
	}
}

func (s *WorkspaceService) saveConfigLocked() {
	if s.skipConfig {
		return
	}
	targets := make(map[string]string, len(s.openFileTargets))
	for k, v := range s.openFileTargets {
		targets[k] = v
	}
	cfg := appConfig{
		Workspaces:      append([]string(nil), s.workspaces...),
		OpenFiles:       append([]string(nil), s.openFiles...),
		OpenFileTargets: targets,
	}
	if len(s.workspaces) > 0 {
		cfg.LastWorkspace = s.workspaces[0]
	}
	saveConfig(cfg)
}

// --- Markdown & Tag Helpers ---

var (
	inlineTagRe = regexp.MustCompile(`(?:^|[\s(])#([A-Za-z][A-Za-z0-9_/-]{0,48})`)
	fenceRe     = regexp.MustCompile("(?m)^```")
)

func (n *indexedNote) displayPathForSearch() string {
	if n.IsStandalone {
		return n.Path
	}
	if n.WorkspaceName != "" && n.RelPath != "" {
		return n.WorkspaceName + "/" + n.RelPath
	}
	return n.Path
}

func buildIndexedNote(canonPath, relPath, wsRoot string, isStandalone bool, content string, modTime int64) *indexedNote {
	name := filepath.Base(osPath(canonPath))
	title := extractTitle(content, name)
	tags := extractTags(content)
	tagSet := make(map[string]struct{}, len(tags))
	for _, t := range tags {
		tagSet[t] = struct{}{}
	}
	var wsName string
	if !isStandalone && wsRoot != "" {
		wsName = filepath.Base(osPath(wsRoot))
	}
	n := &indexedNote{
		Path:          canonPath,
		RelPath:       relPath,
		WorkspacePath: wsRoot,
		WorkspaceName: wsName,
		IsStandalone:  isStandalone,
		Name:          name,
		Title:         title,
		Content:       content,
		ContentLower:  strings.ToLower(content),
		TitleLower:    strings.ToLower(title),
		Tags:          tags,
		TagSet:        tagSet,
		ModTime:       modTime,
	}
	n.PathLower = strings.ToLower(n.displayPathForSearch())
	return n
}

func extractTitle(content, fallbackName string) string {
	lines := strings.Split(content, "\n")
	inFrontmatter := false
	for i, raw := range lines {
		line := strings.TrimSpace(raw)
		if i == 0 && line == "---" {
			inFrontmatter = true
			continue
		}
		if inFrontmatter {
			if line == "---" {
				inFrontmatter = false
			} else if strings.HasPrefix(strings.ToLower(line), "title:") {
				val := strings.TrimSpace(line[6:])
				val = strings.Trim(val, `"'`)
				if val != "" {
					return val
				}
			}
			continue
		}
		if strings.HasPrefix(line, "# ") {
			h := strings.TrimSpace(strings.TrimPrefix(line, "# "))
			if h != "" {
				return h
			}
		}
	}
	return strings.TrimSuffix(fallbackName, filepath.Ext(fallbackName))
}

func extractTags(content string) []string {
	seen := make(map[string]struct{})
	addTag := func(raw string) {
		t := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(raw, "#")))
		t = strings.Trim(t, `"'[],`)
		if t != "" {
			seen[t] = struct{}{}
		}
	}

	// 1. Parse simple YAML frontmatter tags (inline list or block list)
	body := content
	if strings.HasPrefix(content, "---\n") || strings.HasPrefix(content, "---\r\n") {
		rest := content[4:]
		if idx := strings.Index(rest, "\n---"); idx >= 0 {
			fm := rest[:idx]
			body = rest[idx+4:]
			inTagsList := false
			for _, rawLine := range strings.Split(fm, "\n") {
				line := strings.TrimSpace(rawLine)
				if strings.HasPrefix(strings.ToLower(line), "tags:") {
					val := strings.TrimSpace(line[5:])
					if val == "" {
						inTagsList = true
						continue
					}
					inTagsList = false
					val = strings.Trim(val, "[]")
					for _, part := range strings.Split(val, ",") {
						addTag(part)
					}
					continue
				}
				if inTagsList {
					if strings.HasPrefix(line, "- ") {
						addTag(strings.TrimPrefix(line, "- "))
					} else if line != "" {
						inTagsList = false
					}
				}
			}
		}
	}

	// 2. Strip fenced code blocks before scanning inline #tags
	parts := fenceRe.Split(body, -1)
	for i := 0; i < len(parts); i += 2 {
		matches := inlineTagRe.FindAllStringSubmatch(parts[i], -1)
		for _, m := range matches {
			if len(m) > 1 {
				addTag(m[1])
			}
		}
	}

	tags := make([]string, 0, len(seen))
	for t := range seen {
		tags = append(tags, t)
	}
	sort.Strings(tags)
	return tags
}

func buildSnippet(content, contentLower string, tokens []string) string {
	clean := strings.Join(strings.Fields(content), " ")
	if len(tokens) == 0 {
		if len(clean) > 120 {
			return clean[:120] + "…"
		}
		return clean
	}
	idx := strings.Index(contentLower, tokens[0])
	if idx < 0 {
		if len(clean) > 120 {
			return clean[:120] + "…"
		}
		return clean
	}
	start := idx - 40
	if start < 0 {
		start = 0
	}
	end := idx + 100
	if end > len(content) {
		end = len(content)
	}
	snippet := strings.Join(strings.Fields(content[start:end]), " ")
	if start > 0 {
		snippet = "…" + snippet
	}
	if end < len(content) {
		snippet = snippet + "…"
	}
	return snippet
}

func validateTextContent(raw []byte) error {
	if bytes.IndexByte(raw, 0) >= 0 {
		return errors.New("[ERR_BINARY_FILE]: binary files are not supported")
	}
	if !utf8.Valid(raw) {
		return errors.New("[ERR_INVALID_UTF8]: file is not valid UTF-8 text")
	}
	return nil
}

func countWords(s string) int {
	return len(strings.Fields(s))
}

func isMarkdownFile(name string) bool {
	ext := strings.ToLower(filepath.Ext(name))
	return ext == ".md" || ext == ".markdown" || ext == ".mdx"
}

func shouldIgnoreName(name string) bool {
	return strings.HasPrefix(name, ".") || name == "node_modules"
}

func configPath() string {
	dir, err := os.UserConfigDir()
	if err != nil {
		return ""
	}
	return filepath.Join(dir, "bergamot", "config.json")
}

func loadConfig() appConfig {
	p := configPath()
	if p == "" {
		return appConfig{}
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return appConfig{}
	}
	var cfg appConfig
	_ = json.Unmarshal(raw, &cfg)
	return cfg
}

func saveConfig(cfg appConfig) {
	p := configPath()
	if p == "" {
		return
	}
	_ = os.MkdirAll(filepath.Dir(p), 0o755)
	if raw, err := json.MarshalIndent(cfg, "", "  "); err == nil {
		_ = os.WriteFile(p, raw, 0o644)
	}
}
