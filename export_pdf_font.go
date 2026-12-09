package main

import (
	"bytes"
	"compress/zlib"
	_ "embed"
	"encoding/binary"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"unicode/utf16"
)

//go:embed frontend/public/Inter-Medium.ttf
var embeddedInterTTF []byte

// ttfFont holds parsed metrics and raw standalone TTF bytes for PDF Type0/CIDFontType2 embedding.
type ttfFont struct {
	postScriptName string
	rawTTF         []byte
	unitsPerEm     uint16
	ascent         int16
	descent        int16
	bbox           [4]int16 // xMin, yMin, xMax, yMax
	numGlyphs      uint16
	widths         []uint16 // advanceWidth per GID (font units)
	cmap           map[rune]uint16
}

func (f *ttfFont) glyphID(r rune) uint16 {
	if f == nil {
		return 0
	}
	return f.cmap[r]
}

// widthPDFUnits returns the advance width of gid scaled to 1000-unit PDF glyph space.
func (f *ttfFont) widthPDFUnits(gid uint16) int {
	if f == nil || f.unitsPerEm == 0 {
		return 500
	}
	idx := int(gid)
	if idx >= len(f.widths) {
		if len(f.widths) == 0 {
			return 500
		}
		idx = len(f.widths) - 1
	}
	return int(math.Round(float64(f.widths[idx]) * 1000.0 / float64(f.unitsPerEm)))
}

func (f *ttfFont) runeWidthPt(r rune, fontSize float64) float64 {
	gid := f.glyphID(r)
	return float64(f.widthPDFUnits(gid)) * fontSize / 1000.0
}

type ttfTableEntry struct {
	tag    string
	offset uint32
	length uint32
}

// parseTTF parses a standalone TrueType (.ttf) or extracts font #0 from a
// TrueType Collection (.ttc) into a standalone TTF suitable for PDF /FontFile2.
func parseTTF(data []byte, fallbackName string) (*ttfFont, error) {
	if len(data) < 12 {
		return nil, errors.New("ttf data too short")
	}

	raw := data
	fontOffset := uint32(0)
	if string(data[0:4]) == "ttcf" {
		if len(data) < 16 {
			return nil, errors.New("ttc header too short")
		}
		numFonts := binary.BigEndian.Uint32(data[8:12])
		if numFonts == 0 {
			return nil, errors.New("ttc contains no fonts")
		}
		fontOffset = binary.BigEndian.Uint32(data[12:16])
		extracted, err := extractTTFFromTTC(data, fontOffset)
		if err != nil {
			return nil, err
		}
		raw = extracted
		fontOffset = 0
	}

	if int(fontOffset)+12 > len(raw) {
		return nil, errors.New("sfnt header out of range")
	}
	sfntTag := binary.BigEndian.Uint32(raw[fontOffset : fontOffset+4])
	// Accept TrueType outlines (0x00010000 or 'true'). Reject CFF ('OTTO') since
	// PDF CIDFontType2 /FontFile2 requires TrueType glyf outlines.
	if sfntTag != 0x00010000 && sfntTag != 0x74727565 {
		return nil, fmt.Errorf("unsupported sfnt tag 0x%08x (not TrueType)", sfntTag)
	}

	numTables := int(binary.BigEndian.Uint16(raw[fontOffset+4 : fontOffset+6]))
	if int(fontOffset)+12+numTables*16 > len(raw) {
		return nil, errors.New("sfnt table directory truncated")
	}

	tables := make(map[string]ttfTableEntry, numTables)
	for i := 0; i < numTables; i++ {
		base := int(fontOffset) + 12 + i*16
		tag := string(raw[base : base+4])
		off := binary.BigEndian.Uint32(raw[base+8 : base+12])
		length := binary.BigEndian.Uint32(raw[base+12 : base+16])
		if uint64(off)+uint64(length) > uint64(len(raw)) {
			return nil, fmt.Errorf("ttf table %q out of bounds", tag)
		}
		tables[tag] = ttfTableEntry{tag: tag, offset: off, length: length}
	}

	sliceTable := func(tag string) ([]byte, error) {
		e, ok := tables[tag]
		if !ok {
			return nil, fmt.Errorf("missing required ttf table %q", tag)
		}
		return raw[e.offset : e.offset+e.length], nil
	}

	head, err := sliceTable("head")
	if err != nil || len(head) < 54 {
		return nil, errors.New("invalid head table")
	}
	hhea, err := sliceTable("hhea")
	if err != nil || len(hhea) < 36 {
		return nil, errors.New("invalid hhea table")
	}
	maxp, err := sliceTable("maxp")
	if err != nil || len(maxp) < 6 {
		return nil, errors.New("invalid maxp table")
	}
	hmtx, err := sliceTable("hmtx")
	if err != nil {
		return nil, errors.New("invalid hmtx table")
	}
	cmapData, err := sliceTable("cmap")
	if err != nil {
		return nil, errors.New("invalid cmap table")
	}

	unitsPerEm := binary.BigEndian.Uint16(head[18:20])
	if unitsPerEm == 0 {
		return nil, errors.New("unitsPerEm is 0")
	}
	bbox := [4]int16{
		int16(binary.BigEndian.Uint16(head[36:38])),
		int16(binary.BigEndian.Uint16(head[38:40])),
		int16(binary.BigEndian.Uint16(head[40:42])),
		int16(binary.BigEndian.Uint16(head[42:44])),
	}
	ascent := int16(binary.BigEndian.Uint16(hhea[4:6]))
	descent := int16(binary.BigEndian.Uint16(hhea[6:8]))
	numHMetrics := int(binary.BigEndian.Uint16(hhea[34:36]))
	numGlyphs := binary.BigEndian.Uint16(maxp[4:6])

	if numHMetrics == 0 || numHMetrics*4 > len(hmtx) {
		return nil, errors.New("invalid hmtx metrics")
	}
	widths := make([]uint16, numGlyphs)
	lastW := uint16(0)
	for g := 0; g < int(numGlyphs); g++ {
		if g < numHMetrics {
			lastW = binary.BigEndian.Uint16(hmtx[g*4 : g*4+2])
		}
		widths[g] = lastW
	}

	cmap, err := parseTTFCmap(cmapData)
	if err != nil {
		return nil, err
	}

	return &ttfFont{
		postScriptName: sanitizePDFName(fallbackName),
		rawTTF:         raw,
		unitsPerEm:     unitsPerEm,
		ascent:         ascent,
		descent:        descent,
		bbox:           bbox,
		numGlyphs:      numGlyphs,
		widths:         widths,
		cmap:           cmap,
	}, nil
}

// extractTTFFromTTC extracts a single standalone TrueType font at fontOffset
// from a TTC container, recomputing table offsets and checksums.
func extractTTFFromTTC(ttc []byte, fontOffset uint32) ([]byte, error) {
	if uint64(fontOffset)+12 > uint64(len(ttc)) {
		return nil, errors.New("ttc font offset out of bounds")
	}
	sfntTag := binary.BigEndian.Uint32(ttc[fontOffset : fontOffset+4])
	if sfntTag != 0x00010000 && sfntTag != 0x74727565 {
		return nil, fmt.Errorf("unsupported ttc sfnt tag 0x%08x", sfntTag)
	}
	numTables := int(binary.BigEndian.Uint16(ttc[fontOffset+4 : fontOffset+6]))
	if uint64(fontOffset)+12+uint64(numTables)*16 > uint64(len(ttc)) {
		return nil, errors.New("ttc table directory truncated")
	}

	type rawTbl struct {
		tag      [4]byte
		checksum uint32
		data     []byte
	}
	tbls := make([]rawTbl, 0, numTables)
	for i := 0; i < numTables; i++ {
		base := int(fontOffset) + 12 + i*16
		var tag [4]byte
		copy(tag[:], ttc[base:base+4])
		csum := binary.BigEndian.Uint32(ttc[base+4 : base+8])
		off := binary.BigEndian.Uint32(ttc[base+8 : base+12])
		length := binary.BigEndian.Uint32(ttc[base+12 : base+16])
		if uint64(off)+uint64(length) > uint64(len(ttc)) {
			return nil, errors.New("ttc table out of bounds")
		}
		tbls = append(tbls, rawTbl{
			tag:      tag,
			checksum: csum,
			data:     ttc[off : off+length],
		})
	}

	headerSize := 12 + numTables*16
	totalSize := headerSize
	for _, t := range tbls {
		totalSize += (len(t.data) + 3) &^ 3
	}

	out := make([]byte, totalSize)
	copy(out[0:12], ttc[fontOffset:fontOffset+12])
	curOffset := uint32(headerSize)
	for i, t := range tbls {
		dir := 12 + i*16
		copy(out[dir:dir+4], t.tag[:])
		binary.BigEndian.PutUint32(out[dir+4:dir+8], t.checksum)
		binary.BigEndian.PutUint32(out[dir+8:dir+12], curOffset)
		binary.BigEndian.PutUint32(out[dir+12:dir+16], uint32(len(t.data)))
		copy(out[curOffset:curOffset+uint32(len(t.data))], t.data)
		curOffset += uint32((len(t.data) + 3) &^ 3)
	}
	return out, nil
}

// parseTTFCmap parses Unicode cmap subtables (preferring format 12 for full
// Unicode including SMP/emoji, falling back to format 4 for BMP).
func parseTTFCmap(data []byte) (map[rune]uint16, error) {
	if len(data) < 4 {
		return nil, errors.New("cmap table too short")
	}
	numSubtables := int(binary.BigEndian.Uint16(data[2:4]))
	if 4+numSubtables*8 > len(data) {
		return nil, errors.New("cmap directory truncated")
	}

	var fmt12Off, fmt4Off uint32
	hasFmt12, hasFmt4 := false, false

	for i := 0; i < numSubtables; i++ {
		base := 4 + i*8
		platformID := binary.BigEndian.Uint16(data[base : base+2])
		encodingID := binary.BigEndian.Uint16(data[base+2 : base+4])
		subOff := binary.BigEndian.Uint32(data[base+4 : base+8])
		if int(subOff)+2 > len(data) {
			continue
		}
		isUnicode := platformID == 0 || (platformID == 3 && (encodingID == 1 || encodingID == 10))
		if !isUnicode {
			continue
		}
		format := binary.BigEndian.Uint16(data[subOff : subOff+2])
		if format == 12 && !hasFmt12 {
			fmt12Off = subOff
			hasFmt12 = true
		} else if format == 4 && !hasFmt4 {
			fmt4Off = subOff
			hasFmt4 = true
		}
	}

	if hasFmt12 {
		return parseCmapFormat12(data[fmt12Off:])
	}
	if hasFmt4 {
		return parseCmapFormat4(data[fmt4Off:])
	}
	return nil, errors.New("no supported Unicode cmap subtable found")
}

func parseCmapFormat12(sub []byte) (map[rune]uint16, error) {
	if len(sub) < 16 {
		return nil, errors.New("cmap format 12 too short")
	}
	numGroups := int(binary.BigEndian.Uint32(sub[12:16]))
	if 16+numGroups*12 > len(sub) {
		return nil, errors.New("cmap format 12 groups truncated")
	}
	m := make(map[rune]uint16, 4096)
	for i := 0; i < numGroups; i++ {
		base := 16 + i*12
		startChar := binary.BigEndian.Uint32(sub[base : base+4])
		endChar := binary.BigEndian.Uint32(sub[base+4 : base+8])
		startGID := binary.BigEndian.Uint32(sub[base+8 : base+12])
		if endChar > 0x10FFFF {
			endChar = 0x10FFFF
		}
		for ch := startChar; ch <= endChar; ch++ {
			gid := startGID + (ch - startChar)
			if gid > 0 && gid <= 0xFFFF {
				m[rune(ch)] = uint16(gid)
			}
		}
	}
	return m, nil
}

func parseCmapFormat4(sub []byte) (map[rune]uint16, error) {
	if len(sub) < 14 {
		return nil, errors.New("cmap format 4 too short")
	}
	segCount := int(binary.BigEndian.Uint16(sub[6:8])) / 2
	endCodesOff := 14
	startCodesOff := endCodesOff + segCount*2 + 2
	idDeltasOff := startCodesOff + segCount*2
	idRangeOff := idDeltasOff + segCount*2
	if idRangeOff+segCount*2 > len(sub) {
		return nil, errors.New("cmap format 4 segments truncated")
	}

	m := make(map[rune]uint16, 2048)
	for i := 0; i < segCount; i++ {
		endCode := binary.BigEndian.Uint16(sub[endCodesOff+i*2 : endCodesOff+i*2+2])
		startCode := binary.BigEndian.Uint16(sub[startCodesOff+i*2 : startCodesOff+i*2+2])
		idDelta := int16(binary.BigEndian.Uint16(sub[idDeltasOff+i*2 : idDeltasOff+i*2+2]))
		rangeOffsetPos := idRangeOff + i*2
		rangeOffset := binary.BigEndian.Uint16(sub[rangeOffsetPos : rangeOffsetPos+2])
		if startCode == 0xFFFF && endCode == 0xFFFF {
			break
		}
		for c := uint32(startCode); c <= uint32(endCode); c++ {
			var gid uint16
			if rangeOffset == 0 {
				gid = uint16(int32(c) + int32(idDelta))
			} else {
				glyphOff := rangeOffsetPos + int(rangeOffset) + int(c-uint32(startCode))*2
				if glyphOff+2 <= len(sub) {
					g := binary.BigEndian.Uint16(sub[glyphOff : glyphOff+2])
					if g != 0 {
						gid = uint16(int32(g) + int32(idDelta))
					}
				}
			}
			if gid != 0 {
				m[rune(c)] = gid
			}
		}
	}
	return m, nil
}

func sanitizePDFName(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return "BergamotFont"
	}
	return b.String()
}

// pdfFontRegistry caches parsed TrueType fonts across exports and tracks which
// fonts & glyphs are actually used in a given PDF document.
type pdfFontCache struct {
	mu    sync.Mutex
	fonts map[string]*ttfFont
}

var globalPDFFontCache = &pdfFontCache{
	fonts: make(map[string]*ttfFont),
}

func loadCachedTTF(cacheKey string, paths []string, embedded []byte) *ttfFont {
	globalPDFFontCache.mu.Lock()
	if f, ok := globalPDFFontCache.fonts[cacheKey]; ok {
		globalPDFFontCache.mu.Unlock()
		return f
	}
	globalPDFFontCache.mu.Unlock()

	var loaded *ttfFont
	for _, p := range paths {
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		if f, err := parseTTF(raw, cacheKey); err == nil {
			loaded = f
			break
		}
	}
	if loaded == nil && len(embedded) > 0 {
		if f, err := parseTTF(embedded, cacheKey); err == nil {
			loaded = f
		}
	}

	globalPDFFontCache.mu.Lock()
	globalPDFFontCache.fonts[cacheKey] = loaded
	globalPDFFontCache.mu.Unlock()
	return loaded
}

func systemFontCandidates(role string) []string {
	switch runtime.GOOS {
	case "windows":
		dir := `C:\Windows\Fonts\`
		switch role {
		case "regular":
			return []string{dir + "segoeui.ttf", dir + "arial.ttf", dir + "calibri.ttf"}
		case "bold":
			return []string{dir + "segoeuib.ttf", dir + "arialbd.ttf", dir + "calibrib.ttf"}
		case "italic":
			return []string{dir + "segoeuii.ttf", dir + "ariali.ttf", dir + "calibrii.ttf"}
		case "bolditalic":
			return []string{dir + "segoeuiz.ttf", dir + "arialbi.ttf", dir + "calibriz.ttf"}
		case "mono":
			return []string{dir + "consola.ttf", dir + "cour.ttf", dir + "lucon.ttf"}
		case "monobold":
			return []string{dir + "consolab.ttf", dir + "courbd.ttf"}
		case "cjk":
			return []string{dir + "YuGothR.ttc", dir + "msyh.ttc", dir + "msgothic.ttc", dir + "malgun.ttf", dir + "simsun.ttc"}
		case "symbol":
			return []string{dir + "seguiemj.ttf", dir + "seguisym.ttf"}
		}
	case "darwin":
		switch role {
		case "regular":
			return []string{"/System/Library/Fonts/Supplemental/Arial.ttf", "/System/Library/Fonts/Helvetica.ttc"}
		case "bold":
			return []string{"/System/Library/Fonts/Supplemental/Arial Bold.ttf", "/System/Library/Fonts/Helvetica.ttc"}
		case "italic":
			return []string{"/System/Library/Fonts/Supplemental/Arial Italic.ttf"}
		case "bolditalic":
			return []string{"/System/Library/Fonts/Supplemental/Arial Bold Italic.ttf"}
		case "mono":
			return []string{"/System/Library/Fonts/Supplemental/Courier New.ttf", "/System/Library/Fonts/Menlo.ttc"}
		case "monobold":
			return []string{"/System/Library/Fonts/Supplemental/Courier New Bold.ttf"}
		case "cjk":
			return []string{"/System/Library/Fonts/Hiragino Sans GB.ttc", "/System/Library/Fonts/Supplemental/Arial Unicode.ttf", "/System/Library/Fonts/AppleSDGothicNeo.ttc"}
		case "symbol":
			return []string{"/System/Library/Fonts/Apple Symbols.ttf", "/System/Library/Fonts/Supplemental/Arial Unicode.ttf"}
		}
	default: // linux & others
		switch role {
		case "regular":
			return []string{"/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf", "/usr/share/fonts/noto/NotoSans-Regular.ttf"}
		case "bold":
			return []string{"/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf", "/usr/share/fonts/noto/NotoSans-Bold.ttf"}
		case "italic":
			return []string{"/usr/share/fonts/truetype/dejavu/DejaVuSans-Oblique.ttf", "/usr/share/fonts/truetype/liberation/LiberationSans-Italic.ttf"}
		case "bolditalic":
			return []string{"/usr/share/fonts/truetype/dejavu/DejaVuSans-BoldOblique.ttf", "/usr/share/fonts/truetype/liberation/LiberationSans-BoldItalic.ttf"}
		case "mono":
			return []string{"/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf"}
		case "monobold":
			return []string{"/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf", "/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf"}
		case "cjk":
			return []string{"/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc", "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc"}
		case "symbol":
			return []string{"/usr/share/fonts/truetype/noto/NotoSansSymbols2-Regular.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"}
		}
	}
	return nil
}

// pdfFontSet manages the active Unicode TrueType fonts for a single PDF export.
type pdfFontSet struct {
	primary        map[pdfFontKey]*ttfFont
	fallbacks      []pdfFontKey
	usedGlyphs     map[pdfFontKey]map[uint16]rune // fontKey -> GID -> Unicode rune (for /W and /ToUnicode)
	usedOrder      []pdfFontKey
	loadedFall     map[string]bool
	missingRunes   map[rune]bool // Negative cache per export so repeated unmapped runes do not re-scan fonts
	dynamicNextID  int
	disableSysScan bool // Used in tests to simulate missing glyphs deterministically
	sysScanCount   int  // Count of full system-font scans performed (for testing)
}

const (
	pdfFontCJK    pdfFontKey = "F7"
	pdfFontSymbol pdfFontKey = "F8"
)

func newPDFFontSet() *pdfFontSet {
	inter := loadCachedTTF("Inter-Medium", nil, embeddedInterTTF)
	loadRole := func(name, role string) *ttfFont {
		f := loadCachedTTF(name, systemFontCandidates(role), embeddedInterTTF)
		if f == nil {
			return inter
		}
		return f
	}
	return &pdfFontSet{
		primary: map[pdfFontKey]*ttfFont{
			pdfFontRegular:    loadRole("Bergamot-Regular", "regular"),
			pdfFontBold:       loadRole("Bergamot-Bold", "bold"),
			pdfFontItalic:     loadRole("Bergamot-Italic", "italic"),
			pdfFontBoldItalic: loadRole("Bergamot-BoldItalic", "bolditalic"),
			pdfFontMono:       loadRole("Bergamot-Mono", "mono"),
			pdfFontMonoBold:   loadRole("Bergamot-MonoBold", "monobold"),
		},
		usedGlyphs:    make(map[pdfFontKey]map[uint16]rune),
		loadedFall:    make(map[string]bool),
		missingRunes:  make(map[rune]bool),
		dynamicNextID: 10,
	}
}

func systemFontDirectories() []string {
	switch runtime.GOOS {
	case "windows":
		return []string{`C:\Windows\Fonts`}
	case "darwin":
		return []string{"/System/Library/Fonts", "/Library/Fonts"}
	default:
		return []string{"/usr/share/fonts", "/usr/local/share/fonts"}
	}
}

var (
	sysFontPathsOnce sync.Once
	sysFontPaths     []string
)

func listSystemFontFiles() []string {
	sysFontPathsOnce.Do(func() {
		for _, dir := range systemFontDirectories() {
			_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
				if err != nil || d.IsDir() {
					return nil
				}
				ext := strings.ToLower(filepath.Ext(d.Name()))
				if ext == ".ttf" || ext == ".ttc" {
					sysFontPaths = append(sysFontPaths, path)
				}
				return nil
			})
		}
	})
	return sysFontPaths
}

type runeRange struct {
	start rune
	end   rune
}

type fontCoverageEntry struct {
	path   string
	ranges []runeRange // Sorted, merged contiguous rune ranges covered by this font
}

func (e *fontCoverageEntry) covers(r rune) bool {
	lo, hi := 0, len(e.ranges)-1
	for lo <= hi {
		mid := lo + (hi-lo)/2
		rg := e.ranges[mid]
		if r < rg.start {
			hi = mid - 1
		} else if r > rg.end {
			lo = mid + 1
		} else {
			return true
		}
	}
	return false
}

// extractTTFCmapRanges reads only the TrueType cmap table from raw TTF/TTC
// bytes and returns sorted, merged rune ranges without retaining raw font bytes.
func extractTTFCmapRanges(data []byte) ([]runeRange, error) {
	if len(data) < 12 {
		return nil, errors.New("ttf too short")
	}
	fontOffset := uint32(0)
	if string(data[0:4]) == "ttcf" {
		if len(data) < 16 || binary.BigEndian.Uint32(data[8:12]) == 0 {
			return nil, errors.New("invalid ttc")
		}
		fontOffset = binary.BigEndian.Uint32(data[12:16])
	}
	if uint64(fontOffset)+12 > uint64(len(data)) {
		return nil, errors.New("sfnt header out of range")
	}
	sfntTag := binary.BigEndian.Uint32(data[fontOffset : fontOffset+4])
	if sfntTag != 0x00010000 && sfntTag != 0x74727565 {
		return nil, errors.New("not TrueType")
	}
	numTables := int(binary.BigEndian.Uint16(data[fontOffset+4 : fontOffset+6]))
	if uint64(fontOffset)+12+uint64(numTables)*16 > uint64(len(data)) {
		return nil, errors.New("table directory truncated")
	}
	var cmapOff, cmapLen uint32
	found := false
	for i := 0; i < numTables; i++ {
		base := int(fontOffset) + 12 + i*16
		if string(data[base:base+4]) == "cmap" {
			cmapOff = binary.BigEndian.Uint32(data[base+8 : base+12])
			cmapLen = binary.BigEndian.Uint32(data[base+12 : base+16])
			found = true
			break
		}
	}
	if !found || uint64(cmapOff)+uint64(cmapLen) > uint64(len(data)) {
		return nil, errors.New("missing cmap")
	}
	cmap, err := parseTTFCmap(data[cmapOff : cmapOff+cmapLen])
	if err != nil || len(cmap) == 0 {
		return nil, errors.New("empty cmap")
	}
	runes := make([]rune, 0, len(cmap))
	for r := range cmap {
		runes = append(runes, r)
	}
	sort.Slice(runes, func(i, j int) bool { return runes[i] < runes[j] })
	ranges := make([]runeRange, 0, 64)
	cur := runeRange{start: runes[0], end: runes[0]}
	for _, r := range runes[1:] {
		if r == cur.end+1 {
			cur.end = r
		} else {
			ranges = append(ranges, cur)
			cur = runeRange{start: r, end: r}
		}
	}
	ranges = append(ranges, cur)
	return ranges, nil
}

var (
	sysFontIndexOnce       sync.Once
	sysFontIndex           []fontCoverageEntry
	sysFontIndexBuildCount int
)

// getSystemFontIndex builds a compact, process-wide cmap coverage index ONCE
// without retaining raw font bytes, so any number of distinct unsupported runes
// can be checked in O(log N) without rescanning or reparsing disk font files.
func getSystemFontIndex() []fontCoverageEntry {
	sysFontIndexOnce.Do(func() {
		sysFontIndexBuildCount++
		for _, p := range listSystemFontFiles() {
			raw, err := os.ReadFile(p)
			if err != nil {
				continue
			}
			ranges, err := extractTTFCmapRanges(raw)
			if err != nil || len(ranges) == 0 {
				continue
			}
			sysFontIndex = append(sysFontIndex, fontCoverageEntry{
				path:   p,
				ranges: ranges,
			})
		}
	})
	return sysFontIndex
}

const maxDynamicCachedFonts = 4

func (fs *pdfFontSet) searchSystemFontForRune(r rune) (pdfFontKey, *ttfFont, uint16) {
	if fs.disableSysScan || fs.missingRunes[r] {
		return "", nil, 0
	}
	// First check any dynamic fonts already attached to this fontSet.
	for _, k := range fs.fallbacks {
		if f := fs.primary[k]; f != nil {
			if gid := f.glyphID(r); gid != 0 {
				return k, f, gid
			}
		}
	}
	// Next check any previously matched dynamic fonts in the small process cache.
	globalPDFFontCache.mu.Lock()
	for k, f := range globalPDFFontCache.fonts {
		if !strings.HasPrefix(k, "sys:") || f == nil {
			continue
		}
		if gid := f.glyphID(r); gid != 0 {
			globalPDFFontCache.mu.Unlock()
			key := pdfFontKey(fmt.Sprintf("F%d", fs.dynamicNextID))
			fs.dynamicNextID++
			fs.primary[key] = f
			fs.fallbacks = append(fs.fallbacks, key)
			return key, f, gid
		}
	}
	globalPDFFontCache.mu.Unlock()

	// Look up r in the compact cmap-only coverage index (built once per process).
	idx := getSystemFontIndex()
	for i := range idx {
		if !idx[i].covers(r) {
			continue
		}
		p := idx[i].path
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		f, err := parseTTF(raw, "Bergamot-Fallback")
		if err != nil {
			continue
		}
		gid := f.glyphID(r)
		if gid == 0 {
			continue
		}
		globalPDFFontCache.mu.Lock()
		dynCount := 0
		for k := range globalPDFFontCache.fonts {
			if strings.HasPrefix(k, "sys:") {
				dynCount++
			}
		}
		if dynCount < maxDynamicCachedFonts {
			globalPDFFontCache.fonts["sys:"+p] = f
		}
		globalPDFFontCache.mu.Unlock()

		key := pdfFontKey(fmt.Sprintf("F%d", fs.dynamicNextID))
		fs.dynamicNextID++
		fs.primary[key] = f
		fs.fallbacks = append(fs.fallbacks, key)
		return key, f, gid
	}
	fs.missingRunes[r] = true
	return "", nil, 0
}

func (fs *pdfFontSet) ensureFallbackLoaded(key pdfFontKey, name, role string) *ttfFont {
	if f, ok := fs.primary[key]; ok {
		return f
	}
	if fs.loadedFall[role] {
		return nil
	}
	fs.loadedFall[role] = true
	f := loadCachedTTF(name, systemFontCandidates(role), nil)
	if f != nil {
		fs.primary[key] = f
		fs.fallbacks = append(fs.fallbacks, key)
	}
	return f
}

// resolveRune selects the best font (primary or lazy-loaded CJK/Symbol fallback)
// that actually has a glyph for r.
func (fs *pdfFontSet) resolveRune(preferred pdfFontKey, r rune) (pdfFontKey, *ttfFont, uint16) {
	if f := fs.primary[preferred]; f != nil {
		if gid := f.glyphID(r); gid != 0 {
			return preferred, f, gid
		}
	}
	// Try regular font if italic/mono lacks a glyph
	if preferred != pdfFontRegular {
		if f := fs.primary[pdfFontRegular]; f != nil {
			if gid := f.glyphID(r); gid != 0 {
				return pdfFontRegular, f, gid
			}
		}
	}
	// Lazy-load CJK fallback
	if cjk := fs.ensureFallbackLoaded(pdfFontCJK, "Bergamot-CJK", "cjk"); cjk != nil {
		if gid := cjk.glyphID(r); gid != 0 {
			return pdfFontCJK, cjk, gid
		}
	}
	// Lazy-load Symbol/Emoji fallback
	if sym := fs.ensureFallbackLoaded(pdfFontSymbol, "Bergamot-Symbol", "symbol"); sym != nil {
		if gid := sym.glyphID(r); gid != 0 {
			return pdfFontSymbol, sym, gid
		}
	}
	// Fallback to embedded Inter if system font missed a Latin/Greek/Cyrillic glyph
	if inter := loadCachedTTF("Inter-Medium", nil, embeddedInterTTF); inter != nil {
		if gid := inter.glyphID(r); gid != 0 {
			fs.primary["F9"] = inter
			return "F9", inter, gid
		}
	}
	// Broader scan of installed system TrueType fonts for rare scripts.
	if fk, f, gid := fs.searchSystemFontForRune(r); gid != 0 {
		return fk, f, gid
	}
	// No installed font contains a glyph for r.
	return preferred, fs.primary[preferred], 0
}

func missingGlyphPlaceholder(r rune) string {
	return fmt.Sprintf("[U+%04X]", r)
}

func (fs *pdfFontSet) measureText(text string, preferred pdfFontKey, size float64) float64 {
	total := 0.0
	for _, r := range text {
		_, f, gid := fs.resolveRune(preferred, r)
		if gid == 0 {
			// Measure the readable [U+XXXX] fallback rendered with /ActualText.
			fallback := missingGlyphPlaceholder(r)
			for _, fr := range fallback {
				_, ff, fgid := fs.resolveRune(preferred, fr)
				if ff != nil {
					total += float64(ff.widthPDFUnits(fgid)) * size / 1000.0
				} else {
					total += size * 0.55
				}
			}
			continue
		}
		if f != nil {
			total += float64(f.widthPDFUnits(gid)) * size / 1000.0
		} else {
			total += size * 0.55
		}
	}
	return total
}

type pdfEncodedChunk struct {
	fontKey    pdfFontKey
	hexGIDs    string
	width      float64
	actualText string // Non-empty when using PDF /Span /ActualText for a missing glyph
}

// encodeText splits text into contiguous font runs, records all used GIDs for
// /W and /ToUnicode generation, and returns PDF hex-encoded GID strings.
// If no installed font has a glyph for a rune, it emits a readable [U+XXXX]
// fallback wrapped in PDF /ActualText so copy-paste and search always recover
// the exact original character without colliding on .notdef (GID 0).
func (fs *pdfFontSet) encodeText(text string, preferred pdfFontKey, size float64) []pdfEncodedChunk {
	var chunks []pdfEncodedChunk
	var curKey pdfFontKey
	var hexBuf strings.Builder
	curW := 0.0

	flush := func() {
		if hexBuf.Len() > 0 {
			chunks = append(chunks, pdfEncodedChunk{
				fontKey: curKey,
				hexGIDs: hexBuf.String(),
				width:   curW,
			})
			hexBuf.Reset()
			curW = 0
		}
	}

	for _, r := range text {
		fk, f, gid := fs.resolveRune(preferred, r)
		if gid == 0 {
			flush()
			placeholder := missingGlyphPlaceholder(r)
			var pHex strings.Builder
			pW := 0.0
			var pKey pdfFontKey
			for _, pr := range placeholder {
				pfk, pf, pgid := fs.resolveRune(preferred, pr)
				if pKey == "" {
					pKey = pfk
				}
				if pgid != 0 {
					fs.recordGlyph(pfk, pgid, pr)
				}
				fmt.Fprintf(&pHex, "%04X", pgid)
				if pf != nil {
					pW += float64(pf.widthPDFUnits(pgid)) * size / 1000.0
				} else {
					pW += size * 0.55
				}
			}
			chunks = append(chunks, pdfEncodedChunk{
				fontKey:    pKey,
				hexGIDs:    pHex.String(),
				width:      pW,
				actualText: string(r),
			})
			continue
		}
		if fk != curKey && hexBuf.Len() > 0 {
			flush()
		}
		curKey = fk
		fs.recordGlyph(fk, gid, r)
		fmt.Fprintf(&hexBuf, "%04X", gid)
		if f != nil {
			curW += float64(f.widthPDFUnits(gid)) * size / 1000.0
		} else {
			curW += size * 0.55
		}
	}
	flush()
	return chunks
}

func (fs *pdfFontSet) recordGlyph(key pdfFontKey, gid uint16, r rune) {
	if gid == 0 {
		return
	}
	m, ok := fs.usedGlyphs[key]
	if !ok {
		m = make(map[uint16]rune)
		fs.usedGlyphs[key] = m
		fs.usedOrder = append(fs.usedOrder, key)
	}
	if _, exists := m[gid]; !exists {
		m[gid] = r
	}
}

// buildToUnicodeCMap builds a PDF ToUnicode CMap stream mapping each used GID
// to its UTF-16BE Unicode representation (including surrogate pairs for emoji).
func buildToUnicodeCMap(glyphs map[uint16]rune) []byte {
	gids := make([]uint16, 0, len(glyphs))
	for gid := range glyphs {
		gids = append(gids, gid)
	}
	sort.Slice(gids, func(i, j int) bool { return gids[i] < gids[j] })

	var b strings.Builder
	b.WriteString("/CIDInit /ProcSet findresource begin\n")
	b.WriteString("12 dict begin\n")
	b.WriteString("begincmap\n")
	b.WriteString("/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n")
	b.WriteString("/CMapName /Adobe-Identity-UCS def\n")
	b.WriteString("/CMapType 2 def\n")
	b.WriteString("1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n")

	// PDF spec limits each beginbfchar block to at most 100 entries.
	const chunkSize = 100
	for start := 0; start < len(gids); start += chunkSize {
		end := start + chunkSize
		if end > len(gids) {
			end = len(gids)
		}
		fmt.Fprintf(&b, "%d beginbfchar\n", end-start)
		for _, gid := range gids[start:end] {
			r := glyphs[gid]
			r1, r2 := utf16.EncodeRune(r)
			if r1 != 0xFFFD && r2 != 0xFFFD {
				fmt.Fprintf(&b, "<%04X> <%04X%04X>\n", gid, uint16(r1), uint16(r2))
			} else {
				fmt.Fprintf(&b, "<%04X> <%04X>\n", gid, uint16(r))
			}
		}
		b.WriteString("endbfchar\n")
	}

	b.WriteString("endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n")
	return []byte(b.String())
}

// buildWidthsArray builds a PDF CIDFont /W array for all used GIDs.
func buildWidthsArray(f *ttfFont, glyphs map[uint16]rune) string {
	gids := make([]uint16, 0, len(glyphs))
	for gid := range glyphs {
		gids = append(gids, gid)
	}
	sort.Slice(gids, func(i, j int) bool { return gids[i] < gids[j] })

	var b strings.Builder
	b.WriteString("[ ")
	for _, gid := range gids {
		fmt.Fprintf(&b, "%d [%d] ", gid, f.widthPDFUnits(gid))
	}
	b.WriteString("]")
	return b.String()
}

// encodePDFUnicodeString encodes a metadata/Info string as UTF-16BE with BOM
// in PDF hex string syntax so non-ASCII titles/authors render cleanly in PDF viewers.
func encodePDFUnicodeString(s string) string {
	var b strings.Builder
	b.WriteString("<FEFF")
	for _, r := range s {
		r1, r2 := utf16.EncodeRune(r)
		if r1 != 0xFFFD && r2 != 0xFFFD {
			fmt.Fprintf(&b, "%04X%04X", uint16(r1), uint16(r2))
		} else {
			fmt.Fprintf(&b, "%04X", uint16(r))
		}
	}
	b.WriteByte('>')
	return b.String()
}

func compressPDFStream(raw []byte) []byte {
	var compressed bytes.Buffer
	zw := zlib.NewWriter(&compressed)
	_, _ = zw.Write(raw)
	_ = zw.Close()
	return compressed.Bytes()
}
