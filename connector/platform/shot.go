package platform

import (
	"bytes"
	"image"
	"image/jpeg"
	"runtime"
	"sync"
)

// shotQuality is the JPEG quality of screenshots.
const shotQuality = 80

// fitSize returns w×h scaled to fit within maxW×maxH with its aspect ratio kept; a picture
// that already fits keeps its size.
func fitSize(w, h, maxW, maxH int) (int, int) {
	if w <= maxW && h <= maxH {
		return w, h
	}
	if w*maxH >= h*maxW { // width is the limiting side
		return maxW, min(max((h*maxW+w/2)/w, 1), maxH)
	}
	return min(max((w*maxH+h/2)/h, 1), maxW), maxH
}

// shotJPEG scales a w×h BGRA top-down picture (stride bytes per row) to fit maxW×maxH and
// encodes it as JPEG, returning the JPEG's dimensions.
func shotJPEG(src []byte, stride, w, h, maxW, maxH int) ([]byte, int, int, error) {
	img := scaleBGRA(src, stride, w, h, maxW, maxH)
	b, err := encodeJPEG(img)
	return b, img.Rect.Dx(), img.Rect.Dy(), err
}

func encodeJPEG(img *image.RGBA) ([]byte, error) {
	var buf bytes.Buffer
	buf.Grow(img.Rect.Dx() * img.Rect.Dy() / 4)
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: shotQuality}); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// scaleBGRA converts a w×h BGRA top-down picture (stride bytes per row, alpha ignored) into an
// opaque RGBA image fitting maxW×maxH (see fitSize). Shrinking averages each destination
// pixel's exact source area (box filter), which keeps thin strokes and small text legible.
func scaleBGRA(src []byte, stride, w, h, maxW, maxH int) *image.RGBA {
	dw, dh := fitSize(w, h, maxW, maxH)
	dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
	if dw == w && dh == h {
		inParallel(h, func(y0, y1 int) {
			for y := y0; y < y1; y++ {
				s := src[y*stride:][:4*w]
				d := dst.Pix[y*dst.Stride:][:4*w]
				for x := 0; x < len(s); x += 4 {
					d[x], d[x+1], d[x+2], d[x+3] = s[x+2], s[x+1], s[x], 0xff
				}
			}
		})
		return dst
	}

	fx, fy := newBoxFilter(w, dw), newBoxFilter(h, dh)
	inParallel(dh, func(y0, y1 int) {
		row := make([]uint32, 3*dw) // one source row scaled horizontally, weights 1/65536
		acc := make([]uint64, 3*dw) // destination row, weights 1/2^32
		for dy := y0; dy < y1; dy++ {
			clear(acc)
			for k, wy := range fy.weights(dy) {
				fx.scaleRow(row, src[(fy.first[dy]+k)*stride:][:4*w])
				for i, v := range row {
					acc[i] += uint64(wy) * uint64(v)
				}
			}
			d := dst.Pix[dy*dst.Stride:][:4*dw]
			for x := range dw {
				d[4*x] = uint8((acc[3*x] + 1<<31) >> 32)
				d[4*x+1] = uint8((acc[3*x+1] + 1<<31) >> 32)
				d[4*x+2] = uint8((acc[3*x+2] + 1<<31) >> 32)
				d[4*x+3] = 0xff
			}
		}
	})
	return dst
}

// boxFilter maps each of dst samples to the src samples its area covers, weighted by the
// covered fraction in 1/65536 units (each sample's weights sum to exactly 65536).
type boxFilter struct {
	first []int // first source sample of each destination sample
	off   []int // weights of destination sample d: w[off[d]:off[d+1]]
	w     []uint32
}

func newBoxFilter(src, dst int) boxFilter {
	f := boxFilter{first: make([]int, dst), off: make([]int, dst+1)}
	for d := range dst {
		// Destination sample d spans source coordinates [lo, hi) in units of 1/dst.
		lo, hi := d*src, (d+1)*src
		i0 := lo / dst
		f.first[d] = i0
		start := len(f.w)
		big, sum := start, uint32(0)
		for i := i0; i*dst < hi; i++ {
			wt := uint32((min(hi, (i+1)*dst) - max(lo, i*dst)) * 65536 / src)
			f.w = append(f.w, wt)
			sum += wt
			if wt > f.w[big] {
				big = len(f.w) - 1
			}
		}
		f.w[big] += 65536 - sum // rounding remainder
		f.off[d+1] = len(f.w)
	}
	return f
}

func (f *boxFilter) weights(d int) []uint32 { return f.w[f.off[d]:f.off[d+1]] }

// scaleRow scales one BGRA source row into RGB sums (×65536) of len(f.first) samples.
func (f *boxFilter) scaleRow(dst []uint32, src []byte) {
	for d := range f.first {
		var r, g, b uint32
		s := src[4*f.first[d]:]
		for k, wt := range f.weights(d) {
			p := s[4*k : 4*k+3 : 4*k+3]
			b += wt * uint32(p[0])
			g += wt * uint32(p[1])
			r += wt * uint32(p[2])
		}
		dst[3*d], dst[3*d+1], dst[3*d+2] = r, g, b
	}
}

// inParallel splits rows [0, n) into bands processed concurrently.
func inParallel(n int, fn func(y0, y1 int)) {
	workers := min(runtime.GOMAXPROCS(0), max(n/64, 1))
	if workers <= 1 {
		fn(0, n)
		return
	}
	var wg sync.WaitGroup
	for i := range workers {
		wg.Go(func() { fn(n*i/workers, n*(i+1)/workers) })
	}
	wg.Wait()
}
