package platform

/*
#cgo CFLAGS: -fobjc-arc
#cgo LDFLAGS: -framework Foundation -framework AppKit -framework CoreGraphics -framework ApplicationServices -framework ScreenCaptureKit -framework CoreMedia -framework CoreVideo -framework VideoToolbox
#include <stdlib.h>
#include "native_darwin.h"
*/
import "C"

import (
	"context"
	"errors"
	"fmt"
	"image"
	"math"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"
	"unsafe"
)

// Preflight checks Screen Recording and Accessibility permissions, prompting for missing ones.
func Preflight() error {
	perms := int(C.dr_preflight(1))
	var missing []string
	if perms&C.DR_PERM_SCREEN == 0 {
		missing = append(missing, "Screen Recording")
	}
	if perms&C.DR_PERM_INPUT == 0 {
		missing = append(missing, "Accessibility")
	}
	if len(missing) == 0 {
		return nil
	}
	return fmt.Errorf("grant %v permission to this app (or the terminal running it) in System Settings → Privacy & Security, then restart it", missing)
}

type darwinSession struct {
	// mu guards ptr: capture, encoder control and input hold it shared (they touch disjoint C
	// state), Close exclusively.
	mu       sync.RWMutex
	ptr      unsafe.Pointer
	isolated []uint32 // displays switched off for this session
	w, h     int
	// NextFrame state.
	buf     []byte
	frame   VideoFrame
	lastAt  time.Time // when the last frame was returned
	refines int       // refinements of the current picture returned so far
	wheelX  float64
	wheelY  float64
	held    map[string]bool
	btns    map[int]bool
}

// Start creates a CGVirtualDisplay, optionally switches other displays off, and starts capture.
func Start(opts Options) (Session, error) {
	if opts.Width <= 0 || opts.Height <= 0 {
		return nil, errors.New("invalid resolution")
	}
	errBuf := (*C.char)(C.malloc(512))
	defer C.free(unsafe.Pointer(errBuf))
	p := C.dr_start(C.int(opts.Width), C.int(opts.Height), errBuf, 512)
	if p == nil {
		return nil, errors.New(C.GoString(errBuf))
	}
	var w, h C.int
	C.dr_size(p, &w, &h)
	s := &darwinSession{ptr: p, w: int(w), h: int(h), held: map[string]bool{}, btns: map[int]bool{}}
	bitrate := opts.Bitrate
	if bitrate <= 0 {
		bitrate = int(float64(s.w*s.h) * MaxFrameRate * 0.05)
	}
	C.dr_set_bitrate(p, C.int(bitrate))

	if opts.Isolate {
		if err := s.isolate(uint32(C.dr_display_id(p))); err != nil {
			s.Close()
			return nil, err
		}
	}
	if C.dr_start_capture(p, errBuf, 512) == 0 {
		err := errors.New(C.GoString(errBuf))
		s.Close()
		return nil, err
	}
	return s, nil
}

func (s *darwinSession) isolate(virtual uint32) error {
	var others []uint32
	for _, id := range onlineDisplays() {
		if id != virtual {
			others = append(others, id)
		}
	}
	if len(others) == 0 {
		return nil
	}
	ensureGuard()
	if err := writeIsolationState(others); err != nil {
		return fmt.Errorf("recording display layout: %w", err)
	}
	if err := runDisplayCtl("isolate", virtual, others); err != nil {
		clearIsolationState()
		return err
	}
	s.isolated = others
	// Let WindowServer migrate windows onto the virtual display before capture starts.
	time.Sleep(300 * time.Millisecond)
	return nil
}

func onlineDisplays() []uint32 {
	ids := make([]uint32, C.DR_MAX_DISPLAYS)
	n := C.dr_list_displays((*C.uint32_t)(unsafe.Pointer(&ids[0])), C.int(len(ids)))
	return ids[:n]
}

// Recover re-enables displays left switched off by a connector that died mid-session.
func Recover() error {
	var ids []uint32
	found, err := readIsolationState(&ids)
	if err != nil || !found {
		return err
	}
	if err := runDisplayCtl("restore", 0, ids); err != nil {
		return err
	}
	clearIsolationState()
	return nil
}

// runDisplayCtl performs a display configuration transaction in a helper copy of this
// executable. Doing it in-process freezes CoreGraphics' view of the display list for the rest
// of the process's life, so later virtual displays would never appear to come online.
func runDisplayCtl(op string, target uint32, ids []uint32) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	args := []string{op, strconv.FormatUint(uint64(target), 10)}
	for _, id := range ids {
		args = append(args, strconv.FormatUint(uint64(id), 10))
	}
	cmd := exec.Command(exe)
	cmd.Env = append(os.Environ(), helperEnv+"="+helperDisplayCtl, displayCtlEnv+"="+strings.Join(args, " "))
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("display %s failed: %v: %s", op, err, strings.TrimSpace(string(out)))
	}
	return nil
}

// displayCtlMain is the helper side of runDisplayCtl.
func displayCtlMain() int {
	f := strings.Fields(os.Getenv(displayCtlEnv))
	if len(f) < 2 {
		fmt.Fprintln(os.Stderr, "bad display control request")
		return 2
	}
	target, _ := strconv.ParseUint(f[1], 10, 32)
	ids := make([]C.uint32_t, 0, len(f)-2)
	for _, s := range f[2:] {
		id, err := strconv.ParseUint(s, 10, 32)
		if err != nil {
			fmt.Fprintln(os.Stderr, "bad display id", s)
			return 2
		}
		ids = append(ids, C.uint32_t(id))
	}
	if len(ids) == 0 {
		return 0
	}
	switch f[0] {
	case "isolate":
		if rc := C.dr_display_isolate(C.uint32_t(target), &ids[0], C.int(len(ids))); rc < 0 {
			fmt.Fprintf(os.Stderr, "could not disable or mirror other displays (CGError %d)\n", -rc)
			return 1
		}
	case "restore":
		// Undo both possible isolation modes; each is a no-op for displays it doesn't apply to.
		e1 := C.dr_display_restore(C.DR_ISOLATION_DISABLED, &ids[0], C.int(len(ids)))
		e2 := C.dr_display_restore(C.DR_ISOLATION_MIRRORED, &ids[0], C.int(len(ids)))
		if e1 != 0 && e2 != 0 {
			fmt.Fprintf(os.Stderr, "re-enabling displays failed (CGError %d/%d)\n", e1, e2)
			return 1
		}
	default:
		fmt.Fprintln(os.Stderr, "unknown display control op", f[0])
		return 2
	}
	return 0
}

func (s *darwinSession) Size() (int, int) { return s.w, s.h }

var errClosed = errors.New("session closed")

func (s *darwinSession) NextFrame(ctx context.Context) (*VideoFrame, error) {
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		// Wait in short slices so ctx is honoured; the last slice before a due refinement
		// re-encodes the still picture when it times out.
		wait, refine := 100*time.Millisecond, false
		if s.refines < RefineFrames && !s.lastAt.IsZero() {
			if due := time.Until(s.lastAt.Add(RefineDelay)); due <= wait {
				wait, refine = max(due, 0), true
			}
		}
		s.mu.RLock()
		if s.ptr == nil {
			s.mu.RUnlock()
			return nil, errClosed
		}
		var v C.dr_video
		rc := C.dr_next_video(s.ptr, C.int((wait+time.Millisecond-1)/time.Millisecond), cbool(refine), &v)
		if rc == C.DR_VIDEO_FRAME {
			// Copy out under the lock: Close frees the C buffer, and callers may still be
			// sending the frame when another goroutine closes the session.
			s.buf = append(s.buf[:0], unsafe.Slice((*byte)(unsafe.Pointer(v.data)), int(v.len))...)
		}
		s.mu.RUnlock()
		switch rc {
		case C.DR_VIDEO_FRAME:
			s.lastAt = time.Now()
			if v.refined != 0 {
				s.refines++
			} else {
				s.refines = 0
			}
			s.frame = VideoFrame{Data: s.buf, Key: v.key != 0, Width: int(v.width), Height: int(v.height)}
			return &s.frame, nil
		case C.DR_VIDEO_TIMEOUT:
			continue
		case C.DR_VIDEO_STOPPED:
			return nil, errors.New("screen capture stopped")
		default:
			return nil, fmt.Errorf("H.264 encoder failed (OSStatus %d)", int(v.status))
		}
	}
}

func (s *darwinSession) RequestKeyframe() {
	s.with(func(p unsafe.Pointer) { C.dr_request_keyframe(p) })
}

func (s *darwinSession) SetBitrate(bps int) {
	s.with(func(p unsafe.Pointer) { C.dr_set_bitrate(p, C.int(bps)) })
}

func (s *darwinSession) with(fn func(p unsafe.Pointer)) error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.ptr == nil {
		return errClosed
	}
	fn(s.ptr)
	return nil
}

func (s *darwinSession) MouseMove(x, y int) error {
	x = clamp(x, 0, s.w-1)
	y = clamp(y, 0, s.h-1)
	return s.with(func(p unsafe.Pointer) { C.dr_mouse_move(p, C.int(x), C.int(y)) })
}

func (s *darwinSession) MouseButton(button int, down bool) error {
	if button < 0 || button > 2 {
		return nil
	}
	if down {
		s.btns[button] = true
	} else {
		delete(s.btns, button)
	}
	return s.with(func(p unsafe.Pointer) { C.dr_mouse_button(p, C.int(button), cbool(down)) })
}

func (s *darwinSession) Scroll(dx, dy float64) error {
	// Accumulate sub-pixel remainders so trackpad deltas aren't lost.
	s.wheelX += dx
	s.wheelY += dy
	ix, iy := math.Trunc(s.wheelX), math.Trunc(s.wheelY)
	s.wheelX -= ix
	s.wheelY -= iy
	if ix == 0 && iy == 0 {
		return nil
	}
	return s.with(func(p unsafe.Pointer) { C.dr_scroll(p, C.int(ix), C.int(iy)) })
}

func (s *darwinSession) Key(code string, down bool) error {
	kc, ok := macKeycodes[code]
	if !ok {
		return nil
	}
	if down {
		s.held[code] = true
	} else {
		delete(s.held, code)
	}
	return s.with(func(p unsafe.Pointer) { C.dr_key(p, C.int(kc), cbool(down)) })
}

func (s *darwinSession) TypeText(text string) error {
	units := typedUTF16(text)
	if len(units) == 0 {
		return nil
	}
	return s.with(func(p unsafe.Pointer) {
		C.dr_type_text(p, (*C.uint16_t)(unsafe.Pointer(&units[0])), C.int(len(units)))
	})
}

// CoreVideo pixel format types (FourCC).
const (
	cvPixelFormat32BGRA = 'B'<<24 | 'G'<<16 | 'R'<<8 | 'A'
	// NV12, video range: what startCapture asks ScreenCaptureKit for, with the BT.709 matrix.
	cvPixelFormat420v = '4'<<24 | '2'<<16 | '0'<<8 | 'v'
)

// Screenshot scales the picture ScreenCaptureKit delivered last. SCK delivers a picture on
// every screen change whether or not NextFrame is encoding, so it is current; reading it does
// not affect which frames NextFrame returns.
func (s *darwinSession) Screenshot(maxW, maxH int) ([]byte, int, int, error) {
	var img *image.RGBA
	var err error
	if e := s.with(func(p unsafe.Pointer) { img, err = latestPicture(p, maxW, maxH) }); e != nil {
		return nil, 0, 0, e
	}
	if err != nil {
		return nil, 0, 0, err
	}
	jpg, err := encodeJPEG(img)
	return jpg, img.Rect.Dx(), img.Rect.Dy(), err
}

// latestPicture converts the latest captured picture to RGBA fitting maxW×maxH.
func latestPicture(p unsafe.Pointer, maxW, maxH int) (*image.RGBA, error) {
	var pic C.dr_picture
	h := C.dr_picture_lock(p, &pic)
	if h == nil {
		return nil, errors.New("no screen picture captured yet")
	}
	defer C.dr_picture_unlock(h)
	w, ht := int(pic.width), int(pic.height)
	plane := func(i int) []byte {
		if pic.plane[i] == nil {
			return nil
		}
		return unsafe.Slice((*byte)(unsafe.Pointer(pic.plane[i])), int(pic.stride[i])*int(pic.rows[i]))
	}
	switch uint32(pic.format) {
	case cvPixelFormat32BGRA:
		if plane(0) == nil {
			return nil, errors.New("captured picture has no pixels")
		}
		return scaleBGRA(plane(0), int(pic.stride[0]), w, ht, maxW, maxH), nil
	case cvPixelFormat420v:
		y, uv := plane(0), plane(1)
		if y == nil || uv == nil {
			return nil, errors.New("captured picture has no pixels")
		}
		bgra := make([]byte, 4*w*ht)
		nv12ToBGRA(bgra, 4*w, y, int(pic.stride[0]), uv, int(pic.stride[1]), w, ht)
		return scaleBGRA(bgra, 4*w, w, ht, maxW, maxH), nil
	default:
		return nil, fmt.Errorf("captured picture has unsupported pixel format 0x%08x", uint32(pic.format))
	}
}

// ClipboardSeq returns the general pasteboard's change count.
func ClipboardSeq() uint64 { return uint64(C.dr_clipboard_seq()) }

// ClipboardText returns the general pasteboard's text, or "" when it holds none.
func ClipboardText() (string, error) {
	p := C.dr_clipboard_text()
	if p == nil {
		return "", nil
	}
	defer C.free(unsafe.Pointer(p))
	return C.GoString(p), nil
}

// SetClipboardText replaces the general pasteboard's contents with text.
func SetClipboardText(text string) error {
	cs := C.CString(text)
	defer C.free(unsafe.Pointer(cs))
	if C.dr_set_clipboard_text(cs, C.int(len(text))) == 0 {
		return errors.New("could not write the pasteboard")
	}
	return nil
}

func (s *darwinSession) ReleaseAll() error {
	for code := range s.held {
		if code == "CapsLock" {
			delete(s.held, code)
			continue
		}
		if err := s.Key(code, false); err != nil {
			return err
		}
	}
	for b := range s.btns {
		if err := s.MouseButton(b, false); err != nil {
			return err
		}
	}
	return nil
}

func (s *darwinSession) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ptr == nil {
		return nil
	}
	var err error
	if len(s.isolated) > 0 {
		// Bring the original displays back before the virtual one goes away, so WindowServer is
		// never left without a display.
		if err = runDisplayCtl("restore", 0, s.isolated); err == nil {
			waitOnline(s.isolated, 3*time.Second)
			clearIsolationState()
		}
		s.isolated = nil
	}
	C.dr_stop(s.ptr)
	s.ptr = nil
	return err
}

func waitOnline(ids []uint32, timeout time.Duration) {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		online := map[uint32]bool{}
		for _, id := range onlineDisplays() {
			online[id] = true
		}
		all := true
		for _, id := range ids {
			all = all && online[id]
		}
		if all {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func cbool(b bool) C.int {
	if b {
		return 1
	}
	return 0
}

func clamp(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}
