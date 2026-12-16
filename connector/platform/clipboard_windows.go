//go:build windows

package platform

import (
	"fmt"
	"runtime"
	"time"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	modKernel32 = windows.NewLazySystemDLL("kernel32.dll")

	procOpenClipboard              = modUser32.NewProc("OpenClipboard")
	procCloseClipboard             = modUser32.NewProc("CloseClipboard")
	procEmptyClipboard             = modUser32.NewProc("EmptyClipboard")
	procGetClipboardData           = modUser32.NewProc("GetClipboardData")
	procSetClipboardData           = modUser32.NewProc("SetClipboardData")
	procGetClipboardSequenceNumber = modUser32.NewProc("GetClipboardSequenceNumber")

	procGlobalAlloc  = modKernel32.NewProc("GlobalAlloc")
	procGlobalFree   = modKernel32.NewProc("GlobalFree")
	procGlobalLock   = modKernel32.NewProc("GlobalLock")
	procGlobalUnlock = modKernel32.NewProc("GlobalUnlock")
	procGlobalSize   = modKernel32.NewProc("GlobalSize")
)

const (
	cfUnicodeText = 13
	gmemMoveable  = 0x0002
	// Other applications hold the clipboard open briefly while they read or write it.
	clipboardOpenAttempts = 10
	clipboardRetryDelay   = 10 * time.Millisecond
)

// ClipboardSeq returns the clipboard sequence number, which changes whenever its contents do.
func ClipboardSeq() uint64 {
	r, _, _ := procGetClipboardSequenceNumber.Call()
	return uint64(uint32(r))
}

// ClipboardText returns the clipboard's text, or "" when it holds none.
func ClipboardText() (string, error) {
	// The clipboard is opened by the calling thread; it must close it too.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := openClipboard(); err != nil {
		return "", err
	}
	defer procCloseClipboard.Call()
	h, _, _ := procGetClipboardData.Call(cfUnicodeText)
	if h == 0 {
		return "", nil
	}
	p, _, err := procGlobalLock.Call(h)
	if p == 0 {
		return "", fmt.Errorf("GlobalLock: %w", err)
	}
	defer procGlobalUnlock.Call(h)
	size, _, _ := procGlobalSize.Call(h)
	return windows.UTF16ToString(unsafe.Slice((*uint16)(handlePointer(p)), size/2)), nil
}

// SetClipboardText replaces the clipboard's contents with text.
func SetClipboardText(text string) error {
	u := append(utf16.Encode([]rune(text)), 0)
	h, _, err := procGlobalAlloc.Call(gmemMoveable, uintptr(2*len(u)))
	if h == 0 {
		return fmt.Errorf("GlobalAlloc: %w", err)
	}
	// Until SetClipboardData succeeds the memory is ours to free; afterwards the system owns it.
	owned := true
	defer func() {
		if owned {
			procGlobalFree.Call(h)
		}
	}()
	p, _, err := procGlobalLock.Call(h)
	if p == 0 {
		return fmt.Errorf("GlobalLock: %w", err)
	}
	copy(unsafe.Slice((*uint16)(handlePointer(p)), len(u)), u)
	procGlobalUnlock.Call(h)

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := openClipboard(); err != nil {
		return err
	}
	defer procCloseClipboard.Call()
	if r, _, err := procEmptyClipboard.Call(); r == 0 {
		return fmt.Errorf("EmptyClipboard: %w", err)
	}
	if r, _, err := procSetClipboardData.Call(cfUnicodeText, h); r == 0 {
		return fmt.Errorf("SetClipboardData: %w", err)
	}
	owned = false
	return nil
}

// openClipboard opens the clipboard on the calling (locked) thread, retrying while another
// application has it open.
func openClipboard() error {
	var err error
	for i := range clipboardOpenAttempts {
		if i > 0 {
			time.Sleep(clipboardRetryDelay)
		}
		var r uintptr
		if r, _, err = procOpenClipboard.Call(0); r != 0 {
			return nil
		}
	}
	return fmt.Errorf("OpenClipboard: %w", err)
}

// handlePointer turns a pointer returned by a system call into an unsafe.Pointer. The memory
// is not Go's, so the conversion is valid; going through memory keeps vet's uintptr check quiet.
func handlePointer(p uintptr) unsafe.Pointer { return *(*unsafe.Pointer)(unsafe.Pointer(&p)) }
