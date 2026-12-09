package main

import (
	"archive/zip"
	"bytes"
	"compress/zlib"
	"encoding/xml"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

const sampleExportMarkdown = `---
title: Bergamot Export Spec
author: Jane Doe
---

# Main Heading

A paragraph with **bold**, *italic*, ***both***, ~~struck~~, ` + "`inline code`" + `, and a [Bergamot link](https://example.com/bergamot).

## Lists & Tasks

- Bullet one
- Bullet two
  - Nested bullet

1. First step
2. Second step

- [x] Completed task
- [ ] Pending task

> A thoughtful blockquote with **emphasis**.

---

` + "```go" + `
package main

func main() {
	println("hello <world> & friends")
}
` + "```" + `

| Column A | Centered | Right |
| :--- | :---: | ---: |
| Alpha | **Beta** | 42 |
| Café — naïve | ` + "`code`" + ` | 100€ |
`

func TestParseMarkdownForExport(t *testing.T) {
	doc := parseMarkdownForExport("Fallback", sampleExportMarkdown)
	if doc.Title != "Bergamot Export Spec" {
		t.Fatalf("expected frontmatter title, got %q", doc.Title)
	}
	if doc.Author != "Jane Doe" {
		t.Fatalf("expected frontmatter author, got %q", doc.Author)
	}

	var kinds []blockKind
	for _, b := range doc.Blocks {
		kinds = append(kinds, b.Kind)
	}
	wantKinds := []blockKind{
		blockHeading,
		blockParagraph,
		blockHeading,
		blockList,
		blockList,
		blockList,
		blockBlockquote,
		blockHorizontalRule,
		blockCodeBlock,
		blockTable,
	}
	if len(kinds) != len(wantKinds) {
		t.Fatalf("unexpected block count: got %d (%v), want %d (%v)", len(kinds), kinds, len(wantKinds), wantKinds)
	}
	for i := range wantKinds {
		if kinds[i] != wantKinds[i] {
			t.Errorf("block[%d]: got kind %v, want %v", i, kinds[i], wantKinds[i])
		}
	}

	tbl := doc.Blocks[len(doc.Blocks)-1].Table
	if tbl == nil || len(tbl.Headers) != 3 || len(tbl.Rows) != 2 {
		t.Fatalf("expected 3-column 2-row table, got %+v", tbl)
	}
	if tbl.Alignments[0] != alignLeft || tbl.Alignments[1] != alignCenter || tbl.Alignments[2] != alignRight {
		t.Errorf("unexpected table alignments: %+v", tbl.Alignments)
	}
}

func validateXMLWellFormed(t *testing.T, name string, data []byte) {
	t.Helper()
	dec := xml.NewDecoder(bytes.NewReader(data))
	for {
		_, err := dec.Token()
		if err == io.EOF {
			return
		}
		if err != nil {
			t.Fatalf("%s is not well-formed XML: %v\n%s", name, err, string(data))
		}
	}
}

func TestRenderDOCX(t *testing.T) {
	data, err := renderExportBytes("Fallback", sampleExportMarkdown, "docx")
	if err != nil {
		t.Fatalf("renderDOCX failed: %v", err)
	}

	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatalf("DOCX is not a valid zip: %v", err)
	}

	entries := make(map[string][]byte)
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("open zip entry %s: %v", f.Name, err)
		}
		raw, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatalf("read zip entry %s: %v", f.Name, err)
		}
		entries[f.Name] = raw
		validateXMLWellFormed(t, f.Name, raw)
	}

	required := []string{
		"[Content_Types].xml",
		"_rels/.rels",
		"docProps/core.xml",
		"word/_rels/document.xml.rels",
		"word/styles.xml",
		"word/numbering.xml",
		"word/document.xml",
	}
	for _, name := range required {
		if _, ok := entries[name]; !ok {
			t.Errorf("missing required DOCX part %s", name)
		}
	}

	docXML := string(entries["word/document.xml"])
	for _, snippet := range []string{
		"Heading1",
		"Main Heading",
		"<w:hyperlink",
		"<w:tbl>",
		"Bergamot link",
		"hello &lt;world&gt; &amp; friends",
	} {
		if !strings.Contains(docXML, snippet) {
			t.Errorf("DOCX document.xml missing expected snippet %q", snippet)
		}
	}
	if !strings.Contains(string(entries["word/_rels/document.xml.rels"]), "https://example.com/bergamot") {
		t.Errorf("DOCX document.xml.rels missing hyperlink target")
	}
}

func TestRenderODT(t *testing.T) {
	data, err := renderExportBytes("Fallback", sampleExportMarkdown, "odt")
	if err != nil {
		t.Fatalf("renderODT failed: %v", err)
	}

	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatalf("ODT is not a valid zip: %v", err)
	}
	if len(zr.File) == 0 {
		t.Fatal("ODT archive is empty")
	}

	// ODF spec: mimetype must be the first entry and stored uncompressed.
	first := zr.File[0]
	if first.Name != "mimetype" {
		t.Fatalf("ODT first zip entry must be mimetype, got %q", first.Name)
	}
	if first.Method != zip.Store {
		t.Fatalf("ODT mimetype must use zip.Store (uncompressed), got method %d", first.Method)
	}

	entries := make(map[string][]byte)
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("open zip entry %s: %v", f.Name, err)
		}
		raw, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatalf("read zip entry %s: %v", f.Name, err)
		}
		entries[f.Name] = raw
		if strings.HasSuffix(f.Name, ".xml") {
			validateXMLWellFormed(t, f.Name, raw)
		}
	}

	if string(entries["mimetype"]) != odtMIMEType {
		t.Fatalf("unexpected ODT mimetype %q", string(entries["mimetype"]))
	}
	for _, name := range []string{"META-INF/manifest.xml", "meta.xml", "styles.xml", "content.xml"} {
		if _, ok := entries[name]; !ok {
			t.Errorf("missing required ODT part %s", name)
		}
	}

	contentXML := string(entries["content.xml"])
	for _, snippet := range []string{
		`text:style-name="Heading_1"`,
		"Main Heading",
		`xlink:href="https://example.com/bergamot"`,
		"<table:table",
		"hello &lt;world&gt; &amp; friends",
	} {
		if !strings.Contains(contentXML, snippet) {
			t.Errorf("ODT content.xml missing expected snippet %q", snippet)
		}
	}
}

func TestRenderPDF(t *testing.T) {
	data, err := renderExportBytes("Fallback", sampleExportMarkdown, "pdf")
	if err != nil {
		t.Fatalf("renderPDF failed: %v", err)
	}
	if !bytes.HasPrefix(data, []byte("%PDF-1.4\n")) {
		t.Fatalf("PDF missing %%PDF-1.4 header")
	}
	if !bytes.HasSuffix(bytes.TrimSpace(data), []byte("%%EOF")) {
		t.Fatalf("PDF missing %%%%EOF trailer")
	}
	text := string(data)
	for _, token := range []string{"/Type /Catalog", "/Type /Pages", "/Type /Page", "/Subtype /Link", "https://example.com/bergamot", "xref", "trailer"} {
		if !strings.Contains(text, token) {
			t.Errorf("PDF output missing expected token %q", token)
		}
	}
}

func TestRenderPDFMultiPage(t *testing.T) {
	var longDoc strings.Builder
	longDoc.WriteString("# Long Document\n\n")
	for i := 0; i < 80; i++ {
		longDoc.WriteString("This is a moderately long paragraph intended to force automatic pagination across multiple PDF pages cleanly.\n\n")
	}
	data, err := renderExportBytes("Long Document", longDoc.String(), "pdf")
	if err != nil {
		t.Fatalf("renderPDF multi-page failed: %v", err)
	}
	m := regexp.MustCompile(`/Count (\d+)`).FindSubmatch(data)
	if m == nil {
		t.Fatalf("expected /Count entry in PDF Pages dictionary")
	}
	pageCount, err := strconv.Atoi(string(m[1]))
	if err != nil || pageCount < 2 {
		t.Errorf("expected multi-page PDF (/Count >= 2), got %q", string(m[1]))
	}
}

func TestWorkspaceServiceExportNote(t *testing.T) {
	tmp := t.TempDir()
	notePath := filepath.Join(tmp, "report.md")
	if err := os.WriteFile(notePath, []byte(sampleExportMarkdown), 0o644); err != nil {
		t.Fatalf("write note: %v", err)
	}

	svc := newTestWorkspaceService(tmp)
	canonNote, err := canonicalPath(notePath)
	if err != nil {
		t.Fatalf("canonicalPath: %v", err)
	}

	for _, tc := range []struct {
		format string
		ext    string
		magic  []byte
	}{
		{"docx", ".docx", []byte("PK\x03\x04")},
		{"odt", ".odt", []byte("PK\x03\x04")},
		{"pdf", ".pdf", []byte("%PDF-1.4")},
	} {
		res, err := svc.ExportNote(ExportRequest{
			SourcePath:  canonNote,
			Content:     sampleExportMarkdown,
			Format:      tc.format,
			Destination: "current",
			OpenAfter:   false,
		})
		if err != nil {
			t.Fatalf("ExportNote(%s) failed: %v", tc.format, err)
		}
		if res.Cancelled {
			t.Fatalf("ExportNote(%s) unexpectedly cancelled", tc.format)
		}
		if res.Format != tc.format {
			t.Errorf("ExportNote(%s) returned format %q", tc.format, res.Format)
		}
		expectedFile := filepath.Join(tmp, "report"+tc.ext)
		raw, err := os.ReadFile(expectedFile)
		if err != nil {
			t.Fatalf("exported file %s not readable: %v", expectedFile, err)
		}
		if !bytes.HasPrefix(raw, tc.magic) {
			t.Errorf("exported %s file missing expected magic header", tc.format)
		}
	}

	// Reject unsupported format
	if _, err := svc.ExportNote(ExportRequest{
		SourcePath:  canonNote,
		Format:      "exe",
		Destination: "current",
	}); err == nil {
		t.Errorf("expected error for unsupported format")
	}

	// Reject unauthorized source path outside workspaces
	outside := filepath.Join(t.TempDir(), "secret.md")
	_ = os.WriteFile(outside, []byte("# Secret"), 0o644)
	if _, err := svc.ExportNote(ExportRequest{
		SourcePath:  outside,
		Format:      "pdf",
		Destination: "current",
	}); err == nil {
		t.Errorf("expected error for unauthorized source path")
	}
}

func TestStripClosingHeadingHashes(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"C#", "C#"},
		{"F# and C++", "F# and C++"},
		{"Title ###", "Title"},
		{"Title #   ", "Title"},
		{"Title\t##", "Title"},
		{"###", ""},
		{"C# ###", "C#"},
	}
	for _, tc := range cases {
		doc := parseMarkdownForExport("Fallback", "## "+tc.in)
		if len(doc.Blocks) != 1 || doc.Blocks[0].Kind != blockHeading {
			t.Fatalf("input %q: expected 1 heading block, got %+v", tc.in, doc.Blocks)
		}
		var got strings.Builder
		for _, r := range doc.Blocks[0].Runs {
			got.WriteString(r.Text)
		}
		if got.String() != tc.want {
			t.Errorf("heading %q: got %q, want %q", tc.in, got.String(), tc.want)
		}
	}
}

func TestExportCurrentFolderDoesNotOverwriteExistingOrSource(t *testing.T) {
	tmp := t.TempDir()
	notePath := filepath.Join(tmp, "report.md")
	if err := os.WriteFile(notePath, []byte("# First"), 0o644); err != nil {
		t.Fatalf("write note: %v", err)
	}
	existingPDF := filepath.Join(tmp, "report.pdf")
	sentinel := []byte("PRE-EXISTING-PDF-DO-NOT-OVERWRITE")
	if err := os.WriteFile(existingPDF, sentinel, 0o644); err != nil {
		t.Fatalf("write existing pdf: %v", err)
	}

	svc := newTestWorkspaceService(tmp)
	canonNote, _ := canonicalPath(notePath)

	res, err := svc.ExportNote(ExportRequest{
		SourcePath:  canonNote,
		Content:     "# First",
		HasContent:  true,
		Format:      "pdf",
		Destination: "current",
	})
	if err != nil {
		t.Fatalf("ExportNote failed: %v", err)
	}
	if !strings.HasSuffix(res.OutputPath, "report (1).pdf") {
		t.Fatalf("expected unique filename report (1).pdf, got %q", res.OutputPath)
	}
	stillThere, err := os.ReadFile(existingPDF)
	if err != nil || !bytes.Equal(stillThere, sentinel) {
		t.Fatalf("existing report.pdf was overwritten!")
	}

	// Standalone text note already named report.pdf must not overwrite itself
	standalonePDF := filepath.Join(tmp, "standalone.pdf")
	origNote := []byte("# Standalone text note")
	if err := os.WriteFile(standalonePDF, origNote, 0o644); err != nil {
		t.Fatalf("write standalone note: %v", err)
	}
	canonStandalone, err := svc.OpenStandaloneFile(standalonePDF)
	if err != nil {
		t.Fatalf("OpenStandaloneFile: %v", err)
	}
	res2, err := svc.ExportNote(ExportRequest{
		SourcePath:  canonStandalone,
		Content:     string(origNote),
		HasContent:  true,
		Format:      "pdf",
		Destination: "current",
	})
	if err != nil {
		t.Fatalf("ExportNote on standalone.pdf failed: %v", err)
	}
	if !strings.HasSuffix(res2.OutputPath, "standalone (1).pdf") {
		t.Fatalf("expected standalone (1).pdf, got %q", res2.OutputPath)
	}
	afterNote, _ := os.ReadFile(standalonePDF)
	if !bytes.Equal(afterNote, origNote) {
		t.Fatalf("standalone.pdf source file was overwritten!")
	}
}

func TestExportClearedNoteDoesNotReloadDiskContent(t *testing.T) {
	tmp := t.TempDir()
	notePath := filepath.Join(tmp, "cleared.md")
	if err := os.WriteFile(notePath, []byte("# Stale Disk Content"), 0o644); err != nil {
		t.Fatalf("write note: %v", err)
	}

	svc := newTestWorkspaceService(tmp)
	canonNote, _ := canonicalPath(notePath)

	res, err := svc.ExportNote(ExportRequest{
		SourcePath:  canonNote,
		Content:     "",
		HasContent:  true,
		Format:      "docx",
		Destination: "current",
	})
	if err != nil {
		t.Fatalf("ExportNote cleared docx failed: %v", err)
	}
	raw, err := os.ReadFile(osPath(res.OutputPath))
	if err != nil {
		t.Fatalf("read exported docx: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		t.Fatalf("open docx zip: %v", err)
	}
	for _, f := range zr.File {
		if f.Name == "word/document.xml" {
			rc, _ := f.Open()
			docBytes, _ := io.ReadAll(rc)
			_ = rc.Close()
			if strings.Contains(string(docBytes), "Stale Disk Content") {
				t.Fatalf("cleared note export leaked stale disk content into DOCX")
			}
		}
	}
}

func extractAllPDFStreams(t *testing.T, pdfData []byte) [][]byte {
	t.Helper()
	var streams [][]byte
	idx := 0
	for {
		pos := bytes.Index(pdfData[idx:], []byte("stream\n"))
		if pos < 0 {
			break
		}
		start := idx + pos + len("stream\n")
		endPos := bytes.Index(pdfData[start:], []byte("\nendstream"))
		if endPos < 0 {
			break
		}
		rawStream := pdfData[start : start+endPos]
		zr, err := zlib.NewReader(bytes.NewReader(rawStream))
		if err == nil {
			dec, derr := io.ReadAll(zr)
			_ = zr.Close()
			if derr == nil {
				streams = append(streams, dec)
			}
		}
		idx = start + endPos + len("\nendstream")
	}
	return streams
}

func TestRenderPDFUnicodePreservesCharacters(t *testing.T) {
	md := "# Łódź — 日本語 🚀\n\nPolish: Łódź, Japanese: 日本語, Emoji: 🚀\n"
	data, err := renderExportBytes("Łódź", md, "pdf")
	if err != nil {
		t.Fatalf("renderPDF unicode failed: %v", err)
	}
	text := string(data)
	for _, tok := range []string{"/Subtype /Type0", "/Subtype /CIDFontType2", "/Encoding /Identity-H", "/ToUnicode"} {
		if !strings.Contains(text, tok) {
			t.Errorf("PDF missing Unicode Type0 token %q", tok)
		}
	}

	// Inspect decompressed ToUnicode CMap and page content streams:
	// every target character must be preserved either in ToUnicode (when a host
	// font provides the glyph) or via PDF /ActualText (when no host font does).
	streams := extractAllPDFStreams(t, data)
	var allCMaps, allContent strings.Builder
	for _, s := range streams {
		if bytes.Contains(s, []byte("beginbfchar")) {
			allCMaps.Write(s)
		} else {
			allContent.Write(s)
		}
	}
	cmapStr := allCMaps.String()
	contentStr := allContent.String()
	// Polish Latin Extended is always covered by embedded Inter-Medium.ttf.
	for _, wantHex := range []string{"0141", "00F3", "017A"} {
		if !strings.Contains(cmapStr, "<"+wantHex+">") {
			t.Errorf("PDF ToUnicode CMap missing Polish Latin Extended mapping <%s>", wantHex)
		}
	}
	// Japanese and Emoji are preserved via ToUnicode (if host fonts exist) or /ActualText (otherwise).
	for _, wantHex := range []string{"65E5", "672C", "8A9E", "D83DDE80"} {
		inCMap := strings.Contains(cmapStr, "<"+wantHex+">")
		inActualText := strings.Contains(contentStr, "/ActualText <FEFF"+wantHex+">")
		if !inCMap && !inActualText {
			t.Errorf("PDF preserves neither ToUnicode <%s> nor /ActualText <FEFF%s>", wantHex, wantHex)
		}
	}
}

func TestRenderPDFSplitsOversizedTableRowAcrossPages(t *testing.T) {
	var cell strings.Builder
	for i := 0; i < 400; i++ {
		cell.WriteString("LongWord ")
	}
	md := "| Key | Details |\n| --- | --- |\n| GiantRow | " + cell.String() + "|\n"
	data, err := renderExportBytes("Tall Table", md, "pdf")
	if err != nil {
		t.Fatalf("renderPDF tall table failed: %v", err)
	}

	m := regexp.MustCompile(`/Count (\d+)`).FindSubmatch(data)
	if m == nil {
		t.Fatalf("missing /Count in PDF")
	}
	pageCount, _ := strconv.Atoi(string(m[1]))
	if pageCount < 2 {
		t.Fatalf("expected oversized table row to span >= 2 pages, got %d", pageCount)
	}

	// Verify no table cell rectangle or body text baseline falls below the bottom margin.
	reRect := regexp.MustCompile(`([0-9.-]+)\s+([0-9.-]+)\s+([0-9.-]+)\s+([0-9.-]+)\s+re`)
	for _, s := range extractAllPDFStreams(t, data) {
		if !bytes.Contains(s, []byte(" re ")) {
			continue
		}
		for _, rm := range reRect.FindAllSubmatch(s, -1) {
			y, err := strconv.ParseFloat(string(rm[2]), 64)
			if err != nil {
				continue
			}
			if y < pdfMarginBottom-1.0 {
				t.Errorf("table rectangle clipped below bottom margin: y=%.2f < %.2f", y, pdfMarginBottom)
			}
		}
	}
}

func TestResolveDialogOutputPathRequiresConfirmOnAppendedExt(t *testing.T) {
	tmp := t.TempDir()
	existing := filepath.Join(tmp, "report.txt.pdf")
	if err := os.WriteFile(existing, []byte("existing"), 0o644); err != nil {
		t.Fatalf("write existing: %v", err)
	}
	selected := filepath.Join(tmp, "report.txt")

	out, needsConfirm, err := resolveDialogOutputPath(selected, ".pdf")
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if !needsConfirm {
		t.Fatalf("expected needsConfirm=true when appended extension hits existing file")
	}
	if !isSameFilePath(out, existing) {
		t.Fatalf("expected finalPath %q, got %q", existing, out)
	}

	// Brand-new destination (not existing at picker time) does not require upfront confirm
	brandNew := filepath.Join(tmp, "brand-new.pdf")
	out, needsConfirm, err = resolveDialogOutputPath(brandNew, ".pdf")
	if err != nil || needsConfirm || !isSameFilePath(out, brandNew) {
		t.Fatalf("expected brand-new destination needsConfirm=false, got out=%q needsConfirm=%v err=%v", out, needsConfirm, err)
	}

	// Verify two-step confirm token authorizes writing once and cannot be replayed
	notePath := filepath.Join(tmp, "source.md")
	_ = os.WriteFile(notePath, []byte("# Source"), 0o644)
	svc := newTestWorkspaceService(tmp)
	canonNote, _ := canonicalPath(notePath)
	tok, err := svc.storePendingExport(notePath, "pdf", existing)
	if err != nil {
		t.Fatalf("storePendingExport: %v", err)
	}
	res, err := svc.ExportNote(ExportRequest{
		SourcePath:   canonNote,
		Content:      "# Confirmed",
		HasContent:   true,
		Format:       "pdf",
		Destination:  "dialog",
		ConfirmToken: tok,
	})
	if err != nil || res.Cancelled || res.NeedsOverwriteConfirm {
		t.Fatalf("expected confirmed export to succeed, got res=%+v err=%v", res, err)
	}
	if _, err := svc.ExportNote(ExportRequest{
		SourcePath:   canonNote,
		Content:      "# Replay",
		HasContent:   true,
		Format:       "pdf",
		Destination:  "dialog",
		ConfirmToken: tok,
	}); err == nil {
		t.Fatalf("expected replayed confirm token to be rejected")
	}

	// If the existing file is modified/replaced while the confirmation prompt is open,
	// clicking Replace must NOT overwrite the new file without a fresh confirmation.
	tokStale, err := svc.storePendingExport(notePath, "pdf", existing)
	if err != nil {
		t.Fatalf("storePendingExport stale: %v", err)
	}
	syncedContent := []byte("SYNCED-BY-ANOTHER-PROCESS-NEW-VERSION")
	if err := os.WriteFile(existing, syncedContent, 0o644); err != nil {
		t.Fatalf("simulate external modification: %v", err)
	}
	resStale, err := svc.ExportNote(ExportRequest{
		SourcePath:   canonNote,
		Content:      "# Should Wait For Fresh Confirm",
		HasContent:   true,
		Format:       "pdf",
		Destination:  "dialog",
		ConfirmToken: tokStale,
	})
	if err != nil {
		t.Fatalf("stale confirm returned unexpected error: %v", err)
	}
	if !resStale.NeedsOverwriteConfirm || resStale.ConfirmToken == "" || resStale.ConfirmToken == tokStale {
		t.Fatalf("expected fresh overwrite confirmation after external modification, got %+v", resStale)
	}
	afterStale, _ := os.ReadFile(existing)
	if !bytes.Equal(afterStale, syncedContent) {
		t.Fatalf("external file was overwritten despite stale confirmation token!")
	}

	// Confirming with the fresh token now succeeds
	resFresh, err := svc.ExportNote(ExportRequest{
		SourcePath:   canonNote,
		Content:      "# Freshly Confirmed",
		HasContent:   true,
		Format:       "pdf",
		Destination:  "dialog",
		ConfirmToken: resStale.ConfirmToken,
	})
	if err != nil || resFresh.Cancelled || resFresh.NeedsOverwriteConfirm {
		t.Fatalf("expected fresh confirmed export to succeed, got res=%+v err=%v", resFresh, err)
	}

	// Replacing a file with a DIFFERENT file that has the EXACT same size and ModTime
	// must still be detected by open-handle file identity & content hash before rename.
	fixedTime := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	sameSizeA := filepath.Join(tmp, "same-size.pdf")
	if err := os.WriteFile(sameSizeA, []byte("AAAA"), 0o644); err != nil {
		t.Fatalf("write A: %v", err)
	}
	_ = os.Chtimes(sameSizeA, fixedTime, fixedTime)
	snapA, err := captureFileSnapshot(sameSizeA)
	if err != nil {
		t.Fatalf("captureFileSnapshot: %v", err)
	}
	otherFile := filepath.Join(tmp, "other-same-size.pdf")
	if err := os.WriteFile(otherFile, []byte("BBBB"), 0o644); err != nil {
		t.Fatalf("write B: %v", err)
	}
	_ = os.Chtimes(otherFile, fixedTime, fixedTime)
	if err := os.Rename(otherFile, sameSizeA); err != nil {
		t.Fatalf("replace with B: %v", err)
	}
	if snapA.matchesCurrent(sameSizeA) {
		t.Fatalf("snapshot missed replacement by different file with identical size and mtime")
	}
	if err := writeFileAtomicallyIfUnchanged(sameSizeA, []byte("OVERWRITE"), snapA); err != errDestinationChanged {
		t.Fatalf("expected errDestinationChanged before rename, got %v", err)
	}
	preserved, _ := os.ReadFile(sameSizeA)
	if string(preserved) != "BBBB" {
		t.Fatalf("destination was modified despite errDestinationChanged: got %q", string(preserved))
	}

	// Snapshot failure (non-existent path) must return an error, never a nil-snapshot token
	if _, err := svc.storePendingExport(notePath, "pdf", filepath.Join(tmp, "missing.pdf")); err == nil {
		t.Fatalf("expected storePendingExport to propagate snapshot error")
	}
	// Nil snapshot must never allow unchecked replacement
	if err := writeFileAtomicallyIfUnchanged(sameSizeA, []byte("UNCHECKED"), nil); err != errDestinationChanged {
		t.Fatalf("expected nil snapshot to return errDestinationChanged, got %v", err)
	}
	// If the confirmed file disappears before write, writeFileAtomicallyIfUnchanged creates it exclusively
	vanished := filepath.Join(tmp, "vanished.pdf")
	_ = os.WriteFile(vanished, []byte("OLD"), 0o644)
	snapVanished, err := captureFileSnapshot(vanished)
	if err != nil {
		t.Fatalf("captureFileSnapshot vanished: %v", err)
	}
	_ = os.Remove(vanished)
	if err := writeFileAtomicallyIfUnchanged(vanished, []byte("NEW"), snapVanished); err != nil {
		t.Fatalf("expected disappeared destination to succeed via exclusive create, got %v", err)
	}
	if got, _ := os.ReadFile(vanished); string(got) != "NEW" {
		t.Fatalf("expected NEW after exclusive create, got %q", string(got))
	}

	// Any existing destination (even with matching extension) requires explicit confirmation
	// because Wails SaveFile returns only a path string without overwrite-approval metadata.
	directPDF := filepath.Join(tmp, "already.pdf")
	_ = os.WriteFile(directPDF, []byte("existing"), 0o644)
	out, needsConfirm, err = resolveDialogOutputPath(directPDF, ".pdf")
	if err != nil || !needsConfirm || !isSameFilePath(out, directPDF) {
		t.Fatalf("expected existing target to require explicit confirmation: out=%q needsConfirm=%v err=%v", out, needsConfirm, err)
	}
}

func TestIsSameFilePathDetectsFilesystemAlias(t *testing.T) {
	base := t.TempDir()
	realDir := filepath.Join(base, "real")
	if err := os.MkdirAll(realDir, 0o755); err != nil {
		t.Fatalf("mkdir realDir: %v", err)
	}
	realFile := filepath.Join(realDir, "draft.pdf")
	if err := os.WriteFile(realFile, []byte("# Draft"), 0o644); err != nil {
		t.Fatalf("write realFile: %v", err)
	}

	aliasDir := filepath.Join(base, "alias")
	if err := os.Symlink(realDir, aliasDir); err != nil {
		t.Skipf("directory symlinks unavailable in this environment: %v", err)
	}
	aliasFile := filepath.Join(aliasDir, "draft.pdf")
	if !isSameFilePath(realFile, aliasFile) {
		t.Fatalf("expected isSameFilePath to detect filesystem identity across directory alias")
	}
}

func TestRenderPDFMissingGlyphUsesActualTextAndNoNotdefCollision(t *testing.T) {
	// Plane 15 Private Use Area runes (U+F0001, U+F0002) are guaranteed unmapped in standard fonts.
	doc := parseMarkdownForExport("Missing Glyphs", "Unmapped: \U000F0001 and \U000F0002")
	b := newPDFBuilder(doc)
	b.fonts.disableSysScan = true
	b.renderBlocks(doc.Blocks, pdfMarginLeft, pdfContentWidth, false)
	data, err := b.serialize()
	if err != nil {
		t.Fatalf("serialize failed: %v", err)
	}

	streams := extractAllPDFStreams(t, data)
	var allContent, allCMaps strings.Builder
	for _, s := range streams {
		if bytes.Contains(s, []byte("beginbfchar")) {
			allCMaps.Write(s)
		} else {
			allContent.Write(s)
		}
	}

	// GID 0 (.notdef) must never be mapped inside beginbfchar...endbfchar
	reBFChar := regexp.MustCompile(`(?s)beginbfchar(.*?)endbfchar`)
	for _, m := range reBFChar.FindAllStringSubmatch(allCMaps.String(), -1) {
		if strings.Contains(m[1], "<0000>") {
			t.Errorf("ToUnicode CMap bfchar must not map GID 0 (.notdef): %s", m[1])
		}
	}
	// Each missing rune must preserve its exact UTF-16BE Unicode text via /ActualText
	// U+F0001 -> DB80 DC01, U+F0002 -> DB80 DC02
	contentStr := allContent.String()
	for _, want := range []string{"/ActualText <FEFFDB80DC01>", "/ActualText <FEFFDB80DC02>"} {
		if !strings.Contains(contentStr, want) {
			t.Errorf("PDF content stream missing %s for unmapped rune", want)
		}
	}

	// Verify compact cmap range extractor and binary search coverage check
	ranges, err := extractTTFCmapRanges(embeddedInterTTF)
	if err != nil || len(ranges) == 0 {
		t.Fatalf("extractTTFCmapRanges(Inter) failed: %v", err)
	}
	entry := fontCoverageEntry{path: "embedded", ranges: ranges}
	if !entry.covers('A') || !entry.covers('Ł') {
		t.Errorf("expected Inter coverage index to cover 'A' and 'Ł'")
	}
	if entry.covers('\U000F0001') {
		t.Errorf("expected Inter coverage index not to cover U+F0001")
	}
}

func TestFrontmatterValidationPreservesOpeningMarkdownSection(t *testing.T) {
	mdWithHR := "---\n\n# Opening Section\n\nImportant opening paragraph.\n\n---\n\nSecond section.\n"
	doc := parseMarkdownForExport("Fallback", mdWithHR)
	if len(doc.Blocks) < 4 {
		t.Fatalf("expected opening section to be preserved, got only %d blocks: %+v", len(doc.Blocks), doc.Blocks)
	}
	if doc.Blocks[0].Kind != blockHorizontalRule || doc.Blocks[1].Kind != blockHeading {
		t.Fatalf("expected leading HR + heading, got %+v", doc.Blocks[:2])
	}

	// Markdown with "Status: Ready" followed by "- Ship this note" between "---" rules is NOT valid YAML
	mdFalseYAML := "---\nStatus: Ready\n- Ship this note\n---\n\nAfter.\n"
	docFalse := parseMarkdownForExport("Fallback", mdFalseYAML)
	if len(docFalse.Blocks) < 4 {
		t.Fatalf("expected invalid YAML-like Markdown to be preserved, got %d blocks: %+v", len(docFalse.Blocks), docFalse.Blocks)
	}

	// Malformed YAML values (unclosed flow, unclosed quote, unquoted ": " in scalar) must NOT be stripped
	for _, malformed := range []string{
		"---\nStatus: [Ready\n---\n\nAfter.\n",
		"---\nMeta: {a: 1\n---\n\nAfter.\n",
		"---\nTitle: \"unclosed\n---\n\nAfter.\n",
		"---\nStatus: Ready: Later\n---\n\nAfter.\n",
	} {
		docBad := parseMarkdownForExport("Fallback", malformed)
		if len(docBad.Blocks) < 3 {
			t.Fatalf("expected malformed frontmatter %q to be preserved as Markdown, got %d blocks", malformed, len(docBad.Blocks))
		}
	}

	// Valid YAML frontmatter with standalone # comment, inline # comments, flow sequence, and block list
	validFM := "---\n# Document metadata\ntitle: \"Public plan\" # internal comment\nauthor: Jane Doe # team lead\ntags: [alpha, beta]\nitems:\n  - one\n  - two\n---\n\n# Body Heading\n"
	doc2 := parseMarkdownForExport("Fallback", validFM)
	if doc2.Title != "Public plan" {
		t.Fatalf("expected parsed YAML title without inline comment, got %q", doc2.Title)
	}
	if doc2.Author != "Jane Doe" {
		t.Fatalf("expected parsed YAML author without inline comment, got %q", doc2.Author)
	}
	if len(doc2.Blocks) != 1 || doc2.Blocks[0].Kind != blockHeading {
		t.Fatalf("expected only body heading after valid YAML frontmatter, got %+v", doc2.Blocks)
	}

	// Multiline YAML block-scalar title and author (including trailing inline comments) must extract cleanly
	blockScalarFM := "---\ntitle: >- # display title\n  Quarterly\n  report\nauthor: | # primary author\n  Jane Doe\n---\n\n# Body\n"
	doc3 := parseMarkdownForExport("Fallback", blockScalarFM)
	if doc3.Title != "Quarterly report" {
		t.Fatalf("expected multiline block-scalar title %q, got %q", "Quarterly report", doc3.Title)
	}
	if doc3.Author != "Jane Doe" {
		t.Fatalf("expected multiline block-scalar author %q, got %q", "Jane Doe", doc3.Author)
	}

	// Indented "---" inside a literal block scalar must NOT terminate frontmatter early
	indentedDashFM := "---\ntitle: |\n  Part 1\n  ---\n  Part 2\nauthor: Jane Doe\n---\n\n# Body\n"
	doc4 := parseMarkdownForExport("Fallback", indentedDashFM)
	if doc4.Title != "Part 1 --- Part 2" {
		t.Fatalf("expected indented --- inside block scalar not to truncate title, got %q", doc4.Title)
	}
	if doc4.Author != "Jane Doe" {
		t.Fatalf("expected author after indented --- to remain in frontmatter, got %q", doc4.Author)
	}
	if len(doc4.Blocks) != 1 || doc4.Blocks[0].Kind != blockHeading {
		t.Fatalf("expected only # Body after frontmatter, got %+v", doc4.Blocks)
	}
}
