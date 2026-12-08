package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/fsnotify/fsnotify"
	"github.com/wailsapp/wails/v3/pkg/application"
)

// FileNode represents a folder or Markdown file in the workspace tree.
type FileNode struct {
	Name     string     `json:"name"`
	Path     string     `json:"path"` // Relative slash-separated path
	IsDir    bool       `json:"isDir"`
	Title    string     `json:"title,omitempty"`
	Tags     []string   `json:"tags,omitempty"`
	ModTime  int64      `json:"modTime"`
	Children []FileNode `json:"children,omitempty"`
}

// NoteDocument is the payload returned when opening a Markdown file.
type NoteDocument struct {
	Path      string   `json:"path"`
	Name      string   `json:"name"`
	Title     string   `json:"title"`
	Content   string   `json:"content"`
	Tags      []string `json:"tags"`
	WordCount int      `json:"wordCount"`
	ModTime   int64    `json:"modTime"`
}

// TagCount represents a tag and how many notes contain it.
type TagCount struct {
	Tag   string `json:"tag"`
	Count int    `json:"count"`
}

// SearchResult represents a matched note in full-text / tag search.
type SearchResult struct {
	Path    string   `json:"path"`
	Name    string   `json:"name"`
	Title   string   `json:"title"`
	Snippet string   `json:"snippet"`
	Tags    []string `json:"tags"`
	ModTime int64    `json:"modTime"`
}

type indexedNote struct {
	Path         string
	Name         string
	Title        string
	Content      string
	ContentLower string
	TitleLower   string
	PathLower    string
	Tags         []string
	TagSet       map[string]struct{}
	ModTime      int64
}

type appConfig struct {
	LastWorkspace string `json:"lastWorkspace"`
}

// WorkspaceService manages the local Markdown workspace, file watching, and search/tag index.
type WorkspaceService struct {
	app *application.App

	fileOpMu   sync.Mutex
	mu         sync.RWMutex
	rootDir    string
	notes      map[string]*indexedNote
	watcher    *fsnotify.Watcher
	stopWatch  chan struct{}
	discarding atomic.Bool
}

func NewWorkspaceService() *WorkspaceService {
	s := &WorkspaceService{
		notes: make(map[string]*indexedNote),
	}
	if cfg := loadConfig(); cfg.LastWorkspace != "" {
		if info, err := os.Stat(cfg.LastWorkspace); err == nil && info.IsDir() {
			_ = s.SetWorkspace(cfg.LastWorkspace)
		}
	}
	return s
}

func (s *WorkspaceService) SetApp(app *application.App) {
	s.mu.Lock()
	s.app = app
	s.mu.Unlock()
}

// SetDiscarding marks the workspace as discarding unsaved changes during shutdown,
// preventing late unload SaveFile calls from writing to disk.
func (s *WorkspaceService) SetDiscarding(discarding bool) {
	s.discarding.Store(discarding)
}

func (s *WorkspaceService) GetWorkspace() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.rootDir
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

// PickWorkspace opens a native OS folder picker and loads the selected workspace.
func (s *WorkspaceService) PickWorkspace() (string, error) {
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	if app == nil {
		return "", errors.New("application not initialized")
	}

	selected, err := app.Dialog.OpenFile().
		SetTitle("Open Markdown Workspace").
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
	if err := s.SetWorkspace(selected); err != nil {
		return "", err
	}
	return selected, nil
}

// SetWorkspace switches the active workspace, indexes all .md files, and starts watching.
func (s *WorkspaceService) SetWorkspace(dir string) error {
	absDir, err := filepath.Abs(dir)
	if err != nil {
		return err
	}
	info, err := os.Stat(absDir)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("workspace path is not a directory")
	}

	s.mu.Lock()
	s.rootDir = absDir
	s.mu.Unlock()

	saveConfig(appConfig{LastWorkspace: absDir})

	if err := s.reindex(); err != nil {
		return err
	}
	s.startWatcher(absDir)
	s.emitChanged("workspace")
	return nil
}

// GetTree returns the recursive folder & Markdown file hierarchy.
func (s *WorkspaceService) GetTree() ([]FileNode, error) {
	s.mu.RLock()
	root := s.rootDir
	notesSnapshot := make(map[string]*indexedNote, len(s.notes))
	for k, v := range s.notes {
		notesSnapshot[k] = v
	}
	s.mu.RUnlock()

	if root == "" {
		return []FileNode{}, nil
	}
	return buildTree(root, "", notesSnapshot)
}

func buildTree(root, relDir string, notes map[string]*indexedNote) ([]FileNode, error) {
	fullDir := root
	if relDir != "" {
		fullDir = filepath.Join(root, filepath.FromSlash(relDir))
	}
	entries, err := os.ReadDir(fullDir)
	if err != nil {
		return nil, err
	}

	var dirs []FileNode
	var files []FileNode

	for _, entry := range entries {
		name := entry.Name()
		if shouldIgnoreName(name) {
			continue
		}
		relPath := name
		if relDir != "" {
			relPath = relDir + "/" + name
		}
		if entry.IsDir() {
			children, err := buildTree(root, relPath, notes)
			if err != nil {
				continue
			}
			dirs = append(dirs, FileNode{
				Name:     name,
				Path:     relPath,
				IsDir:    true,
				Children: children,
			})
		} else if isMarkdownFile(name) {
			info, _ := entry.Info()
			var modTime int64
			if info != nil {
				modTime = info.ModTime().UnixMilli()
			}
			node := FileNode{
				Name:    name,
				Path:    relPath,
				IsDir:   false,
				Title:   strings.TrimSuffix(name, filepath.Ext(name)),
				ModTime: modTime,
			}
			if note, ok := notes[relPath]; ok {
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

	return append(dirs, files...), nil
}

// ReadFile loads a Markdown document from the workspace.
func (s *WorkspaceService) ReadFile(relPath string) (NoteDocument, error) {
	fullPath, cleanRel, err := s.resolvePath(relPath)
	if err != nil {
		return NoteDocument{}, err
	}
	raw, err := os.ReadFile(fullPath)
	if err != nil {
		return NoteDocument{}, err
	}
	info, err := os.Stat(fullPath)
	if err != nil {
		return NoteDocument{}, err
	}
	content := string(raw)
	name := filepath.Base(fullPath)
	tags := extractTags(content)
	return NoteDocument{
		Path:      cleanRel,
		Name:      name,
		Title:     extractTitle(content, name),
		Content:   content,
		Tags:      tags,
		WordCount: countWords(content),
		ModTime:   info.ModTime().UnixMilli(),
	}, nil
}

// SaveFile writes updated content to a Markdown file and updates the index immediately.
func (s *WorkspaceService) SaveFile(relPath string, content string) error {
	s.fileOpMu.Lock()
	defer s.fileOpMu.Unlock()

	if s.discarding.Load() {
		return nil
	}
	fullPath, cleanRel, err := s.resolvePath(relPath)
	if err != nil {
		return err
	}
	if err := os.WriteFile(fullPath, []byte(content), 0o644); err != nil {
		return err
	}
	info, _ := os.Stat(fullPath)
	var modTime int64
	if info != nil {
		modTime = info.ModTime().UnixMilli()
	}

	note := buildIndexedNote(cleanRel, content, modTime)
	s.mu.Lock()
	s.notes[cleanRel] = note
	s.mu.Unlock()
	return nil
}

// CreateFile creates a new Markdown note inside dirRelPath (or workspace root if empty).
func (s *WorkspaceService) CreateFile(dirRelPath string, name string) (string, error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return "", errors.New("file name cannot be empty")
	}
	if !isMarkdownFile(trimmed) {
		trimmed += ".md"
	}
	rel := trimmed
	if dirRelPath != "" {
		rel = strings.Trim(filepath.ToSlash(dirRelPath), "/") + "/" + trimmed
	}

	s.fileOpMu.Lock()
	fullPath, cleanRel, err := s.resolvePath(rel)
	if err != nil {
		s.fileOpMu.Unlock()
		return "", err
	}
	if _, err := os.Stat(fullPath); err == nil {
		s.fileOpMu.Unlock()
		return "", fmt.Errorf("file already exists: %s", cleanRel)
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

	note := buildIndexedNote(cleanRel, initial, time.Now().UnixMilli())
	s.mu.Lock()
	s.notes[cleanRel] = note
	s.mu.Unlock()
	s.fileOpMu.Unlock()

	s.emitChanged("created")
	return cleanRel, nil
}

// RenameFile renames a Markdown file within its directory.
func (s *WorkspaceService) RenameFile(oldRelPath string, newName string) (string, error) {
	trimmed := strings.TrimSpace(newName)
	if trimmed == "" {
		return "", errors.New("new name cannot be empty")
	}
	if !isMarkdownFile(trimmed) {
		trimmed += ".md"
	}

	s.fileOpMu.Lock()
	oldFull, oldClean, err := s.resolvePath(oldRelPath)
	if err != nil {
		s.fileOpMu.Unlock()
		return "", err
	}
	dir := filepath.ToSlash(filepath.Dir(oldClean))
	newRel := trimmed
	if dir != "." && dir != "" {
		newRel = dir + "/" + trimmed
	}
	newFull, newClean, err := s.resolvePath(newRel)
	if err != nil {
		s.fileOpMu.Unlock()
		return "", err
	}
	if _, err := os.Stat(newFull); err == nil {
		s.fileOpMu.Unlock()
		return "", fmt.Errorf("target file already exists: %s", newClean)
	}
	if err := os.Rename(oldFull, newFull); err != nil {
		s.fileOpMu.Unlock()
		return "", err
	}

	s.mu.Lock()
	if note, ok := s.notes[oldClean]; ok {
		delete(s.notes, oldClean)
		note.Path = newClean
		note.Name = filepath.Base(newFull)
		note.PathLower = strings.ToLower(newClean)
		s.notes[newClean] = note
	}
	s.mu.Unlock()
	s.fileOpMu.Unlock()

	s.emitChanged("renamed")
	return newClean, nil
}

// DeleteFile deletes a Markdown file from the workspace.
func (s *WorkspaceService) DeleteFile(relPath string) error {
	s.fileOpMu.Lock()
	fullPath, cleanRel, err := s.resolvePath(relPath)
	if err != nil {
		s.fileOpMu.Unlock()
		return err
	}
	if err := os.Remove(fullPath); err != nil {
		s.fileOpMu.Unlock()
		return err
	}
	s.mu.Lock()
	delete(s.notes, cleanRel)
	s.mu.Unlock()
	s.fileOpMu.Unlock()

	s.emitChanged("deleted")
	return nil
}

// GetTags returns all #tags across the workspace sorted by frequency then alphabetically.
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

// Search filters notes by optional full-text query and/or optional #tag.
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
			Path:    note.Path,
			Name:    note.Name,
			Title:   note.Title,
			Snippet: snippet,
			Tags:    note.Tags,
			ModTime: note.ModTime,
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

func isPathWithin(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil || filepath.IsAbs(rel) {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func (s *WorkspaceService) resolvePath(relPath string) (string, string, error) {
	s.mu.RLock()
	root := s.rootDir
	s.mu.RUnlock()
	if root == "" {
		return "", "", errors.New("no workspace open")
	}
	cleanRel := filepath.ToSlash(filepath.Clean(strings.TrimPrefix(relPath, "/")))
	if cleanRel == "." || strings.HasPrefix(cleanRel, "../") || cleanRel == ".." {
		return "", "", errors.New("invalid path outside workspace")
	}
	fullPath := filepath.Join(root, filepath.FromSlash(cleanRel))
	absFull, err := filepath.Abs(fullPath)
	if err != nil {
		return "", "", err
	}
	if !isPathWithin(root, absFull) {
		return "", "", errors.New("path escapes workspace root")
	}

	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", "", err
	}

	// Verify real (symlink-resolved) containment for both existing paths and
	// not-yet-created paths (by resolving the nearest existing ancestor).
	if realFull, err := filepath.EvalSymlinks(absFull); err == nil {
		if !isPathWithin(realRoot, realFull) {
			return "", "", errors.New("path escapes workspace root via symlink")
		}
	} else if os.IsNotExist(err) {
		// Reject dangling symlinks at the target itself.
		if info, lerr := os.Lstat(absFull); lerr == nil && info.Mode()&os.ModeSymlink != 0 {
			return "", "", errors.New("dangling symlink target is not allowed")
		}
		ancestor := filepath.Dir(absFull)
		for {
			realAncestor, aerr := filepath.EvalSymlinks(ancestor)
			if aerr == nil {
				if !isPathWithin(realRoot, realAncestor) {
					return "", "", errors.New("path escapes workspace root via symlink")
				}
				break
			}
			if !os.IsNotExist(aerr) {
				return "", "", aerr
			}
			parent := filepath.Dir(ancestor)
			if parent == ancestor {
				return "", "", errors.New("path escapes workspace root")
			}
			ancestor = parent
		}
	} else {
		return "", "", err
	}

	relCheck, err := filepath.Rel(root, absFull)
	if err != nil {
		return "", "", err
	}
	return absFull, filepath.ToSlash(relCheck), nil
}

func (s *WorkspaceService) reindex() error {
	s.mu.RLock()
	root := s.rootDir
	s.mu.RUnlock()
	if root == "" {
		return nil
	}

	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return err
	}

	fresh := make(map[string]*indexedNote)
	err = filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		name := d.Name()
		if path != root && shouldIgnoreName(name) {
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
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return nil
		}
		raw, err := os.ReadFile(realPath)
		if err != nil {
			return nil
		}
		info, _ := d.Info()
		var modTime int64
		if info != nil {
			modTime = info.ModTime().UnixMilli()
		}
		relSlash := filepath.ToSlash(rel)
		fresh[relSlash] = buildIndexedNote(relSlash, string(raw), modTime)
		return nil
	})
	if err != nil {
		return err
	}

	s.mu.Lock()
	s.notes = fresh
	s.mu.Unlock()
	return nil
}

func (s *WorkspaceService) startWatcher(root string) {
	s.mu.Lock()
	if s.stopWatch != nil {
		close(s.stopWatch)
		s.stopWatch = nil
	}
	if s.watcher != nil {
		_ = s.watcher.Close()
		s.watcher = nil
	}

	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		s.mu.Unlock()
		return
	}
	stopCh := make(chan struct{})
	s.watcher = watcher
	s.stopWatch = stopCh
	s.mu.Unlock()

	_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || !d.IsDir() {
			return nil
		}
		if path != root && shouldIgnoreName(d.Name()) {
			return filepath.SkipDir
		}
		_ = watcher.Add(path)
		return nil
	})

	go func() {
		var timer *time.Timer
		var timerC <-chan time.Time

		for {
			select {
			case <-stopCh:
				if timer != nil {
					timer.Stop()
				}
				return
			case ev, ok := <-watcher.Events:
				if !ok {
					return
				}
				if ev.Has(fsnotify.Create) {
					if info, err := os.Stat(ev.Name); err == nil && info.IsDir() && !shouldIgnoreName(info.Name()) {
						_ = watcher.Add(ev.Name)
					}
				}
				if timer != nil {
					timer.Stop()
				}
				timer = time.NewTimer(250 * time.Millisecond)
				timerC = timer.C
			case <-timerC:
				timerC = nil
				if err := s.reindex(); err == nil {
					s.emitChanged("fs")
				}
			case _, ok := <-watcher.Errors:
				if !ok {
					return
				}
			}
		}
	}()
}

func (s *WorkspaceService) emitChanged(reason string) {
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	if app != nil {
		app.Event.Emit("workspace:changed", reason)
	}
}

// --- Markdown & Tag Helpers ---

var (
	inlineTagRe = regexp.MustCompile(`(?:^|[\s(])#([A-Za-z][A-Za-z0-9_/-]{0,48})`)
	fenceRe     = regexp.MustCompile("(?m)^```")
)

func buildIndexedNote(relPath, content string, modTime int64) *indexedNote {
	name := filepath.Base(relPath)
	title := extractTitle(content, name)
	tags := extractTags(content)
	tagSet := make(map[string]struct{}, len(tags))
	for _, t := range tags {
		tagSet[t] = struct{}{}
	}
	return &indexedNote{
		Path:         relPath,
		Name:         name,
		Title:        title,
		Content:      content,
		ContentLower: strings.ToLower(content),
		TitleLower:   strings.ToLower(title),
		PathLower:    strings.ToLower(relPath),
		Tags:         tags,
		TagSet:       tagSet,
		ModTime:      modTime,
	}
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
