package main

import (
	"regexp"
	"strings"
)

// exportDocument is the intermediate representation produced from Markdown
// and consumed by the DOCX, ODT, and PDF exporters.
type exportDocument struct {
	Title  string
	Author string
	Blocks []exportBlock
}

type blockKind int

const (
	blockHeading blockKind = iota
	blockParagraph
	blockCodeBlock
	blockBlockquote
	blockList
	blockTable
	blockHorizontalRule
)

type exportBlock struct {
	Kind      blockKind
	Level     int // Heading level (1-6)
	Runs      []inlineRun
	Code      string // Fenced code block body
	Language  string // Fenced code block language
	Quote     []exportBlock
	Ordered   bool // List ordered vs unordered
	Items     []listItem
	Table     *exportTable
}

type listItem struct {
	Runs      []inlineRun
	HasTask   bool
	TaskDone  bool
	Indent    int // Nesting level (0-based)
}

type tableAlign int

const (
	alignLeft tableAlign = iota
	alignCenter
	alignRight
)

type exportTable struct {
	Headers    [][]inlineRun
	Alignments []tableAlign
	Rows       [][][]inlineRun
}

type inlineRun struct {
	Text   string
	Bold   bool
	Italic bool
	Strike bool
	Code   bool
	Link   string
}

var (
	reExportHeading = regexp.MustCompile(`^(#{1,6})\s+(.*)$`)
	reExportHR      = regexp.MustCompile(`^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$`)
	reExportUL      = regexp.MustCompile(`^(\s*)[-*+]\s+(.*)$`)
	reExportOL      = regexp.MustCompile(`^(\s*)(\d+)[.)]\s+(.*)$`)
	reExportTask    = regexp.MustCompile(`^\[([ xX])\]\s+(.*)$`)
	reExportFence   = regexp.MustCompile("^\\s*(`{3,}|~{3,})\\s*([^`~\\s]*)\\s*$")
	reYAMLKeyLine   = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_.-]*\s*:(?:\s.*)?$`)
)

// parseMarkdownForExport parses a Markdown document (including YAML frontmatter,
// headings, lists, task lists, blockquotes, fenced code blocks, horizontal rules,
// GFM pipe tables, and inline formatting) into an exportDocument AST.
func parseMarkdownForExport(fallbackTitle, raw string) exportDocument {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")

	doc := exportDocument{
		Title: fallbackTitle,
	}

	lines := strings.Split(normalized, "\n")
	start := 0

	// Strip optional YAML frontmatter only when the opening "---" and closing
	// "---"/"..." appear at column 0 (document level, never indented inside a
	// block scalar) and the enclosed block is valid YAML key-value metadata.
	if len(lines) >= 3 && strings.TrimRight(lines[0], " \t") == "---" {
		endIdx := -1
		for i := 1; i < len(lines); i++ {
			rightTrimmed := strings.TrimRight(lines[i], " \t")
			if rightTrimmed == "---" || rightTrimmed == "..." {
				endIdx = i
				break
			}
		}
		if endIdx > 1 && isValidYAMLFrontmatter(lines[1:endIdx]) {
			fmLines := lines[1:endIdx]
			for i := 0; i < len(fmLines); i++ {
				fmLine := fmLines[i]
				if !reYAMLKeyLine.MatchString(fmLine) {
					continue
				}
				idx := strings.IndexByte(fmLine, ':')
				if idx <= 0 {
					continue
				}
				key := strings.ToLower(strings.TrimSpace(fmLine[:idx]))
				rawVal := strings.TrimSpace(fmLine[idx+1:])
				var val string
				if isYAMLBlockScalarIndicator(rawVal) {
					var parts []string
					for i+1 < len(fmLines) {
						next := fmLines[i+1]
						if strings.TrimSpace(next) == "" {
							i++
							continue
						}
						if next[0] != ' ' && next[0] != '\t' {
							break
						}
						parts = append(parts, strings.TrimSpace(next))
						i++
					}
					val = strings.Join(parts, " ")
				} else {
					val = parseYAMLScalarValue(rawVal)
				}
				if key == "title" && val != "" {
					doc.Title = val
				} else if key == "author" && val != "" {
					doc.Author = val
				}
			}
			start = endIdx + 1
		}
	}

	doc.Blocks = parseMarkdownBlocks(lines[start:])
	return doc
}

func isYAMLBlockScalarIndicator(val string) bool {
	s := strings.TrimSpace(val)
	if idx := strings.Index(s, " #"); idx >= 0 {
		s = strings.TrimSpace(s[:idx])
	} else if idx := strings.Index(s, "\t#"); idx >= 0 {
		s = strings.TrimSpace(s[:idx])
	}
	return s == "|" || s == ">" || s == "|-" || s == ">-" || s == "|+" || s == ">+"
}

// parseYAMLScalarValue extracts the scalar string from a single-line YAML
// value, stripping surrounding quotes, unescaping quoted sequences, and
// removing trailing inline "# ..." comments.
func parseYAMLScalarValue(raw string) string {
	val := strings.TrimSpace(raw)
	if val == "" {
		return ""
	}
	switch val[0] {
	case '"':
		var b strings.Builder
		escaped := false
		for i := 1; i < len(val); i++ {
			c := val[i]
			if escaped {
				switch c {
				case 'n':
					b.WriteByte('\n')
				case 't':
					b.WriteByte('\t')
				case '"', '\\':
					b.WriteByte(c)
				default:
					b.WriteByte('\\')
					b.WriteByte(c)
				}
				escaped = false
				continue
			}
			if c == '\\' {
				escaped = true
				continue
			}
			if c == '"' {
				return b.String()
			}
			b.WriteByte(c)
		}
		return b.String()
	case '\'':
		var b strings.Builder
		for i := 1; i < len(val); i++ {
			if val[i] == '\'' {
				if i+1 < len(val) && val[i+1] == '\'' {
					b.WriteByte('\'')
					i++
					continue
				}
				return b.String()
			}
			b.WriteByte(val[i])
		}
		return b.String()
	default:
		if idx := strings.Index(val, " #"); idx >= 0 {
			val = strings.TrimSpace(val[:idx])
		} else if idx := strings.Index(val, "\t#"); idx >= 0 {
			val = strings.TrimSpace(val[:idx])
		}
		return val
	}
}

// isValidYAMLFrontmatter validates that candidate lines between "---" markers
// form a valid YAML block mapping (with optional standalone "#" comments,
// quoted/plain scalars, balanced flow collections, block scalars, and indented
// sequences/nested mappings) rather than ordinary Markdown separated by rules.
func isValidYAMLFrontmatter(lines []string) bool {
	hasKey := false
	expectBlockValue := false
	inBlockScalar := false
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		// Inside a literal/folded block scalar (|, >, |-, >-), any indented line is valid content.
		if inBlockScalar && (line[0] == ' ' || line[0] == '\t') {
			continue
		}
		inBlockScalar = false

		// Standalone YAML comments are valid anywhere inside a YAML frontmatter block.
		if strings.HasPrefix(trimmed, "#") {
			continue
		}
		if reYAMLKeyLine.MatchString(line) {
			hasKey = true
			colon := strings.IndexByte(line, ':')
			val := strings.TrimSpace(line[colon+1:])
			if !isValidYAMLScalarOrFlowValue(val) {
				return false
			}
			isBlockScalar := isYAMLBlockScalarIndicator(val)
			inBlockScalar = isBlockScalar
			expectBlockValue = val == "" || isBlockScalar
			continue
		}
		// Indented continuations or YAML sequence items are only valid when the
		// preceding key introduced a block mapping/sequence/scalar.
		if expectBlockValue && (line[0] == ' ' || line[0] == '\t' || strings.HasPrefix(trimmed, "- ")) {
			if strings.HasPrefix(trimmed, "- ") {
				itemVal := strings.TrimSpace(trimmed[2:])
				if !isValidYAMLScalarOrFlowValue(itemVal) {
					return false
				}
			} else if reYAMLKeyLine.MatchString(trimmed) {
				colon := strings.IndexByte(trimmed, ':')
				subVal := strings.TrimSpace(trimmed[colon+1:])
				if !isValidYAMLScalarOrFlowValue(subVal) {
					return false
				}
			}
			continue
		}
		return false
	}
	return hasKey
}

// isValidYAMLScalarOrFlowValue rejects malformed YAML values such as unclosed
// flow sequences ("[Ready"), unclosed flow mappings ("{a: 1"), unclosed quoted
// strings, or unquoted plain scalars containing ": " ("Ready: Later").
func isValidYAMLScalarOrFlowValue(val string) bool {
	if val == "" {
		return true
	}
	switch val[0] {
	case '"':
		escaped := false
		for i := 1; i < len(val); i++ {
			if escaped {
				escaped = false
				continue
			}
			if val[i] == '\\' {
				escaped = true
				continue
			}
			if val[i] == '"' {
				rest := strings.TrimSpace(val[i+1:])
				return rest == "" || strings.HasPrefix(rest, "#")
			}
		}
		return false
	case '\'':
		for i := 1; i < len(val); i++ {
			if val[i] == '\'' {
				if i+1 < len(val) && val[i+1] == '\'' {
					i++ // escaped single quote ''
					continue
				}
				rest := strings.TrimSpace(val[i+1:])
				return rest == "" || strings.HasPrefix(rest, "#")
			}
		}
		return false
	case '[', '{':
		var stack []byte
		inDouble := false
		inSingle := false
		escaped := false
		for i := 0; i < len(val); i++ {
			c := val[i]
			if inDouble {
				if escaped {
					escaped = false
				} else if c == '\\' {
					escaped = true
				} else if c == '"' {
					inDouble = false
				}
				continue
			}
			if inSingle {
				if c == '\'' {
					if i+1 < len(val) && val[i+1] == '\'' {
						i++
					} else {
						inSingle = false
					}
				}
				continue
			}
			switch c {
			case '"':
				inDouble = true
			case '\'':
				inSingle = true
			case '[', '{':
				stack = append(stack, c)
			case ']':
				if len(stack) == 0 || stack[len(stack)-1] != '[' {
					return false
				}
				stack = stack[:len(stack)-1]
			case '}':
				if len(stack) == 0 || stack[len(stack)-1] != '{' {
					return false
				}
				stack = stack[:len(stack)-1]
			}
			if len(stack) == 0 {
				rest := strings.TrimSpace(val[i+1:])
				return rest == "" || strings.HasPrefix(rest, "#")
			}
		}
		return false
	default:
		// Strip optional inline YAML comment (" #...") before validating plain scalar.
		plain := val
		if idx := strings.Index(plain, " #"); idx >= 0 {
			plain = strings.TrimSpace(plain[:idx])
		} else if idx := strings.Index(plain, "\t#"); idx >= 0 {
			plain = strings.TrimSpace(plain[:idx])
		}
		// Per YAML 1.2 §7.3.3, an unquoted plain scalar cannot contain ": " / ":\t" or end with ":".
		if strings.Contains(plain, ": ") || strings.Contains(plain, ":\t") || strings.HasSuffix(plain, ":") {
			return false
		}
		return true
	}
}

func parseMarkdownBlocks(lines []string) []exportBlock {
	var blocks []exportBlock
	n := len(lines)
	i := 0

	for i < n {
		line := lines[i]
		trimmed := strings.TrimSpace(line)

		if trimmed == "" {
			i++
			continue
		}

		// Fenced code block
		if m := reExportFence.FindStringSubmatch(line); m != nil {
			fence := m[1]
			fenceChar := fence[0]
			fenceLen := len(fence)
			lang := strings.TrimSpace(m[2])
			i++
			var codeLines []string
			for i < n {
				ct := strings.TrimSpace(lines[i])
				if len(ct) >= fenceLen && isAllChar(ct, fenceChar) {
					i++
					break
				}
				codeLines = append(codeLines, lines[i])
				i++
			}
			blocks = append(blocks, exportBlock{
				Kind:     blockCodeBlock,
				Language: lang,
				Code:     strings.Join(codeLines, "\n"),
			})
			continue
		}

		// Heading
		if m := reExportHeading.FindStringSubmatch(trimmed); m != nil {
			text := stripClosingHeadingHashes(m[2])
			blocks = append(blocks, exportBlock{
				Kind:  blockHeading,
				Level: len(m[1]),
				Runs:  parseInlineMarkdown(text),
			})
			i++
			continue
		}

		// Horizontal rule (must check before unordered list because "---" or "* * *" matches)
		if reExportHR.MatchString(line) && !isTableDelimiterLine(line) {
			blocks = append(blocks, exportBlock{Kind: blockHorizontalRule})
			i++
			continue
		}

		// Blockquote
		if strings.HasPrefix(trimmed, ">") {
			var quoteLines []string
			for i < n {
				t := strings.TrimSpace(lines[i])
				if strings.HasPrefix(t, ">") {
					rest := strings.TrimPrefix(t, ">")
					rest = strings.TrimPrefix(rest, " ")
					quoteLines = append(quoteLines, rest)
					i++
				} else if t == "" {
					break
				} else {
					break
				}
			}
			blocks = append(blocks, exportBlock{
				Kind:  blockBlockquote,
				Quote: parseMarkdownBlocks(quoteLines),
			})
			continue
		}

		// GFM Pipe Table (header line + delimiter line)
		if i+1 < n && strings.Contains(line, "|") && isTableDelimiterLine(lines[i+1]) {
			tbl, nextIdx := parseGFMTable(lines, i)
			if tbl != nil {
				blocks = append(blocks, exportBlock{
					Kind:  blockTable,
					Table: tbl,
				})
				i = nextIdx
				continue
			}
		}

		// Unordered or ordered list
		if mUL := reExportUL.FindStringSubmatch(line); mUL != nil {
			blk, nextIdx := parseListBlock(lines, i, false)
			blocks = append(blocks, blk)
			i = nextIdx
			continue
		}
		if mOL := reExportOL.FindStringSubmatch(line); mOL != nil {
			blk, nextIdx := parseListBlock(lines, i, true)
			blocks = append(blocks, blk)
			i = nextIdx
			continue
		}

		// Paragraph: accumulate contiguous plain lines
		var paraLines []string
		for i < n {
			cur := lines[i]
			ct := strings.TrimSpace(cur)
			if ct == "" {
				break
			}
			if len(paraLines) > 0 {
				if reExportFence.MatchString(cur) ||
					reExportHeading.MatchString(ct) ||
					reExportHR.MatchString(cur) ||
					strings.HasPrefix(ct, ">") ||
					reExportUL.MatchString(cur) ||
					reExportOL.MatchString(cur) ||
					(i+1 < n && strings.Contains(cur, "|") && isTableDelimiterLine(lines[i+1])) {
					break
				}
			}
			paraLines = append(paraLines, ct)
			i++
		}
		blocks = append(blocks, exportBlock{
			Kind: blockParagraph,
			Runs: parseInlineMarkdown(strings.Join(paraLines, " ")),
		})
	}

	return blocks
}

func isAllChar(s string, ch byte) bool {
	if len(s) == 0 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] != ch {
			return false
		}
	}
	return true
}

// stripClosingHeadingHashes removes an optional CommonMark ATX closing hash
// sequence (one or more '#' preceded by space/tab and followed only by
// spaces/tabs), preserving literal hashes such as "C#" or "F#".
func stripClosingHeadingHashes(raw string) string {
	s := strings.TrimRight(strings.TrimSpace(raw), " \t")
	if s == "" {
		return ""
	}
	end := len(s)
	for end > 0 && s[end-1] == '#' {
		end--
	}
	if end == len(s) {
		return s
	}
	if end == 0 {
		return ""
	}
	if s[end-1] == ' ' || s[end-1] == '\t' {
		return strings.TrimRight(s[:end], " \t")
	}
	return s
}

func parseListBlock(lines []string, start int, ordered bool) (exportBlock, int) {
	blk := exportBlock{
		Kind:    blockList,
		Ordered: ordered,
	}
	i := start
	n := len(lines)

	for i < n {
		line := lines[i]
		if strings.TrimSpace(line) == "" {
			// Check if the next non-empty line continues the same list type
			if i+1 < n {
				next := lines[i+1]
				if (!ordered && reExportUL.MatchString(next)) || (ordered && reExportOL.MatchString(next)) {
					i++
					continue
				}
			}
			break
		}
		if reExportHR.MatchString(line) {
			break
		}

		var indentStr, body string
		if !ordered {
			m := reExportUL.FindStringSubmatch(line)
			if m == nil {
				break
			}
			indentStr = m[1]
			body = m[2]
		} else {
			m := reExportOL.FindStringSubmatch(line)
			if m == nil {
				break
			}
			indentStr = m[1]
			body = m[3]
		}

		indent := len(strings.ReplaceAll(indentStr, "\t", "  ")) / 2
		item := listItem{Indent: indent}
		if !ordered {
			if tm := reExportTask.FindStringSubmatch(body); tm != nil {
				item.HasTask = true
				item.TaskDone = tm[1] == "x" || tm[1] == "X"
				body = tm[2]
			}
		}
		item.Runs = parseInlineMarkdown(strings.TrimSpace(body))
		blk.Items = append(blk.Items, item)
		i++
	}

	return blk, i
}

func splitTableRow(line string) []string {
	s := strings.TrimSpace(line)
	s = strings.TrimPrefix(s, "|")
	if strings.HasSuffix(s, "|") && !strings.HasSuffix(s, `\|`) {
		s = s[:len(s)-1]
	}

	var cells []string
	var cur strings.Builder
	escaped := false
	inCode := false
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if escaped {
			if ch == '|' {
				cur.WriteByte('|')
			} else {
				cur.WriteByte('\\')
				cur.WriteByte(ch)
			}
			escaped = false
			continue
		}
		if ch == '\\' {
			escaped = true
			continue
		}
		if ch == '`' {
			inCode = !inCode
			cur.WriteByte(ch)
			continue
		}
		if ch == '|' && !inCode {
			cells = append(cells, strings.TrimSpace(cur.String()))
			cur.Reset()
			continue
		}
		cur.WriteByte(ch)
	}
	if escaped {
		cur.WriteByte('\\')
	}
	cells = append(cells, strings.TrimSpace(cur.String()))
	return cells
}

func isTableDelimiterLine(line string) bool {
	trimmed := strings.TrimSpace(line)
	if !strings.Contains(trimmed, "-") || !strings.Contains(trimmed, "|") {
		return false
	}
	cells := splitTableRow(trimmed)
	if len(cells) == 0 {
		return false
	}
	for _, cell := range cells {
		c := strings.TrimSpace(cell)
		if c == "" {
			return false
		}
		c = strings.TrimPrefix(c, ":")
		c = strings.TrimSuffix(c, ":")
		if len(c) < 1 || !isAllChar(c, '-') {
			return false
		}
	}
	return true
}

func parseGFMTable(lines []string, start int) (*exportTable, int) {
	headerRaw := splitTableRow(lines[start])
	delimRaw := splitTableRow(lines[start+1])
	if len(headerRaw) == 0 || len(delimRaw) == 0 {
		return nil, start
	}

	colCount := len(headerRaw)
	if len(delimRaw) > colCount {
		colCount = len(delimRaw)
	}

	alignments := make([]tableAlign, colCount)
	for c := 0; c < colCount; c++ {
		if c < len(delimRaw) {
			d := strings.TrimSpace(delimRaw[c])
			left := strings.HasPrefix(d, ":")
			right := strings.HasSuffix(d, ":")
			switch {
			case left && right:
				alignments[c] = alignCenter
			case right:
				alignments[c] = alignRight
			default:
				alignments[c] = alignLeft
			}
		}
	}

	headers := make([][]inlineRun, colCount)
	for c := 0; c < colCount; c++ {
		if c < len(headerRaw) {
			headers[c] = parseInlineMarkdown(headerRaw[c])
		}
	}

	var rows [][][]inlineRun
	i := start + 2
	for i < len(lines) {
		trimmed := strings.TrimSpace(lines[i])
		if trimmed == "" || !strings.Contains(trimmed, "|") {
			break
		}
		rawCells := splitTableRow(lines[i])
		row := make([][]inlineRun, colCount)
		for c := 0; c < colCount; c++ {
			if c < len(rawCells) {
				row[c] = parseInlineMarkdown(rawCells[c])
			}
		}
		rows = append(rows, row)
		i++
	}

	return &exportTable{
		Headers:    headers,
		Alignments: alignments,
		Rows:       rows,
	}, i
}

// parseInlineMarkdown parses bold, italic, strikethrough, inline code, links,
// images, and backslash escapes into a flat slice of styled inlineRun spans.
func parseInlineMarkdown(s string) []inlineRun {
	return parseInlineWithStyle(s, inlineRun{})
}

func parseInlineWithStyle(s string, base inlineRun) []inlineRun {
	var runs []inlineRun
	var buf strings.Builder

	flush := func() {
		if buf.Len() > 0 {
			r := base
			r.Text = buf.String()
			runs = append(runs, r)
			buf.Reset()
		}
	}

	n := len(s)
	i := 0
	for i < n {
		// Backslash escape
		if s[i] == '\\' && i+1 < n && isEscapableASCII(s[i+1]) {
			buf.WriteByte(s[i+1])
			i += 2
			continue
		}

		// Inline code (`...`)
		if s[i] == '`' {
			ticks := 0
			for i+ticks < n && s[i+ticks] == '`' {
				ticks++
			}
			delim := s[i : i+ticks]
			if end := strings.Index(s[i+ticks:], delim); end >= 0 {
				flush()
				code := s[i+ticks : i+ticks+end]
				if len(code) >= 2 && code[0] == ' ' && code[len(code)-1] == ' ' && strings.TrimSpace(code) != "" {
					code = code[1 : len(code)-1]
				}
				r := base
				r.Code = true
				r.Text = code
				runs = append(runs, r)
				i += ticks + end + ticks
				continue
			}
		}

		// Image ![alt](url) -> render alt text (or url if empty)
		if s[i] == '!' && i+1 < n && s[i+1] == '[' {
			if label, url, nextIdx, ok := parseMarkdownLink(s, i+1); ok {
				flush()
				text := label
				if text == "" {
					text = url
				}
				r := base
				r.Italic = true
				r.Link = url
				r.Text = text
				runs = append(runs, r)
				i = nextIdx
				continue
			}
		}

		// Link [label](url)
		if s[i] == '[' {
			if label, url, nextIdx, ok := parseMarkdownLink(s, i); ok {
				flush()
				linkStyle := base
				linkStyle.Link = url
				sub := parseInlineWithStyle(label, linkStyle)
				if len(sub) == 0 {
					linkStyle.Text = url
					runs = append(runs, linkStyle)
				} else {
					runs = append(runs, sub...)
				}
				i = nextIdx
				continue
			}
		}

		// Bold+Italic (*** or ___)
		if i+2 < n && ((s[i] == '*' && s[i+1] == '*' && s[i+2] == '*') || (s[i] == '_' && s[i+1] == '_' && s[i+2] == '_')) {
			delim := s[i : i+3]
			if end := findClosingDelim(s, i+3, delim); end > i+3 {
				flush()
				st := base
				st.Bold = true
				st.Italic = true
				runs = append(runs, parseInlineWithStyle(s[i+3:end], st)...)
				i = end + 3
				continue
			}
		}

		// Bold (** or __)
		if i+1 < n && ((s[i] == '*' && s[i+1] == '*') || (s[i] == '_' && s[i+1] == '_')) {
			delim := s[i : i+2]
			if end := findClosingDelim(s, i+2, delim); end > i+2 {
				flush()
				st := base
				st.Bold = true
				runs = append(runs, parseInlineWithStyle(s[i+2:end], st)...)
				i = end + 2
				continue
			}
		}

		// Strikethrough (~~)
		if i+1 < n && s[i] == '~' && s[i+1] == '~' {
			if end := findClosingDelim(s, i+2, "~~"); end > i+2 {
				flush()
				st := base
				st.Strike = true
				runs = append(runs, parseInlineWithStyle(s[i+2:end], st)...)
				i = end + 2
				continue
			}
		}

		// Italic (* or _)
		if s[i] == '*' || (s[i] == '_' && (i == 0 || !isWordChar(s[i-1]))) {
			if end := findClosingSingleDelim(s, i+1, s[i]); end > i+1 {
				flush()
				st := base
				st.Italic = true
				runs = append(runs, parseInlineWithStyle(s[i+1:end], st)...)
				i = end + 1
				continue
			}
		}

		buf.WriteByte(s[i])
		i++
	}

	flush()
	if len(runs) == 0 && s == "" {
		return nil
	}
	return runs
}

func isEscapableASCII(b byte) bool {
	return strings.IndexByte("\\`*_{}[]()#+-.!|~>", b) >= 0
}

func isWordChar(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9')
}

func findClosingDelim(s string, from int, delim string) int {
	for idx := from; idx+len(delim) <= len(s); idx++ {
		if s[idx] == '\\' {
			idx++
			continue
		}
		if s[idx:idx+len(delim)] == delim {
			return idx
		}
	}
	return -1
}

func findClosingSingleDelim(s string, from int, ch byte) int {
	if from < len(s) && s[from] == ' ' {
		return -1
	}
	for idx := from; idx < len(s); idx++ {
		if s[idx] == '\\' {
			idx++
			continue
		}
		if s[idx] == ch {
			if idx > from && s[idx-1] == ' ' {
				continue
			}
			if ch == '_' && idx+1 < len(s) && isWordChar(s[idx+1]) {
				continue
			}
			return idx
		}
	}
	return -1
}

func parseMarkdownLink(s string, openBracket int) (label, url string, nextIdx int, ok bool) {
	depth := 0
	closeBracket := -1
	for i := openBracket; i < len(s); i++ {
		if s[i] == '\\' {
			i++
			continue
		}
		if s[i] == '[' {
			depth++
		} else if s[i] == ']' {
			depth--
			if depth == 0 {
				closeBracket = i
				break
			}
		}
	}
	if closeBracket < 0 || closeBracket+1 >= len(s) || s[closeBracket+1] != '(' {
		return "", "", 0, false
	}

	parenDepth := 0
	closeParen := -1
	for i := closeBracket + 1; i < len(s); i++ {
		if s[i] == '\\' {
			i++
			continue
		}
		if s[i] == '(' {
			parenDepth++
		} else if s[i] == ')' {
			parenDepth--
			if parenDepth == 0 {
				closeParen = i
				break
			}
		}
	}
	if closeParen < 0 {
		return "", "", 0, false
	}

	label = s[openBracket+1 : closeBracket]
	rawTarget := strings.TrimSpace(s[closeBracket+2 : closeParen])
	// Strip optional title in quotes after URL
	if space := strings.IndexAny(rawTarget, " \t"); space > 0 {
		rawTarget = rawTarget[:space]
	}
	rawTarget = strings.Trim(rawTarget, "<>")
	return label, rawTarget, closeParen + 1, true
}
