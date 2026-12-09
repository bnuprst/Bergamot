package main

import (
	"archive/zip"
	"bytes"
	"fmt"
	"strings"
	"time"
)

const odtMIMEType = "application/vnd.oasis.opendocument.text"

// renderODT converts an exportDocument into a valid OpenDocument Text (.odt)
// archive compatible with LibreOffice Writer, OpenOffice, and Microsoft Word.
func renderODT(doc exportDocument) ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)

	// Per ODF 1.2 specification, "mimetype" MUST be the first entry in the ZIP
	// archive and stored uncompressed (Store method) with no extra fields.
	mimeHeader := &zip.FileHeader{
		Name:   "mimetype",
		Method: zip.Store,
	}
	mw, err := zw.CreateHeader(mimeHeader)
	if err != nil {
		_ = zw.Close()
		return nil, fmt.Errorf("odt create mimetype: %w", err)
	}
	if _, err := mw.Write([]byte(odtMIMEType)); err != nil {
		_ = zw.Close()
		return nil, fmt.Errorf("odt write mimetype: %w", err)
	}

	files := []struct {
		name string
		body string
	}{
		{"META-INF/manifest.xml", odtManifestXML},
		{"meta.xml", buildODTMetaXML(doc)},
		{"styles.xml", odtStylesXML},
		{"content.xml", buildODTContentXML(doc)},
	}

	for _, f := range files {
		w, err := zw.Create(f.name)
		if err != nil {
			_ = zw.Close()
			return nil, fmt.Errorf("odt create %s: %w", f.name, err)
		}
		if _, err := w.Write([]byte(f.body)); err != nil {
			_ = zw.Close()
			return nil, fmt.Errorf("odt write %s: %w", f.name, err)
		}
	}

	if err := zw.Close(); err != nil {
		return nil, fmt.Errorf("odt finalize zip: %w", err)
	}
	return buf.Bytes(), nil
}

func buildODTMetaXML(doc exportDocument) string {
	now := time.Now().UTC().Format("2006-01-02T15:04:05Z")
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" office:version="1.2">
  <office:meta>
    <meta:generator>Bergamot</meta:generator>
    <dc:title>%s</dc:title>
    <dc:creator>%s</dc:creator>
    <meta:creation-date>%s</meta:creation-date>
    <dc:date>%s</dc:date>
  </office:meta>
</office:document-meta>`, xmlEscape(doc.Title), xmlEscape(doc.Author), now, now)
}

func buildODTContentXML(doc exportDocument) string {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" office:version="1.2">
  <office:font-face-decls>
    <style:font-face style:name="Liberation Sans" svg:font-family="'Liberation Sans', Arial, sans-serif" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"/>
    <style:font-face style:name="Liberation Mono" svg:font-family="'Liberation Mono', Consolas, monospace" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"/>
  </office:font-face-decls>
  <office:automatic-styles>
    <style:style style:name="T_B" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>
    <style:style style:name="T_I" style:family="text"><style:text-properties fo:font-style="italic"/></style:style>
    <style:style style:name="T_S" style:family="text"><style:text-properties style:text-line-through-style="solid"/></style:style>
    <style:style style:name="T_C" style:family="text"><style:text-properties style:font-name="Liberation Mono" fo:font-size="9.5pt" fo:background-color="#F1F5F9"/></style:style>
    <style:style style:name="T_BI" style:family="text"><style:text-properties fo:font-weight="bold" fo:font-style="italic"/></style:style>
    <style:style style:name="T_BS" style:family="text"><style:text-properties fo:font-weight="bold" style:text-line-through-style="solid"/></style:style>
    <style:style style:name="T_IS" style:family="text"><style:text-properties fo:font-style="italic" style:text-line-through-style="solid"/></style:style>
    <style:style style:name="T_BIS" style:family="text"><style:text-properties fo:font-weight="bold" fo:font-style="italic" style:text-line-through-style="solid"/></style:style>
    <style:style style:name="P_CellL" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:text-align="start" fo:margin-top="0cm" fo:margin-bottom="0cm"/></style:style>
    <style:style style:name="P_CellC" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:text-align="center" fo:margin-top="0cm" fo:margin-bottom="0cm"/></style:style>
    <style:style style:name="P_CellR" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:text-align="end" fo:margin-top="0cm" fo:margin-bottom="0cm"/></style:style>
    <style:style style:name="TblMain" style:family="table"><style:table-properties style:width="17cm" table:align="margins" fo:margin-top="0.2cm" fo:margin-bottom="0.3cm"/></style:style>
    <style:style style:name="TblCell" style:family="table-cell"><style:table-cell-properties fo:padding="0.14cm" fo:border="0.5pt solid #CBD5E1"/></style:style>
    <style:style style:name="TblHeadCell" style:family="table-cell"><style:table-cell-properties fo:padding="0.14cm" fo:border="0.5pt solid #CBD5E1" fo:background-color="#F1F5F9"/></style:style>
  </office:automatic-styles>
  <office:body>
    <office:text>
`)
	tableSeq := 0
	writeODTBlocks(&b, doc.Blocks, false, &tableSeq)
	b.WriteString(`    </office:text>
  </office:body>
</office:document-content>`)
	return b.String()
}

func writeODTBlocks(b *strings.Builder, blocks []exportBlock, inQuote bool, tableSeq *int) {
	for _, blk := range blocks {
		switch blk.Kind {
		case blockHeading:
			lvl := blk.Level
			if lvl < 1 {
				lvl = 1
			}
			if lvl > 6 {
				lvl = 6
			}
			fmt.Fprintf(b, `      <text:h text:style-name="Heading_%d" text:outline-level="%d">`, lvl, lvl)
			writeODTRuns(b, blk.Runs)
			b.WriteString("</text:h>\n")

		case blockParagraph:
			style := "Standard"
			if inQuote {
				style = "Quotations"
			}
			fmt.Fprintf(b, `      <text:p text:style-name="%s">`, style)
			writeODTRuns(b, blk.Runs)
			b.WriteString("</text:p>\n")

		case blockCodeBlock:
			lines := strings.Split(blk.Code, "\n")
			for _, line := range lines {
				b.WriteString(`      <text:p text:style-name="Preformatted_Text">`)
				writeODTTextPreservingSpaces(b, line)
				b.WriteString("</text:p>\n")
			}

		case blockBlockquote:
			writeODTBlocks(b, blk.Quote, true, tableSeq)

		case blockList:
			listStyle := "List_Bullet"
			if blk.Ordered {
				listStyle = "List_Number"
			}
			fmt.Fprintf(b, `      <text:list text:style-name="%s">`+"\n", listStyle)
			for _, item := range blk.Items {
				b.WriteString("        <text:list-item>\n")
				style := "Standard"
				if inQuote {
					style = "Quotations"
				}
				fmt.Fprintf(b, `          <text:p text:style-name="%s">`, style)
				if item.HasTask {
					if item.TaskDone {
						b.WriteString("☑ ")
					} else {
						b.WriteString("☐ ")
					}
				}
				writeODTRuns(b, item.Runs)
				b.WriteString("</text:p>\n        </text:list-item>\n")
			}
			b.WriteString("      </text:list>\n")

		case blockHorizontalRule:
			b.WriteString(`      <text:p text:style-name="Horizontal_Line"/>` + "\n")

		case blockTable:
			if blk.Table != nil {
				*tableSeq++
				writeODTTable(b, blk.Table, *tableSeq)
			}
		}
	}
}

func writeODTRuns(b *strings.Builder, runs []inlineRun) {
	for _, r := range runs {
		isLink := r.Link != "" && isSafeExternalURL(r.Link)
		if isLink {
			fmt.Fprintf(b, `<text:a xlink:type="simple" xlink:href="%s" text:style-name="Internet_Link">`, xmlEscape(r.Link))
		}
		style := odtRunStyle(r)
		if style != "" {
			fmt.Fprintf(b, `<text:span text:style-name="%s">`, style)
		}
		writeODTTextPreservingSpaces(b, r.Text)
		if style != "" {
			b.WriteString("</text:span>")
		}
		if isLink {
			b.WriteString("</text:a>")
		}
	}
}

func odtRunStyle(r inlineRun) string {
	if r.Code {
		return "T_C"
	}
	switch {
	case r.Bold && r.Italic && r.Strike:
		return "T_BIS"
	case r.Bold && r.Italic:
		return "T_BI"
	case r.Bold && r.Strike:
		return "T_BS"
	case r.Italic && r.Strike:
		return "T_IS"
	case r.Bold:
		return "T_B"
	case r.Italic:
		return "T_I"
	case r.Strike:
		return "T_S"
	default:
		return ""
	}
}

// writeODTTextPreservingSpaces escapes XML and encodes consecutive spaces/tabs
// using ODF <text:s/> and <text:tab/> elements so LibreOffice preserves indentation.
func writeODTTextPreservingSpaces(b *strings.Builder, s string) {
	i := 0
	for i < len(s) {
		if s[i] == '\t' {
			b.WriteString("<text:tab/>")
			i++
			continue
		}
		if s[i] == ' ' {
			j := i
			for j < len(s) && s[j] == ' ' {
				j++
			}
			count := j - i
			b.WriteByte(' ')
			if count > 1 {
				fmt.Fprintf(b, `<text:s text:c="%d"/>`, count-1)
			}
			i = j
			continue
		}
		j := i
		for j < len(s) && s[j] != ' ' && s[j] != '\t' {
			j++
		}
		b.WriteString(xmlEscape(s[i:j]))
		i = j
	}
}

func writeODTTable(b *strings.Builder, tbl *exportTable, seq int) {
	colCount := len(tbl.Headers)
	if colCount == 0 {
		return
	}
	fmt.Fprintf(b, `      <table:table table:name="Table%d" table:style-name="TblMain">`+"\n", seq)
	fmt.Fprintf(b, `        <table:table-column table:number-columns-repeated="%d"/>`+"\n", colCount)

	// Header row
	b.WriteString("        <table:table-header-rows>\n          <table:table-row>\n")
	for c := 0; c < colCount; c++ {
		align := alignLeft
		if c < len(tbl.Alignments) {
			align = tbl.Alignments[c]
		}
		fmt.Fprintf(b, `            <table:table-cell table:style-name="TblHeadCell" office:value-type="string"><text:p text:style-name="%s">`, odtCellParaStyle(align))
		boldHeader := make([]inlineRun, len(tbl.Headers[c]))
		for i, r := range tbl.Headers[c] {
			r.Bold = true
			boldHeader[i] = r
		}
		writeODTRuns(b, boldHeader)
		b.WriteString("</text:p></table:table-cell>\n")
	}
	b.WriteString("          </table:table-row>\n        </table:table-header-rows>\n")

	// Body rows
	for _, row := range tbl.Rows {
		b.WriteString("        <table:table-row>\n")
		for c := 0; c < colCount; c++ {
			align := alignLeft
			if c < len(tbl.Alignments) {
				align = tbl.Alignments[c]
			}
			fmt.Fprintf(b, `          <table:table-cell table:style-name="TblCell" office:value-type="string"><text:p text:style-name="%s">`, odtCellParaStyle(align))
			if c < len(row) {
				writeODTRuns(b, row[c])
			}
			b.WriteString("</text:p></table:table-cell>\n")
		}
		b.WriteString("        </table:table-row>\n")
	}

	b.WriteString("      </table:table>\n")
}

func odtCellParaStyle(a tableAlign) string {
	switch a {
	case alignCenter:
		return "P_CellC"
	case alignRight:
		return "P_CellR"
	default:
		return "P_CellL"
	}
}

const odtManifestXML = `<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">
  <manifest:file-entry manifest:full-path="/" manifest:version="1.2" manifest:media-type="application/vnd.oasis.opendocument.text"/>
  <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>
  <manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>
  <manifest:file-entry manifest:full-path="meta.xml" manifest:media-type="text/xml"/>
</manifest:manifest>`

const odtStylesXML = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" office:version="1.2">
  <office:font-face-decls>
    <style:font-face style:name="Liberation Sans" svg:font-family="'Liberation Sans', Arial, sans-serif"/>
    <style:font-face style:name="Liberation Mono" svg:font-family="'Liberation Mono', Consolas, monospace"/>
  </office:font-face-decls>
  <office:styles>
    <style:default-style style:family="paragraph">
      <style:paragraph-properties fo:line-height="135%" fo:margin-top="0cm" fo:margin-bottom="0.22cm"/>
      <style:text-properties style:font-name="Liberation Sans" fo:font-size="11pt" fo:color="#1E293B"/>
    </style:default-style>
    <style:style style:name="Standard" style:family="paragraph" style:class="text"/>
    <style:style style:name="Heading_1" style:display-name="Heading 1" style:family="paragraph" style:parent-style-name="Standard">
      <style:paragraph-properties fo:margin-top="0.55cm" fo:margin-bottom="0.22cm" fo:keep-with-next="always"/>
      <style:text-properties fo:font-size="20pt" fo:font-weight="bold" fo:color="#0F172A"/>
    </style:style>
    <style:style style:name="Heading_2" style:display-name="Heading 2" style:family="paragraph" style:parent-style-name="Standard">
      <style:paragraph-properties fo:margin-top="0.45cm" fo:margin-bottom="0.18cm" fo:keep-with-next="always"/>
      <style:text-properties fo:font-size="16pt" fo:font-weight="bold" fo:color="#0F172A"/>
    </style:style>
    <style:style style:name="Heading_3" style:display-name="Heading 3" style:family="paragraph" style:parent-style-name="Standard">
      <style:paragraph-properties fo:margin-top="0.38cm" fo:margin-bottom="0.14cm" fo:keep-with-next="always"/>
      <style:text-properties fo:font-size="13pt" fo:font-weight="bold" fo:color="#1E293B"/>
    </style:style>
    <style:style style:name="Heading_4" style:display-name="Heading 4" style:family="paragraph" style:parent-style-name="Standard">
      <style:paragraph-properties fo:margin-top="0.30cm" fo:margin-bottom="0.10cm" fo:keep-with-next="always"/>
      <style:text-properties fo:font-size="12pt" fo:font-weight="bold" fo:color="#334155"/>
    </style:style>
    <style:style style:name="Heading_5" style:display-name="Heading 5" style:family="paragraph" style:parent-style-name="Standard">
      <style:paragraph-properties fo:margin-top="0.24cm" fo:margin-bottom="0.08cm" fo:keep-with-next="always"/>
      <style:text-properties fo:font-size="11pt" fo:font-weight="bold" fo:color="#475569"/>
    </style:style>
    <style:style style:name="Heading_6" style:display-name="Heading 6" style:family="paragraph" style:parent-style-name="Standard">
      <style:paragraph-properties fo:margin-top="0.20cm" fo:margin-bottom="0.08cm" fo:keep-with-next="always"/>
      <style:text-properties fo:font-size="11pt" fo:font-weight="bold" fo:font-style="italic" fo:color="#475569"/>
    </style:style>
    <style:style style:name="Quotations" style:family="paragraph" style:parent-style-name="Standard">
      <style:paragraph-properties fo:margin-left="0.8cm" fo:padding-left="0.3cm" fo:border-left="2pt solid #94A3B8" fo:margin-top="0.15cm" fo:margin-bottom="0.2cm"/>
      <style:text-properties fo:font-style="italic" fo:color="#475569"/>
    </style:style>
    <style:style style:name="Preformatted_Text" style:display-name="Preformatted Text" style:family="paragraph" style:parent-style-name="Standard">
      <style:paragraph-properties fo:background-color="#F1F5F9" fo:padding="0.08cm" fo:margin-top="0cm" fo:margin-bottom="0cm" fo:line-height="120%"/>
      <style:text-properties style:font-name="Liberation Mono" fo:font-size="9.5pt" fo:color="#0F172A"/>
    </style:style>
    <style:style style:name="Horizontal_Line" style:display-name="Horizontal Line" style:family="paragraph" style:parent-style-name="Standard">
      <style:paragraph-properties fo:border-bottom="0.75pt solid #CBD5E1" fo:margin-top="0.25cm" fo:margin-bottom="0.3cm"/>
    </style:style>
    <style:style style:name="Internet_Link" style:family="text">
      <style:text-properties fo:color="#2563EB" style:text-underline-style="solid" style:text-underline-width="auto" style:text-underline-color="font-color"/>
    </style:style>
    <text:list-style style:name="List_Bullet">
      <text:list-level-style-bullet text:level="1" text:bullet-char="•">
        <style:list-level-properties text:list-level-position-and-space-mode="label-alignment">
          <style:list-level-label-alignment text:label-followed-by="listtab" text:list-tab-stop-position="0.8cm" fo:margin-left="0.8cm" fo:text-indent="-0.4cm"/>
        </style:list-level-properties>
      </text:list-level-style-bullet>
    </text:list-style>
    <text:list-style style:name="List_Number">
      <text:list-level-style-number text:level="1" style:num-suffix="." style:num-format="1">
        <style:list-level-properties text:list-level-position-and-space-mode="label-alignment">
          <style:list-level-label-alignment text:label-followed-by="listtab" text:list-tab-stop-position="0.9cm" fo:margin-left="0.9cm" fo:text-indent="-0.5cm"/>
        </style:list-level-properties>
      </text:list-level-style-number>
    </text:list-style>
  </office:styles>
  <office:automatic-styles>
    <style:page-layout style:name="pm1">
      <style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" style:print-orientation="portrait" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm"/>
    </style:page-layout>
  </office:automatic-styles>
  <office:master-styles>
    <style:master-page style:name="Standard" style:page-layout-name="pm1"/>
  </office:master-styles>
</office:document-styles>`
