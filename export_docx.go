package main

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"fmt"
	"strings"
	"time"
)

type docxLinkRel struct {
	ID  string
	URL string
}

// renderDOCX converts an exportDocument into a valid OOXML (.docx) byte slice.
func renderDOCX(doc exportDocument) ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)

	var links []docxLinkRel
	addLink := func(url string) string {
		id := fmt.Sprintf("rIdLink%d", len(links)+1)
		links = append(links, docxLinkRel{ID: id, URL: url})
		return id
	}

	documentXML := buildDOCXDocumentXML(doc, addLink)

	files := []struct {
		name string
		body string
	}{
		{"[Content_Types].xml", docxContentTypesXML},
		{"_rels/.rels", docxRootRelsXML},
		{"docProps/core.xml", buildDOCXCorePropsXML(doc)},
		{"word/_rels/document.xml.rels", buildDOCXDocRelsXML(links)},
		{"word/styles.xml", docxStylesXML},
		{"word/numbering.xml", docxNumberingXML},
		{"word/document.xml", documentXML},
	}

	for _, f := range files {
		w, err := zw.Create(f.name)
		if err != nil {
			_ = zw.Close()
			return nil, fmt.Errorf("docx create %s: %w", f.name, err)
		}
		if _, err := w.Write([]byte(f.body)); err != nil {
			_ = zw.Close()
			return nil, fmt.Errorf("docx write %s: %w", f.name, err)
		}
	}

	if err := zw.Close(); err != nil {
		return nil, fmt.Errorf("docx finalize zip: %w", err)
	}
	return buf.Bytes(), nil
}

func xmlEscape(s string) string {
	var b bytes.Buffer
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}

func buildDOCXCorePropsXML(doc exportDocument) string {
	now := time.Now().UTC().Format(time.RFC3339)
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>%s</dc:title>
  <dc:creator>%s</dc:creator>
  <dcterms:created xsi:type="dcterms:W3CDTF">%s</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">%s</dcterms:modified>
</cp:coreProperties>`, xmlEscape(doc.Title), xmlEscape(doc.Author), now, now)
}

func buildDOCXDocRelsXML(links []docxLinkRel) string {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rIdNumbering" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
`)
	for _, l := range links {
		fmt.Fprintf(&b, `  <Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="%s" TargetMode="External"/>`+"\n",
			xmlEscape(l.ID), xmlEscape(l.URL))
	}
	b.WriteString(`</Relationships>`)
	return b.String()
}

func buildDOCXDocumentXML(doc exportDocument, addLink func(string) string) string {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
`)
	writeDOCXBlocks(&b, doc.Blocks, false, addLink)
	b.WriteString(`    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`)
	return b.String()
}

func writeDOCXBlocks(b *strings.Builder, blocks []exportBlock, inQuote bool, addLink func(string) string) {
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
			b.WriteString("    <w:p>\n      <w:pPr>")
			fmt.Fprintf(b, `<w:pStyle w:val="Heading%d"/>`, lvl)
			if inQuote {
				b.WriteString(docxQuotePPrExtra)
			}
			b.WriteString("</w:pPr>\n")
			writeDOCXRuns(b, blk.Runs, addLink)
			b.WriteString("    </w:p>\n")

		case blockParagraph:
			b.WriteString("    <w:p>\n")
			if inQuote {
				b.WriteString(`      <w:pPr><w:pStyle w:val="Quote"/></w:pPr>` + "\n")
			}
			writeDOCXRuns(b, blk.Runs, addLink)
			b.WriteString("    </w:p>\n")

		case blockCodeBlock:
			lines := strings.Split(blk.Code, "\n")
			for idx, line := range lines {
				b.WriteString("    <w:p>\n      <w:pPr><w:pStyle w:val=\"CodeBlock\"/>")
				if idx == 0 {
					b.WriteString(`<w:spacing w:before="120" w:after="0" w:line="260" w:lineRule="auto"/>`)
				} else if idx == len(lines)-1 {
					b.WriteString(`<w:spacing w:before="0" w:after="160" w:line="260" w:lineRule="auto"/>`)
				} else {
					b.WriteString(`<w:spacing w:before="0" w:after="0" w:line="260" w:lineRule="auto"/>`)
				}
				b.WriteString("</w:pPr>\n")
				b.WriteString(`      <w:r><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="19"/></w:rPr><w:t xml:space="preserve">`)
				b.WriteString(xmlEscape(line))
				b.WriteString("</w:t></w:r>\n    </w:p>\n")
			}

		case blockBlockquote:
			writeDOCXBlocks(b, blk.Quote, true, addLink)

		case blockList:
			numID := 1
			if blk.Ordered {
				numID = 2
			}
			for _, item := range blk.Items {
				ilvl := item.Indent
				if ilvl < 0 {
					ilvl = 0
				}
				if ilvl > 4 {
					ilvl = 4
				}
				b.WriteString("    <w:p>\n      <w:pPr>")
				if item.HasTask {
					left := 360 + ilvl*360
					fmt.Fprintf(b, `<w:ind w:left="%d"/><w:spacing w:after="60"/>`, left)
				} else {
					fmt.Fprintf(b, `<w:numPr><w:ilvl w:val="%d"/><w:numId w:val="%d"/></w:numPr><w:spacing w:after="60"/>`, ilvl, numID)
				}
				if inQuote {
					b.WriteString(docxQuotePPrExtra)
				}
				b.WriteString("</w:pPr>\n")
				if item.HasTask {
					box := "☐ "
					if item.TaskDone {
						box = "☑ "
					}
					b.WriteString(`      <w:r><w:t xml:space="preserve">`)
					b.WriteString(xmlEscape(box))
					b.WriteString("</w:t></w:r>\n")
				}
				writeDOCXRuns(b, item.Runs, addLink)
				b.WriteString("    </w:p>\n")
			}

		case blockHorizontalRule:
			b.WriteString(`    <w:p>
      <w:pPr>
        <w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="CCCCCC"/></w:pBdr>
        <w:spacing w:before="120" w:after="160"/>
      </w:pPr>
    </w:p>
`)

		case blockTable:
			if blk.Table != nil {
				writeDOCXTable(b, blk.Table, addLink)
			}
		}
	}
}

func writeDOCXRuns(b *strings.Builder, runs []inlineRun, addLink func(string) string) {
	for _, r := range runs {
		if r.Link != "" && isSafeExternalURL(r.Link) {
			rid := addLink(r.Link)
			fmt.Fprintf(b, `      <w:hyperlink r:id="%s">`, xmlEscape(rid))
			writeDOCXSingleRun(b, r, true)
			b.WriteString("</w:hyperlink>\n")
			continue
		}
		b.WriteString("      ")
		writeDOCXSingleRun(b, r, false)
		b.WriteString("\n")
	}
}

func writeDOCXSingleRun(b *strings.Builder, r inlineRun, isLink bool) {
	b.WriteString("<w:r>")
	if r.Bold || r.Italic || r.Strike || r.Code || isLink {
		b.WriteString("<w:rPr>")
		if r.Bold {
			b.WriteString("<w:b/>")
		}
		if r.Italic {
			b.WriteString("<w:i/>")
		}
		if r.Strike {
			b.WriteString("<w:strike/>")
		}
		if r.Code {
			b.WriteString(`<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="20"/><w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>`)
		}
		if isLink {
			b.WriteString(`<w:color w:val="2563EB"/><w:u w:val="single"/>`)
		}
		b.WriteString("</w:rPr>")
	}
	b.WriteString(`<w:t xml:space="preserve">`)
	b.WriteString(xmlEscape(r.Text))
	b.WriteString("</w:t></w:r>")
}

func writeDOCXTable(b *strings.Builder, tbl *exportTable, addLink func(string) string) {
	colCount := len(tbl.Headers)
	if colCount == 0 {
		return
	}
	colWidth := 9026 / colCount // ~6.27 inches usable width on A4 with 1-inch margins

	b.WriteString(`    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="9026" w:type="dxa"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:insideV w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
        </w:tblBorders>
        <w:tblCellMar>
          <w:top w:w="80" w:type="dxa"/>
          <w:left w:w="120" w:type="dxa"/>
          <w:bottom w:w="80" w:type="dxa"/>
          <w:right w:w="120" w:type="dxa"/>
        </w:tblCellMar>
      </w:tblPr>
      <w:tblGrid>
`)
	for c := 0; c < colCount; c++ {
		fmt.Fprintf(b, `        <w:gridCol w:w="%d"/>`+"\n", colWidth)
	}
	b.WriteString("      </w:tblGrid>\n")

	// Header row
	b.WriteString("      <w:tr>\n        <w:trPr><w:tblHeader/></w:trPr>\n")
	for c := 0; c < colCount; c++ {
		align := alignLeft
		if c < len(tbl.Alignments) {
			align = tbl.Alignments[c]
		}
		fmt.Fprintf(b, `        <w:tc><w:tcPr><w:tcW w:w="%d" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/></w:tcPr><w:p><w:pPr><w:jc w:val="%s"/><w:spacing w:before="0" w:after="0"/></w:pPr>`, colWidth, docxAlign(align))
		boldHeader := make([]inlineRun, len(tbl.Headers[c]))
		for i, r := range tbl.Headers[c] {
			r.Bold = true
			boldHeader[i] = r
		}
		writeDOCXRuns(b, boldHeader, addLink)
		b.WriteString("</w:p></w:tc>\n")
	}
	b.WriteString("      </w:tr>\n")

	// Body rows
	for _, row := range tbl.Rows {
		b.WriteString("      <w:tr>\n")
		for c := 0; c < colCount; c++ {
			align := alignLeft
			if c < len(tbl.Alignments) {
				align = tbl.Alignments[c]
			}
			fmt.Fprintf(b, `        <w:tc><w:tcPr><w:tcW w:w="%d" w:type="dxa"/></w:tcPr><w:p><w:pPr><w:jc w:val="%s"/><w:spacing w:before="0" w:after="0"/></w:pPr>`, colWidth, docxAlign(align))
			if c < len(row) {
				writeDOCXRuns(b, row[c], addLink)
			}
			b.WriteString("</w:p></w:tc>\n")
		}
		b.WriteString("      </w:tr>\n")
	}

	b.WriteString("    </w:tbl>\n    <w:p><w:pPr><w:spacing w:before=\"0\" w:after=\"120\"/></w:pPr></w:p>\n")
}

func docxAlign(a tableAlign) string {
	switch a {
	case alignCenter:
		return "center"
	case alignRight:
		return "right"
	default:
		return "left"
	}
}

func isSafeExternalURL(u string) bool {
	lower := strings.ToLower(strings.TrimSpace(u))
	return strings.HasPrefix(lower, "http://") ||
		strings.HasPrefix(lower, "https://") ||
		strings.HasPrefix(lower, "mailto:")
}

const docxQuotePPrExtra = `<w:ind w:left="480"/><w:pBdr><w:left w:val="single" w:sz="18" w:space="12" w:color="94A3B8"/></w:pBdr>`

const docxContentTypesXML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`

const docxRootRelsXML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`

const docxStylesXML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/>
        <w:sz w:val="22"/>
        <w:szCs w:val="22"/>
        <w:color w:val="1E293B"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr>
        <w:spacing w:after="140" w:line="276" w:lineRule="auto"/>
      </w:pPr>
    </w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="320" w:after="120"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="40"/><w:color w:val="0F172A"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="280" w:after="100"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="32"/><w:color w:val="0F172A"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="240" w:after="80"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="26"/><w:color w:val="1E293B"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading4">
    <w:name w:val="heading 4"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="200" w:after="60"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="24"/><w:color w:val="334155"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading5">
    <w:name w:val="heading 5"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="160" w:after="40"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="22"/><w:color w:val="475569"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading6">
    <w:name w:val="heading 6"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="140" w:after="40"/></w:pPr>
    <w:rPr><w:b/><w:i/><w:sz w:val="22"/><w:color w:val="475569"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Quote">
    <w:name w:val="Quote"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:ind w:left="480"/>
      <w:pBdr><w:left w:val="single" w:sz="18" w:space="12" w:color="94A3B8"/></w:pBdr>
      <w:spacing w:before="80" w:after="120"/>
    </w:pPr>
    <w:rPr><w:i/><w:color w:val="475569"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="CodeBlock">
    <w:name w:val="Code Block"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>
      <w:ind w:left="180" w:right="180"/>
    </w:pPr>
    <w:rPr>
      <w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>
      <w:sz w:val="19"/>
      <w:color w:val="0F172A"/>
    </w:rPr>
  </w:style>
</w:styles>`

const docxNumberingXML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="1">
    <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="480" w:hanging="240"/></w:pPr></w:lvl>
    <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="◦"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="840" w:hanging="240"/></w:pPr></w:lvl>
    <w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="▪"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1200" w:hanging="240"/></w:pPr></w:lvl>
    <w:lvl w:ilvl="3"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1560" w:hanging="240"/></w:pPr></w:lvl>
    <w:lvl w:ilvl="4"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="◦"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1920" w:hanging="240"/></w:pPr></w:lvl>
  </w:abstractNum>
  <w:abstractNum w:abstractNumId="2">
    <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="480" w:hanging="240"/></w:pPr></w:lvl>
    <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="840" w:hanging="240"/></w:pPr></w:lvl>
    <w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="lowerRoman"/><w:lvlText w:val="%3."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1200" w:hanging="240"/></w:pPr></w:lvl>
    <w:lvl w:ilvl="3"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%4."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1560" w:hanging="240"/></w:pPr></w:lvl>
    <w:lvl w:ilvl="4"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%5."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1920" w:hanging="240"/></w:pPr></w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="2"/></w:num>
</w:numbering>`
