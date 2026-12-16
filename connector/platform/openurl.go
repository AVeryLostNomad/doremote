package platform

import (
	"context"
	"errors"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"time"
)

// maxURLLen bounds addresses handed to the OS.
const maxURLLen = 2048

// webURL returns raw in normalised form if it is an absolute http or https address, the only
// kind OpenURL hands to the OS: other schemes can start arbitrary applications.
func webURL(raw string) (string, error) {
	if len(raw) > maxURLLen {
		return "", errors.New("address too long")
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", errors.New("not an http or https address")
	}
	return u.String(), nil
}

// OpenURL opens an http(s) address in the user's default browser, in a window that is already
// open if there is one.
func OpenURL(raw string) error {
	addr, err := webURL(raw)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	switch runtime.GOOS {
	case "darwin":
		return exec.CommandContext(ctx, "/usr/bin/open", addr).Run()
	case "windows":
		// The address is a single argument to the URL handler, never parsed by a shell.
		rundll := filepath.Join(os.Getenv("SystemRoot"), "System32", "rundll32.exe")
		return exec.CommandContext(ctx, rundll, "url.dll,FileProtocolHandler", addr).Run()
	}
	return errors.New("opening addresses is not supported on " + runtime.GOOS)
}
