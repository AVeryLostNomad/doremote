//go:build !darwin && !windows

package platform

import (
	"errors"
	"runtime"
)

var errUnsupported = errors.New("doremote connector supports macOS and Windows only, not " + runtime.GOOS)

func Preflight() error { return errUnsupported }

func Recover() error { return nil }

func Start(Options) (Session, error) { return nil, errUnsupported }

func ClipboardSeq() uint64 { return 0 }

func ClipboardText() (string, error) { return "", errUnsupported }

func SetClipboardText(string) error { return errUnsupported }
