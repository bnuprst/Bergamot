package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// ExportRequest configures a single-note export operation.
type ExportRequest struct {
	SourcePath  string `json:"sourcePath"`
	Content     string `json:"content"`
	HasContent  bool   `json:"hasContent"`  // True when Content is explicitly provided (including empty "")
	Format      string `json:"format"`      // "docx", "pdf", or "odt"
	Destination string `json:"destination"` // "dialog" (Save As) or "current" (same folder as note)
	OpenAfter   bool   `json:"openAfter"`
	// ConfirmToken, when set, authorizes replacing the exact pending Save As
	// destination returned by a previous ExportResult with NeedsOverwriteConfirm.
	ConfirmToken string `json:"confirmToken,omitempty"`
}

// ExportResult describes the outcome of ExportNote.
type ExportResult struct {
	OutputPath            string `json:"outputPath"`
	Cancelled             bool   `json:"cancelled,omitempty"`
	NeedsOverwriteConfirm bool   `json:"needsOverwriteConfirm,omitempty"`
	ConfirmToken          string `json:"confirmToken,omitempty"`
	Format                string `json:"format"`
}

type exportFormatSpec struct {
	Format        string
	Label         string
	Extension     string
	FilterName    string
	FilterPattern string
}

func resolveExportFormat(raw string) (exportFormatSpec, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "docx", "word":
		return exportFormatSpec{
			Format:        "docx",
			Label:         "Microsoft Word (.docx)",
			Extension:     ".docx",
			FilterName:    "Microsoft Word (*.docx)",
			FilterPattern: "*.docx",
		}, nil
	case "pdf":
		return exportFormatSpec{
			Format:        "pdf",
			Label:         "PDF Document (.pdf)",
			Extension:     ".pdf",
			FilterName:    "PDF Document (*.pdf)",
			FilterPattern: "*.pdf",
		}, nil
	case "odt", "libreoffice", "openoffice":
		return exportFormatSpec{
			Format:        "odt",
			Label:         "LibreOffice Writer (.odt)",
			Extension:     ".odt",
			FilterName:    "LibreOffice Writer (*.odt)",
			FilterPattern: "*.odt",
		}, nil
	default:
		return exportFormatSpec{}, fmt.Errorf("unsupported export format: %q", raw)
	}
}

func noteFileStem(path string) string {
	base := filepath.Base(path)
	ext := filepath.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	if stem == "" {
		return "document"
	}
	return stem
}

func ensureExtension(path, ext string) string {
	if strings.EqualFold(filepath.Ext(path), ext) {
		return path
	}
	return path + ext
}

// renderExportBytes parses markdown and renders it in the requested format.
func renderExportBytes(title, markdown, format string) ([]byte, error) {
	spec, err := resolveExportFormat(format)
	if err != nil {
		return nil, err
	}
	doc := parseMarkdownForExport(title, markdown)
	switch spec.Format {
	case "docx":
		return renderDOCX(doc)
	case "odt":
		return renderODT(doc)
	case "pdf":
		return renderPDF(doc)
	default:
		return nil, fmt.Errorf("unsupported export format: %q", spec.Format)
	}
}

// ExportNote exports a Markdown note to DOCX, PDF, or LibreOffice ODT.
func (s *WorkspaceService) ExportNote(req ExportRequest) (ExportResult, error) {
	spec, err := resolveExportFormat(req.Format)
	if err != nil {
		return ExportResult{}, err
	}

	fullSourcePath, _, _, _, err := s.resolvePath(req.SourcePath)
	if err != nil {
		return ExportResult{}, err
	}

	markdown := req.Content
	if !req.HasContent && markdown == "" {
		raw, rerr := os.ReadFile(fullSourcePath)
		if rerr != nil {
			return ExportResult{}, rerr
		}
		markdown = string(raw)
	}

	sourceDir := filepath.Dir(fullSourcePath)
	stem := noteFileStem(fullSourcePath)
	defaultFilename := stem + spec.Extension
	title := extractTitle(markdown, filepath.Base(fullSourcePath))

	destMode := strings.ToLower(strings.TrimSpace(req.Destination))
	if destMode == "" {
		destMode = "dialog"
	}

	var outPath string
	var confirmedSnap *fileSnapshot
	allowOverwrite := false
	switch destMode {
	case "current":
		var uerr error
		outPath, uerr = uniqueExportPath(sourceDir, stem, spec.Extension, fullSourcePath)
		if uerr != nil {
			return ExportResult{}, uerr
		}
	case "dialog":
		if token := strings.TrimSpace(req.ConfirmToken); token != "" {
			pendingPath, snap, stale, ok := s.consumePendingExport(token, fullSourcePath, spec.Format)
			if !ok {
				return ExportResult{}, errors.New("export confirmation expired; please choose a destination again")
			}
			if stale {
				return s.pendingOverwriteResult(fullSourcePath, spec.Format, pendingPath)
			}
			outPath = pendingPath
			confirmedSnap = snap
			allowOverwrite = true
		} else {
			s.mu.RLock()
			app := s.app
			loc := getLocaleStrings(s.locale)
			s.mu.RUnlock()
			if app == nil {
				return ExportResult{}, errors.New("[ERR_APP_NOT_READY]: application not initialized")
			}
			selected, derr := app.Dialog.SaveFile().
				SetMessage(loc.exportAsPrefix + spec.Label).
				SetDirectory(sourceDir).
				SetFilename(defaultFilename).
				AddFilter(spec.FilterName, spec.FilterPattern).
				CanCreateDirectories(true).
				PromptForSingleSelection()
			if derr != nil {
				if isDialogCancelled(derr) {
					return ExportResult{Cancelled: true, Format: spec.Format}, nil
				}
				return ExportResult{}, derr
			}
			if strings.TrimSpace(selected) == "" {
				return ExportResult{Cancelled: true, Format: spec.Format}, nil
			}
			finalPath, needsConfirm, rerr := resolveDialogOutputPath(selected, spec.Extension)
			if rerr != nil {
				return ExportResult{}, rerr
			}
			if isSameFilePath(fullSourcePath, finalPath) {
				return ExportResult{}, errors.New("cannot overwrite the source note; choose a different export location or filename")
			}
			if needsConfirm {
				return s.pendingOverwriteResult(fullSourcePath, spec.Format, finalPath)
			}
			outPath = finalPath
			allowOverwrite = false
		}
	default:
		return ExportResult{}, fmt.Errorf("unsupported export destination: %q", req.Destination)
	}

	if isSameFilePath(fullSourcePath, outPath) {
		return ExportResult{}, errors.New("cannot overwrite the source note; choose a different export location or filename")
	}

	data, err := renderExportBytes(title, markdown, spec.Format)
	if err != nil {
		return ExportResult{}, err
	}

	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		return ExportResult{}, err
	}
	if allowOverwrite {
		if err := writeFileAtomicallyIfUnchanged(outPath, data, confirmedSnap); err != nil {
			if errors.Is(err, errDestinationChanged) {
				return s.pendingOverwriteResult(fullSourcePath, spec.Format, outPath)
			}
			return ExportResult{}, err
		}
	} else {
		if err := writeFileExclusive(outPath, data); err != nil {
			// If another process created a Save As destination between selection
			// and write, prompt for explicit confirmation instead of overwriting.
			if destMode == "dialog" && errors.Is(err, os.ErrExist) {
				return s.pendingOverwriteResult(fullSourcePath, spec.Format, outPath)
			}
			return ExportResult{}, err
		}
	}

	canonOut, err := canonicalPath(outPath)
	if err != nil {
		canonOut = filepath.ToSlash(outPath)
	}

	if req.OpenAfter {
		s.mu.RLock()
		app := s.app
		s.mu.RUnlock()
		if app != nil {
			_ = app.Browser.OpenFile(outPath)
		}
	}

	return ExportResult{
		OutputPath: canonOut,
		Format:     spec.Format,
	}, nil
}

var errDestinationChanged = errors.New("destination file changed after confirmation")

type fileSnapshot struct {
	info    os.FileInfo
	hasHash bool
	sha256  [32]byte
}

// captureFileSnapshot opens path and calls f.Stat() on the open handle so
// Windows populates the volume+file-index identity immediately (os.Lstat defers
// that lookup until os.SameFile, which misses replacements with matching
// size/mtime), hashes the contents on the same handle, and then verifies that
// path still identifies that exact handle after reading.
func captureFileSnapshot(path string) (*fileSnapshot, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()

	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	snap := &fileSnapshot{info: info}
	if info.Mode().IsRegular() {
		h := sha256.New()
		if _, err := io.Copy(h, f); err != nil {
			return nil, err
		}
		copy(snap.sha256[:], h.Sum(nil))
		snap.hasHash = true
	}

	// Re-verify pathname identity after hashing so a replacement that occurred
	// while reading the old open handle is detected immediately.
	afterFile, err := os.Open(path)
	if err != nil {
		return nil, errDestinationChanged
	}
	afterInfo, statErr := afterFile.Stat()
	_ = afterFile.Close()
	if statErr != nil ||
		!os.SameFile(info, afterInfo) ||
		afterInfo.Size() != info.Size() ||
		!afterInfo.ModTime().Equal(info.ModTime()) {
		return nil, errDestinationChanged
	}

	return snap, nil
}

type snapshotCheck int

const (
	snapshotMatched snapshotCheck = iota
	snapshotDisappeared
	snapshotChanged
)

func (s *fileSnapshot) checkCurrent(path string) snapshotCheck {
	if s == nil || s.info == nil {
		return snapshotChanged
	}
	cur, err := captureFileSnapshot(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return snapshotDisappeared
		}
		return snapshotChanged
	}
	if !os.SameFile(s.info, cur.info) {
		return snapshotChanged
	}
	if cur.info.Size() != s.info.Size() || !cur.info.ModTime().Equal(s.info.ModTime()) {
		return snapshotChanged
	}
	if s.hasHash && cur.hasHash && s.sha256 != cur.sha256 {
		return snapshotChanged
	}
	return snapshotMatched
}

func (s *fileSnapshot) matchesCurrent(path string) bool {
	return s.checkCurrent(path) == snapshotMatched
}

func writeFileAtomicallyIfUnchanged(targetPath string, data []byte, expected *fileSnapshot) error {
	if expected == nil || expected.info == nil {
		return errDestinationChanged
	}
	// If the previously confirmed file disappeared, switch to an exclusive
	// create (O_CREATE|O_EXCL) so a newly created file cannot be overwritten.
	if expected.checkCurrent(targetPath) == snapshotDisappeared {
		if err := writeFileExclusive(targetPath, data); err != nil {
			if errors.Is(err, os.ErrExist) {
				return errDestinationChanged
			}
			return err
		}
		return nil
	}

	dir := filepath.Dir(targetPath)
	tmp, err := os.CreateTemp(dir, ".bergamot-export-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()

	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	// Revalidate destination identity immediately before committing the rename
	// so a concurrent update during rendering is never silently overwritten.
	switch expected.checkCurrent(targetPath) {
	case snapshotMatched:
		if err := os.Rename(tmpName, targetPath); err != nil {
			return err
		}
		cleanup = false
		return nil
	case snapshotDisappeared:
		// Destination vanished during rendering; create exclusively instead of
		// blindly renaming over any file that may appear next.
		if err := writeFileExclusive(targetPath, data); err != nil {
			if errors.Is(err, os.ErrExist) {
				return errDestinationChanged
			}
			return err
		}
		return nil
	default:
		return errDestinationChanged
	}
}

type pendingExportConfirmation struct {
	token      string
	sourcePath string
	format     string
	outPath    string
	snapshot   *fileSnapshot
}

func (s *WorkspaceService) storePendingExport(sourcePath, format, outPath string) (string, error) {
	snap, err := captureFileSnapshot(outPath)
	if err != nil {
		return "", err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pendingExportSeq++
	tok := fmt.Sprintf("exp-%d", s.pendingExportSeq)
	s.pendingExport = &pendingExportConfirmation{
		token:      tok,
		sourcePath: sourcePath,
		format:     format,
		outPath:    outPath,
		snapshot:   snap,
	}
	return tok, nil
}

// consumePendingExport validates and consumes a one-time overwrite token.
// It returns stale=true if the file at outPath was replaced or modified after
// the confirmation prompt was issued, so the caller can request fresh approval.
func (s *WorkspaceService) consumePendingExport(token, sourcePath, format string) (outPath string, snap *fileSnapshot, stale bool, ok bool) {
	s.mu.Lock()
	p := s.pendingExport
	if p == nil || p.token != token || p.format != format || !isSameFilePath(p.sourcePath, sourcePath) {
		s.mu.Unlock()
		return "", nil, false, false
	}
	s.pendingExport = nil
	s.mu.Unlock()

	if p.snapshot == nil {
		return p.outPath, nil, true, true
	}
	if p.snapshot.checkCurrent(p.outPath) == snapshotChanged {
		return p.outPath, nil, true, true
	}
	return p.outPath, p.snapshot, false, true
}

func (s *WorkspaceService) pendingOverwriteResult(sourcePath, format, targetPath string) (ExportResult, error) {
	tok, err := s.storePendingExport(sourcePath, format, targetPath)
	if err != nil {
		return ExportResult{}, err
	}
	canonPending, cerr := canonicalPath(targetPath)
	if cerr != nil {
		canonPending = filepath.ToSlash(targetPath)
	}
	return ExportResult{
		OutputPath:            canonPending,
		NeedsOverwriteConfirm: true,
		ConfirmToken:          tok,
		Format:                format,
	}, nil
}

// resolveDialogOutputPath appends ext if the OS picker returned a filename
// without it. Because Wails SaveFile returns only a path string (without
// indicating whether the user confirmed replacing a concurrently created file),
// any existing destination requires explicit confirmation via ConfirmToken, and
// new destinations are always written exclusively (O_CREATE|O_EXCL).
func resolveDialogOutputPath(selected, ext string) (finalPath string, needsConfirm bool, err error) {
	finalPath = ensureExtension(selected, ext)
	_, statErr := os.Lstat(finalPath)
	if statErr == nil {
		return finalPath, true, nil
	}
	if !errors.Is(statErr, os.ErrNotExist) {
		return "", false, statErr
	}
	return finalPath, false, nil
}

func resolveRealPath(p string) string {
	cleaned := filepath.Clean(p)
	if realPath, err := filepath.EvalSymlinks(cleaned); err == nil {
		return realPath
	}
	dir := filepath.Dir(cleaned)
	if realDir, err := filepath.EvalSymlinks(dir); err == nil {
		return filepath.Join(realDir, filepath.Base(cleaned))
	}
	return cleaned
}

func isSameFilePath(a, b string) bool {
	ca, errA := canonicalPath(a)
	cb, errB := canonicalPath(b)
	if errA == nil && errB == nil && samePath(ca, cb) {
		return true
	}
	if samePath(filepath.ToSlash(filepath.Clean(a)), filepath.ToSlash(filepath.Clean(b))) {
		return true
	}

	// Compare OS filesystem identity (handles symlinks, Windows directory junctions, and hardlinks).
	infoA, statErrA := os.Stat(a)
	infoB, statErrB := os.Stat(b)
	if statErrA == nil && statErrB == nil && os.SameFile(infoA, infoB) {
		return true
	}

	// Also compare resolved real paths in case one side does not exist yet or traverses a junction.
	realA := resolveRealPath(a)
	realB := resolveRealPath(b)
	if cra, errRA := canonicalPath(realA); errRA == nil {
		if crb, errRB := canonicalPath(realB); errRB == nil && samePath(cra, crb) {
			return true
		}
	}
	return samePath(filepath.ToSlash(realA), filepath.ToSlash(realB))
}

// uniqueExportPath chooses a non-existing path in dir for stem+ext (never
// colliding with existing files or the source note itself).
func uniqueExportPath(dir, stem, ext, sourcePath string) (string, error) {
	const maxAttempts = 1000
	for i := 0; i < maxAttempts; i++ {
		var name string
		if i == 0 {
			name = stem + ext
		} else {
			name = fmt.Sprintf("%s (%d)%s", stem, i, ext)
		}
		candidate := filepath.Join(dir, name)
		if isSameFilePath(sourcePath, candidate) {
			continue
		}
		if _, err := os.Lstat(candidate); errors.Is(err, os.ErrNotExist) {
			return candidate, nil
		}
	}
	return "", errors.New("could not find an available filename in the current folder")
}

// writeFileExclusive creates a brand-new file with O_CREATE|O_EXCL so a
// concurrent process cannot cause a silent overwrite in current-folder mode.
func writeFileExclusive(targetPath string, data []byte) error {
	f, err := os.OpenFile(targetPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(targetPath)
		return err
	}
	return f.Close()
}
