package platform

import (
	"unicode"
	"unicode/utf16"
)

// typedUTF16 prepares text for TypeText as UTF-16 code units: "\r\n" becomes "\n", "\n" and
// "\t" stay (the platforms press Return and Tab for them) and other control characters are
// dropped.
func typedUTF16(text string) []uint16 {
	out := make([]uint16, 0, len(text))
	for i, r := range text {
		switch {
		case r == '\n' || r == '\t':
		case r == '\r' && i+1 < len(text) && text[i+1] == '\n':
			continue
		case unicode.IsControl(r):
			continue
		}
		out = utf16.AppendRune(out, r)
	}
	return out
}
