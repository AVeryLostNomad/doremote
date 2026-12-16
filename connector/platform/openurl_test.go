package platform

import (
	"strings"
	"testing"
)

func TestWebURL(t *testing.T) {
	for _, ok := range []string{
		"https://www.google.com",
		"http://example.com/a b?q=ramen&x=1#frag",
		"https://example.com:8443/path",
	} {
		if _, err := webURL(ok); err != nil {
			t.Errorf("webURL(%q) rejected: %v", ok, err)
		}
	}
	for _, bad := range []string{
		"",
		"google.com",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"ms-settings:display",
		"https://",
		"https:///no-host",
		"-a Calculator",
		"https://example.com/" + strings.Repeat("a", maxURLLen),
	} {
		if got, err := webURL(bad); err == nil {
			t.Errorf("webURL(%q) = %q, want an error", bad, got)
		}
	}
}
