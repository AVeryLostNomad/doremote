package platform

import (
	"bytes"
	"image/jpeg"
	"slices"
	"testing"
)

func solidBGRA(w, h, stride int, b, g, r byte) []byte {
	buf := make([]byte, stride*h)
	for y := range h {
		for x := range w {
			copy(buf[y*stride+4*x:], []byte{b, g, r, 0}) // alpha 0, as GDI leaves it
		}
	}
	return buf
}

func TestShotJPEG(t *testing.T) {
	for _, tc := range []struct {
		name         string
		w, h         int
		wantW, wantH int
	}{
		{"wider than box", 3000, 1000, 1920, 640},
		{"taller than box", 2560, 2160, 1280, 1080},
		{"4K", 3840, 2160, 1920, 1080},
		{"exactly fitting", 1920, 1080, 1920, 1080},
		{"smaller", 801, 601, 801, 601},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const b, g, r = 30, 120, 220
			stride := 4*tc.w + 12 // padded rows
			jpg, w, h, err := shotJPEG(solidBGRA(tc.w, tc.h, stride, b, g, r), stride, tc.w, tc.h, 1920, 1080)
			if err != nil {
				t.Fatal(err)
			}
			if w != tc.wantW || h != tc.wantH {
				t.Fatalf("reported %dx%d, want %dx%d", w, h, tc.wantW, tc.wantH)
			}
			img, err := jpeg.Decode(bytes.NewReader(jpg))
			if err != nil {
				t.Fatal(err)
			}
			if got := img.Bounds().Size(); got.X != w || got.Y != h {
				t.Fatalf("JPEG is %v, reported %dx%d", got, w, h)
			}
			for _, p := range [][2]int{{0, 0}, {w / 2, h / 2}, {w - 1, h - 1}} {
				cr, cg, cb, _ := img.At(p[0], p[1]).RGBA()
				got := []int{int(cr >> 8), int(cg >> 8), int(cb >> 8)}
				for i, want := range []int{r, g, b} {
					if d := got[i] - want; d < -4 || d > 4 {
						t.Fatalf("pixel %v is RGB %v, want %v", p, got, []int{r, g, b})
					}
				}
			}
		})
	}
}

func TestScaleBGRAAveragesArea(t *testing.T) {
	// 4×2 picture: black and white columns alternating, shrunk 2× horizontally → mid grey.
	src := make([]byte, 4*4*2)
	for y := range 2 {
		for x := range 4 {
			if x%2 == 1 {
				copy(src[(y*4+x)*4:], []byte{255, 255, 255, 255})
			}
		}
	}
	img := scaleBGRA(src, 16, 4, 2, 2, 1)
	if img.Rect.Dx() != 2 || img.Rect.Dy() != 1 {
		t.Fatalf("scaled to %v, want 2x1", img.Rect)
	}
	for x := range 2 {
		if c := img.RGBAAt(x, 0); c.R != 128 || c.G != 128 || c.B != 128 || c.A != 255 {
			t.Fatalf("pixel %d = %v, want opaque grey 128", x, c)
		}
	}
}

func TestNV12ToBGRARoundTrip(t *testing.T) {
	const w, h = 6, 4
	colors := [][3]byte{{0, 0, 0}, {255, 255, 255}, {30, 120, 220}, {200, 10, 90}}
	for _, c := range colors {
		src := solidBGRA(w, h, 4*w, c[0], c[1], c[2])
		y, uv := make([]byte, w*h), make([]byte, w*h/2)
		conv := newNV12Converter(1)
		conv.convert(y, w, uv, w, src, 4*w, w, h)
		conv.close()
		dst := make([]byte, 4*w*h)
		nv12ToBGRA(dst, 4*w, y, w, uv, w, w, h)
		for i := 0; i < len(dst); i += 4 {
			for ch := range 3 {
				if d := int(dst[i+ch]) - int(c[ch]); d < -2 || d > 2 {
					t.Fatalf("BGR %v came back as %v", c, dst[i:i+4])
				}
			}
			if dst[i+3] != 255 {
				t.Fatalf("alpha %d, want 255", dst[i+3])
			}
		}
	}
}

func TestTypedUTF16(t *testing.T) {
	got := typedUTF16("a\r\nb\rc\td\x00\x1b😀")
	want := []uint16{'a', '\n', 'b', 'c', '\t', 'd', 0xD83D, 0xDE00}
	if !slices.Equal(got, want) {
		t.Fatalf("got %x, want %x", got, want)
	}
}
