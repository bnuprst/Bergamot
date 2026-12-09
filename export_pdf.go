package main

import (
	"bytes"
	"fmt"
	"math"
	"strings"
)

const (
	pdfPageWidth    = 595.28 // A4 width in points
	pdfPageHeight   = 841.89 // A4 height in points
	pdfMarginLeft   = 56.0
	pdfMarginRight  = 56.0
	pdfMarginTop    = 56.0
	pdfMarginBottom = 56.0
	pdfContentWidth = pdfPageWidth - pdfMarginLeft - pdfMarginRight
	pdfUsableHeight = pdfPageHeight - pdfMarginTop - pdfMarginBottom
)

type pdfFontKey string

const (
	pdfFontRegular    pdfFontKey = "F1"
	pdfFontBold       pdfFontKey = "F2"
	pdfFontItalic     pdfFontKey = "F3"
	pdfFontBoldItalic pdfFontKey = "F4"
	pdfFontMono       pdfFontKey = "F5"
	pdfFontMonoBold   pdfFontKey = "F6"
)

type pdfLinkAnnot struct {
	x1, y1, x2, y2 float64
	url            string
}

type pdfPage struct {
	stream bytes.Buffer
	annots []pdfLinkAnnot
}

type pdfBuilder struct {
	pages   []*pdfPage
	cur     *pdfPage
	y       float64 // Current Y cursor (PDF coordinates: 0 at bottom, increases upward)
	docMeta exportDocument
	fonts   *pdfFontSet
}

func newPDFBuilder(doc exportDocument) *pdfBuilder {
	b := &pdfBuilder{
		docMeta: doc,
		fonts:   newPDFFontSet(),
	}
	b.newPage()
	return b
}

func (p *pdfBuilder) newPage() {
	pg := &pdfPage{}
	p.pages = append(p.pages, pg)
	p.cur = pg
	p.y = pdfPageHeight - pdfMarginTop
}

func (p *pdfBuilder) ensureSpace(needed float64) {
	if p.y-needed < pdfMarginBottom {
		p.newPage()
	}
}

// renderPDF converts an exportDocument into a valid PDF 1.4 document with
// embedded Unicode TrueType fonts (Type0/CIDFontType2), automatic pagination,
// multi-page table row splitting, page numbers, inline styles, and clickable links.
func renderPDF(doc exportDocument) ([]byte, error) {
	b := newPDFBuilder(doc)
	b.renderBlocks(doc.Blocks, pdfMarginLeft, pdfContentWidth, false)
	return b.serialize()
}

func (p *pdfBuilder) renderBlocks(blocks []exportBlock, leftX, maxW float64, inQuote bool) {
	for _, blk := range blocks {
		switch blk.Kind {
		case blockHeading:
			size, spaceBefore, spaceAfter := headingMetrics(blk.Level)
			p.ensureSpace(spaceBefore + size*1.3 + spaceAfter)
			if p.y < pdfPageHeight-pdfMarginTop-1 {
				p.y -= spaceBefore
			}
			boldRuns := make([]inlineRun, len(blk.Runs))
			for i, r := range blk.Runs {
				r.Bold = true
				boldRuns[i] = r
			}
			p.drawStyledRuns(boldRuns, leftX, maxW, size, size*1.35, alignLeft, "0.06 0.09 0.16")
			p.y -= spaceAfter

		case blockParagraph:
			color := "0.12 0.16 0.23"
			runs := blk.Runs
			if inQuote {
				color = "0.28 0.33 0.41"
				runs = make([]inlineRun, len(blk.Runs))
				for i, r := range blk.Runs {
					r.Italic = true
					runs[i] = r
				}
			}
			p.drawStyledRuns(runs, leftX, maxW, 10.5, 15.0, alignLeft, color)
			p.y -= 7.0

		case blockCodeBlock:
			p.drawCodeBlock(blk.Code, leftX, maxW)

		case blockBlockquote:
			startPage := p.cur
			startY := p.y
			quoteIndent := 14.0
			p.renderBlocks(blk.Quote, leftX+quoteIndent, maxW-quoteIndent, true)
			// Draw subtle left accent bar if on the same page
			if p.cur == startPage && startY > p.y+4 {
				fmt.Fprintf(&p.cur.stream, "q 0.58 0.64 0.72 RG 2.2 w %.2f %.2f m %.2f %.2f l S Q\n",
					leftX+4, startY-2, leftX+4, p.y+6)
			}
			p.y -= 4.0

		case blockList:
			for idx, item := range blk.Items {
				indent := float64(item.Indent) * 14.0
				markerW := 16.0
				itemX := leftX + indent
				var marker string
				switch {
				case item.HasTask && item.TaskDone:
					marker = "\u2611"
					markerW = 18.0
				case item.HasTask:
					marker = "\u2610"
					markerW = 18.0
				case blk.Ordered:
					marker = fmt.Sprintf("%d.", idx+1)
					markerW = 18.0
				default:
					marker = "\u2022"
				}
				p.ensureSpace(15.0)
				markerY := p.y - 10.5
				p.drawTextRaw(pdfFontRegular, 10.5, itemX, markerY, marker, "0.28 0.33 0.41")
				p.drawStyledRuns(item.Runs, itemX+markerW, maxW-indent-markerW, 10.5, 14.5, alignLeft, "0.12 0.16 0.23")
				p.y -= 3.0
			}
			p.y -= 5.0

		case blockHorizontalRule:
			p.ensureSpace(18.0)
			p.y -= 8.0
			fmt.Fprintf(&p.cur.stream, "q 0.80 0.84 0.88 RG 0.75 w %.2f %.2f m %.2f %.2f l S Q\n",
				leftX, p.y, leftX+maxW, p.y)
			p.y -= 10.0

		case blockTable:
			if blk.Table != nil {
				p.drawTable(blk.Table, leftX, maxW)
			}
		}
	}
}

func headingMetrics(level int) (fontSize, spaceBefore, spaceAfter float64) {
	switch level {
	case 1:
		return 20, 14, 8
	case 2:
		return 16, 12, 6
	case 3:
		return 13.5, 10, 5
	case 4:
		return 12, 8, 4
	case 5:
		return 11, 6, 3
	default:
		return 10.5, 6, 3
	}
}

type pdfSpan struct {
	text   string
	font   pdfFontKey
	size   float64
	width  float64
	strike bool
	code   bool
	link   string
}

func (p *pdfBuilder) wrapRuns(runs []inlineRun, maxW, baseSize float64) [][]pdfSpan {
	var tokens []pdfSpan
	for _, r := range runs {
		font := selectPDFFont(r)
		size := baseSize
		if r.Code {
			size = math.Max(8.5, baseSize-1.0)
		}
		parts := splitKeepingSpaces(r.Text)
		for _, part := range parts {
			tokens = append(tokens, pdfSpan{
				text:   part,
				font:   font,
				size:   size,
				width:  p.fonts.measureText(part, font, size),
				strike: r.Strike,
				code:   r.Code,
				link:   r.Link,
			})
		}
	}

	var lines [][]pdfSpan
	var curLine []pdfSpan
	curW := 0.0

	flushLine := func() {
		for len(curLine) > 0 && strings.TrimSpace(curLine[len(curLine)-1].text) == "" {
			curLine = curLine[:len(curLine)-1]
		}
		lines = append(lines, curLine)
		curLine = nil
		curW = 0
	}

	for _, tok := range tokens {
		if len(curLine) == 0 && strings.TrimSpace(tok.text) == "" {
			continue
		}
		if curW+tok.width > maxW && len(curLine) > 0 {
			flushLine()
			if strings.TrimSpace(tok.text) == "" {
				continue
			}
		}
		if tok.width > maxW && len(curLine) == 0 {
			chunks := p.breakLongToken(tok, maxW)
			for ci, ch := range chunks {
				curLine = append(curLine, ch)
				curW += ch.width
				if ci < len(chunks)-1 {
					flushLine()
				}
			}
			continue
		}
		curLine = append(curLine, tok)
		curW += tok.width
	}
	if len(curLine) > 0 || len(lines) == 0 {
		flushLine()
	}
	return lines
}

func (p *pdfBuilder) drawStyledRuns(runs []inlineRun, leftX, maxW, fontSize, lineH float64, align tableAlign, defaultColor string) {
	lines := p.wrapRuns(runs, maxW, fontSize)
	for _, line := range lines {
		p.ensureSpace(lineH)
		baselineY := p.y - fontSize
		lineW := 0.0
		for _, sp := range line {
			lineW += sp.width
		}
		x := leftX
		switch align {
		case alignCenter:
			if lineW < maxW {
				x = leftX + (maxW-lineW)/2
			}
		case alignRight:
			if lineW < maxW {
				x = leftX + (maxW - lineW)
			}
		}

		for _, sp := range line {
			color := defaultColor
			isLink := sp.link != "" && isSafeExternalURL(sp.link)
			if isLink {
				color = "0.15 0.39 0.92"
			}
			if sp.code {
				fmt.Fprintf(&p.cur.stream, "q 0.95 0.96 0.98 rg %.2f %.2f %.2f %.2f re f Q\n",
					x-1.5, baselineY-2.2, sp.width+3.0, sp.size+3.5)
			}
			p.drawTextRaw(sp.font, sp.size, x, baselineY, sp.text, color)
			if sp.strike {
				strikeY := baselineY + sp.size*0.32
				fmt.Fprintf(&p.cur.stream, "q %s RG 0.6 w %.2f %.2f m %.2f %.2f l S Q\n",
					color, x, strikeY, x+sp.width, strikeY)
			}
			if isLink {
				underY := baselineY - 1.5
				fmt.Fprintf(&p.cur.stream, "q %s RG 0.5 w %.2f %.2f m %.2f %.2f l S Q\n",
					color, x, underY, x+sp.width, underY)
				p.cur.annots = append(p.cur.annots, pdfLinkAnnot{
					x1:  x,
					y1:  baselineY - 2,
					x2:  x + sp.width,
					y2:  baselineY + sp.size + 1,
					url: sp.link,
				})
			}
			x += sp.width
		}
		p.y -= lineH
	}
}

func (p *pdfBuilder) drawCodeBlock(code string, leftX, maxW float64) {
	rawLines := strings.Split(code, "\n")
	fontSize := 9.0
	lineH := 12.5
	padX := 8.0
	padY := 6.0
	innerW := maxW - padX*2

	var wrapped []string
	for _, rl := range rawLines {
		expanded := strings.ReplaceAll(rl, "\t", "    ")
		runes := []rune(expanded)
		if len(runes) == 0 {
			wrapped = append(wrapped, "")
			continue
		}
		var cur strings.Builder
		curW := 0.0
		for _, r := range runes {
			rw := p.fonts.measureText(string(r), pdfFontMono, fontSize)
			if curW+rw > innerW && cur.Len() > 0 {
				wrapped = append(wrapped, cur.String())
				cur.Reset()
				curW = 0
			}
			cur.WriteRune(r)
			curW += rw
		}
		if cur.Len() > 0 {
			wrapped = append(wrapped, cur.String())
		}
	}

	i := 0
	for i < len(wrapped) {
		p.ensureSpace(padY*2 + lineH)
		avail := p.y - pdfMarginBottom - padY*2
		canFit := int(math.Floor(avail / lineH))
		if canFit < 1 {
			canFit = 1
		}
		end := i + canFit
		if end > len(wrapped) {
			end = len(wrapped)
		}
		chunk := wrapped[i:end]
		boxH := float64(len(chunk))*lineH + padY*2
		boxBottom := p.y - boxH

		fmt.Fprintf(&p.cur.stream, "q 0.95 0.96 0.98 rg 0.85 0.88 0.92 RG 0.5 w %.2f %.2f %.2f %.2f re B Q\n",
			leftX, boxBottom, maxW, boxH)

		curY := p.y - padY - fontSize
		for _, cl := range chunk {
			p.drawTextRaw(pdfFontMono, fontSize, leftX+padX, curY, cl, "0.06 0.09 0.16")
			curY -= lineH
		}

		p.y = boxBottom - 8.0
		i = end
		if i < len(wrapped) {
			p.newPage()
		}
	}
}

func (p *pdfBuilder) drawTable(tbl *exportTable, leftX, maxW float64) {
	colCount := len(tbl.Headers)
	if colCount == 0 {
		return
	}
	colW := maxW / float64(colCount)
	cellPadX := 5.0
	cellPadY := 4.5
	fontSize := 9.5
	lineH := 13.0

	drawRow := func(cells [][]inlineRun, isHeader bool) {
		wrappedCells := make([][][]pdfSpan, colCount)
		maxLines := 1
		for c := 0; c < colCount; c++ {
			var runs []inlineRun
			if c < len(cells) {
				runs = cells[c]
			}
			if isHeader {
				bold := make([]inlineRun, len(runs))
				for i, r := range runs {
					r.Bold = true
					bold[i] = r
				}
				runs = bold
			}
			lines := p.wrapRuns(runs, colW-cellPadX*2, fontSize)
			wrappedCells[c] = lines
			if len(lines) > maxLines {
				maxLines = len(lines)
			}
		}

		fullRowH := float64(maxLines)*lineH + cellPadY*2
		// If the whole row fits on a single page but not the remaining space, move it intact to a fresh page.
		if fullRowH <= pdfUsableHeight && p.y-fullRowH < pdfMarginBottom {
			p.newPage()
		}

		// Render in slices of lines so even rows taller than an entire page split cleanly across pages.
		lineStart := 0
		for lineStart < maxLines {
			minSliceH := lineH + cellPadY*2
			if p.y-minSliceH < pdfMarginBottom {
				p.newPage()
			}
			avail := p.y - pdfMarginBottom - cellPadY*2
			canFit := int(math.Floor(avail / lineH))
			if canFit < 1 {
				canFit = 1
			}
			lineEnd := lineStart + canFit
			if lineEnd > maxLines {
				lineEnd = maxLines
			}
			sliceLines := lineEnd - lineStart
			sliceH := float64(sliceLines)*lineH + cellPadY*2
			sliceBottom := p.y - sliceH

			if isHeader {
				fmt.Fprintf(&p.cur.stream, "q 0.95 0.96 0.98 rg %.2f %.2f %.2f %.2f re f Q\n",
					leftX, sliceBottom, maxW, sliceH)
			}

			for c := 0; c < colCount; c++ {
				cx := leftX + float64(c)*colW
				fmt.Fprintf(&p.cur.stream, "q 0.80 0.84 0.88 RG 0.5 w %.2f %.2f %.2f %.2f re S Q\n",
					cx, sliceBottom, colW, sliceH)

				align := alignLeft
				if c < len(tbl.Alignments) {
					align = tbl.Alignments[c]
				}
				innerW := colW - cellPadX*2
				cy := p.y - cellPadY - fontSize
				cellLines := wrappedCells[c]
				for li := lineStart; li < lineEnd; li++ {
					if li < len(cellLines) {
						line := cellLines[li]
						lineW := 0.0
						for _, sp := range line {
							lineW += sp.width
						}
						tx := cx + cellPadX
						switch align {
						case alignCenter:
							if lineW < innerW {
								tx = cx + cellPadX + (innerW-lineW)/2
							}
						case alignRight:
							if lineW < innerW {
								tx = cx + cellPadX + (innerW - lineW)
							}
						}
						for _, sp := range line {
							color := "0.12 0.16 0.23"
							isLink := sp.link != "" && isSafeExternalURL(sp.link)
							if isLink {
								color = "0.15 0.39 0.92"
							}
							p.drawTextRaw(sp.font, sp.size, tx, cy, sp.text, color)
							if isLink {
								p.cur.annots = append(p.cur.annots, pdfLinkAnnot{
									x1:  tx,
									y1:  cy - 2,
									x2:  tx + sp.width,
									y2:  cy + sp.size + 1,
									url: sp.link,
								})
							}
							tx += sp.width
						}
					}
					cy -= lineH
				}
			}

			p.y = sliceBottom
			lineStart = lineEnd
			if lineStart < maxLines {
				p.newPage()
			}
		}
	}

	drawRow(tbl.Headers, true)
	for _, row := range tbl.Rows {
		drawRow(row, false)
	}
	p.y -= 10.0
}

func (p *pdfBuilder) drawTextRaw(font pdfFontKey, size, x, y float64, text, rgb string) {
	chunks := p.fonts.encodeText(text, font, size)
	if len(chunks) == 0 {
		return
	}
	curX := x
	for _, ch := range chunks {
		if ch.actualText != "" {
			fmt.Fprintf(&p.cur.stream, "/Span << /ActualText %s >> BDC q %s rg BT /%s %.2f Tf 1 0 0 1 %.2f %.2f Tm <%s> Tj ET Q EMC\n",
				encodePDFUnicodeString(ch.actualText), rgb, ch.fontKey, size, curX, y, ch.hexGIDs)
		} else {
			fmt.Fprintf(&p.cur.stream, "q %s rg BT /%s %.2f Tf 1 0 0 1 %.2f %.2f Tm <%s> Tj ET Q\n",
				rgb, ch.fontKey, size, curX, y, ch.hexGIDs)
		}
		curX += ch.width
	}
}

func (p *pdfBuilder) serialize() ([]byte, error) {
	// Add centered page numbers at the bottom of each page
	total := len(p.pages)
	for idx, pg := range p.pages {
		label := fmt.Sprintf("%d / %d", idx+1, total)
		w := p.fonts.measureText(label, pdfFontRegular, 8.5)
		x := (pdfPageWidth - w) / 2
		chunks := p.fonts.encodeText(label, pdfFontRegular, 8.5)
		curX := x
		for _, ch := range chunks {
			fmt.Fprintf(&pg.stream, "q 0.45 0.50 0.58 rg BT /%s 8.50 Tf 1 0 0 1 %.2f %.2f Tm <%s> Tj ET Q\n",
				ch.fontKey, curX, 28.0, ch.hexGIDs)
			curX += ch.width
		}
	}

	var out bytes.Buffer
	out.WriteString("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n")

	var offsets []int
	writeObj := func(id int, body []byte) {
		for len(offsets) <= id {
			offsets = append(offsets, 0)
		}
		offsets[id] = out.Len()
		fmt.Fprintf(&out, "%d 0 obj\n", id)
		out.Write(body)
		out.WriteString("\nendobj\n")
	}

	// Object ID allocation:
	// 1: Catalog
	// 2: Pages
	// 3: Info dictionary
	// 4+: Used Type0 fonts (5 objects each: Type0, CIDFontType2, FontDescriptor, FontFile2, ToUnicode)
	// Then page objects, content streams, and link annotations.
	nextID := 4

	type fontObjRefs struct {
		key           pdfFontKey
		font          *ttfFont
		type0ID       int
		cidFontID     int
		descriptorID  int
		fontFile2ID   int
		toUnicodeID   int
	}
	var fontRefs []fontObjRefs
	for _, key := range p.fonts.usedOrder {
		f := p.fonts.primary[key]
		if f == nil {
			continue
		}
		fontRefs = append(fontRefs, fontObjRefs{
			key:          key,
			font:         f,
			type0ID:      nextID,
			cidFontID:    nextID + 1,
			descriptorID: nextID + 2,
			fontFile2ID:  nextID + 3,
			toUnicodeID:  nextID + 4,
		})
		nextID += 5
	}

	type pageRefs struct {
		pageID    int
		contentID int
		annotIDs  []int
	}
	refs := make([]pageRefs, len(p.pages))
	for i, pg := range p.pages {
		r := pageRefs{
			pageID:    nextID,
			contentID: nextID + 1,
		}
		nextID += 2
		for range pg.annots {
			r.annotIDs = append(r.annotIDs, nextID)
			nextID++
		}
		refs[i] = r
	}

	// 1: Catalog
	writeObj(1, []byte("<< /Type /Catalog /Pages 2 0 R >>"))

	// 2: Pages
	var kids strings.Builder
	for _, r := range refs {
		fmt.Fprintf(&kids, "%d 0 R ", r.pageID)
	}
	writeObj(2, []byte(fmt.Sprintf("<< /Type /Pages /Kids [ %s] /Count %d >>", kids.String(), len(refs))))

	// 3: Info (UTF-16BE with BOM for full Unicode metadata)
	writeObj(3, []byte(fmt.Sprintf("<< /Title %s /Author %s /Creator (Bergamot) /Producer (Bergamot) >>",
		encodePDFUnicodeString(p.docMeta.Title),
		encodePDFUnicodeString(p.docMeta.Author))))

	// Embedded Unicode Type0 / CIDFontType2 fonts
	var fontDictBuilder strings.Builder
	fontDictBuilder.WriteString("/Font << ")
	for _, fr := range fontRefs {
		fmt.Fprintf(&fontDictBuilder, "/%s %d 0 R ", fr.key, fr.type0ID)
		glyphs := p.fonts.usedGlyphs[fr.key]
		scale := 1000.0 / float64(fr.font.unitsPerEm)
		ascent := int(math.Round(float64(fr.font.ascent) * scale))
		descent := int(math.Round(float64(fr.font.descent) * scale))
		xMin := int(math.Round(float64(fr.font.bbox[0]) * scale))
		yMin := int(math.Round(float64(fr.font.bbox[1]) * scale))
		xMax := int(math.Round(float64(fr.font.bbox[2]) * scale))
		yMax := int(math.Round(float64(fr.font.bbox[3]) * scale))

		// Type0
		writeObj(fr.type0ID, []byte(fmt.Sprintf(
			"<< /Type /Font /Subtype /Type0 /BaseFont /%s /Encoding /Identity-H /DescendantFonts [%d 0 R] /ToUnicode %d 0 R >>",
			fr.font.postScriptName, fr.cidFontID, fr.toUnicodeID)))

		// CIDFontType2
		widthsArr := buildWidthsArray(fr.font, glyphs)
		writeObj(fr.cidFontID, []byte(fmt.Sprintf(
			"<< /Type /Font /Subtype /CIDFontType2 /BaseFont /%s /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor %d 0 R /CIDToGIDMap /Identity /DW 500 /W %s >>",
			fr.font.postScriptName, fr.descriptorID, widthsArr)))

		// FontDescriptor
		writeObj(fr.descriptorID, []byte(fmt.Sprintf(
			"<< /Type /FontDescriptor /FontName /%s /Flags 32 /FontBBox [%d %d %d %d] /ItalicAngle 0 /Ascent %d /Descent %d /CapHeight %d /StemV 80 /FontFile2 %d 0 R >>",
			fr.font.postScriptName, xMin, yMin, xMax, yMax, ascent, descent, ascent, fr.fontFile2ID)))

		// FontFile2 (compressed TrueType stream)
		compTTF := compressPDFStream(fr.font.rawTTF)
		var ffObj bytes.Buffer
		fmt.Fprintf(&ffObj, "<< /Length %d /Length1 %d /Filter /FlateDecode >>\nstream\n", len(compTTF), len(fr.font.rawTTF))
		ffObj.Write(compTTF)
		ffObj.WriteString("\nendstream")
		writeObj(fr.fontFile2ID, ffObj.Bytes())

		// ToUnicode CMap
		cmapRaw := buildToUnicodeCMap(glyphs)
		compCMap := compressPDFStream(cmapRaw)
		var cmObj bytes.Buffer
		fmt.Fprintf(&cmObj, "<< /Length %d /Filter /FlateDecode >>\nstream\n", len(compCMap))
		cmObj.Write(compCMap)
		cmObj.WriteString("\nendstream")
		writeObj(fr.toUnicodeID, cmObj.Bytes())
	}
	fontDictBuilder.WriteString(">>")
	fontDict := fontDictBuilder.String()

	for i, pg := range p.pages {
		r := refs[i]

		compressed := compressPDFStream(pg.stream.Bytes())
		var contentObj bytes.Buffer
		fmt.Fprintf(&contentObj, "<< /Length %d /Filter /FlateDecode >>\nstream\n", len(compressed))
		contentObj.Write(compressed)
		contentObj.WriteString("\nendstream")
		writeObj(r.contentID, contentObj.Bytes())

		annotClause := ""
		if len(r.annotIDs) > 0 {
			var ab strings.Builder
			ab.WriteString("/Annots [ ")
			for j, aid := range r.annotIDs {
				ann := pg.annots[j]
				fmt.Fprintf(&ab, "%d 0 R ", aid)
				annotBody := fmt.Sprintf("<< /Type /Annot /Subtype /Link /Rect [%.2f %.2f %.2f %.2f] /Border [0 0 0] /A << /Type /Action /S /URI /URI (%s) >> >>",
					ann.x1, ann.y1, ann.x2, ann.y2, escapePDFLiteralASCII(ann.url))
				writeObj(aid, []byte(annotBody))
			}
			ab.WriteString("]")
			annotClause = " " + ab.String()
		}

		pageBody := fmt.Sprintf("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %.2f %.2f] /Resources << %s >> /Contents %d 0 R%s >>",
			pdfPageWidth, pdfPageHeight, fontDict, r.contentID, annotClause)
		writeObj(r.pageID, []byte(pageBody))
	}

	// Cross-reference table
	xrefOffset := out.Len()
	fmt.Fprintf(&out, "xref\n0 %d\n", nextID)
	out.WriteString("0000000000 65535 f \n")
	for id := 1; id < nextID; id++ {
		fmt.Fprintf(&out, "%010d 00000 n \n", offsets[id])
	}

	fmt.Fprintf(&out, "trailer\n<< /Size %d /Root 1 0 R /Info 3 0 R >>\nstartxref\n%d\n%%%%EOF\n",
		nextID, xrefOffset)

	return out.Bytes(), nil
}

func selectPDFFont(r inlineRun) pdfFontKey {
	if r.Code {
		if r.Bold {
			return pdfFontMonoBold
		}
		return pdfFontMono
	}
	switch {
	case r.Bold && r.Italic:
		return pdfFontBoldItalic
	case r.Bold:
		return pdfFontBold
	case r.Italic:
		return pdfFontItalic
	default:
		return pdfFontRegular
	}
}

func isCJKOrWideBreakable(r rune) bool {
	return (r >= 0x3000 && r <= 0x9FFF) ||
		(r >= 0xAC00 && r <= 0xD7AF) ||
		(r >= 0xF900 && r <= 0xFAFF) ||
		(r >= 0xFF00 && r <= 0xFFEF)
}

func splitKeepingSpaces(s string) []string {
	if s == "" {
		return nil
	}
	var out []string
	var cur strings.Builder
	inSpace := false
	flush := func() {
		if cur.Len() > 0 {
			out = append(out, cur.String())
			cur.Reset()
		}
	}
	for _, r := range s {
		if isCJKOrWideBreakable(r) {
			flush()
			out = append(out, string(r))
			inSpace = false
			continue
		}
		sp := r == ' ' || r == '\t'
		if cur.Len() == 0 {
			inSpace = sp
		} else if sp != inSpace {
			flush()
			inSpace = sp
		}
		if r == '\t' {
			cur.WriteString("    ")
		} else {
			cur.WriteRune(r)
		}
	}
	flush()
	return out
}

func (p *pdfBuilder) breakLongToken(tok pdfSpan, maxW float64) []pdfSpan {
	runes := []rune(tok.text)
	var out []pdfSpan
	var cur strings.Builder
	curW := 0.0
	for _, r := range runes {
		rs := string(r)
		w := p.fonts.measureText(rs, tok.font, tok.size)
		if curW+w > maxW && cur.Len() > 0 {
			sp := tok
			sp.text = cur.String()
			sp.width = curW
			out = append(out, sp)
			cur.Reset()
			curW = 0
		}
		cur.WriteRune(r)
		curW += w
	}
	if cur.Len() > 0 {
		sp := tok
		sp.text = cur.String()
		sp.width = curW
		out = append(out, sp)
	}
	return out
}

func escapePDFLiteralASCII(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch c {
		case '(', ')', '\\':
			b.WriteByte('\\')
			b.WriteByte(c)
		default:
			if c >= 0x20 && c <= 0x7E {
				b.WriteByte(c)
			} else {
				fmt.Fprintf(&b, "\\%03o", c)
			}
		}
	}
	return b.String()
}
