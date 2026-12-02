package core

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/tailcfg"
)

func (m *mockBackend) FileTargets(ctx context.Context) ([]apitype.FileTarget, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.fileTargets, nil
}

func (m *mockBackend) PushFile(ctx context.Context, target tailcfg.StableNodeID, size int64, name string, r io.Reader) error {
	b, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.pushed == nil {
		m.pushed = map[string][]byte{}
	}
	m.pushed[string(target)+"/"+name] = b
	m.pushedSize = size
	return nil
}

func (m *mockBackend) WaitingFiles(ctx context.Context) ([]apitype.WaitingFile, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []apitype.WaitingFile{}
	for n, b := range m.waiting {
		out = append(out, apitype.WaitingFile{Name: n, Size: int64(len(b))})
	}
	return out, nil
}

func (m *mockBackend) GetWaitingFile(ctx context.Context, name string) (io.ReadCloser, int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	b, ok := m.waiting[name]
	if !ok {
		return nil, 0, os.ErrNotExist
	}
	return io.NopCloser(bytes.NewReader(b)), int64(len(b)), nil
}

func (m *mockBackend) DeleteWaitingFile(ctx context.Context, name string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.waiting[name]; !ok {
		return errors.New("not found")
	}
	delete(m.waiting, name)
	return nil
}

func TestValidFileName(t *testing.T) {
	for _, n := range []string{"a.txt", "报告 v2.pdf", ".hidden"} {
		if !validFileName(n) {
			t.Errorf("%q should be valid", n)
		}
	}
	for _, n := range []string{"", ".", "..", "a/b", `a\b`, "a\x00b", "a\nb", strings.Repeat("x", 256), "\xff"} {
		if validFileName(n) {
			t.Errorf("%q should be invalid", n)
		}
	}
}

func TestFilesEndpoints(t *testing.T) {
	on := true
	mb := &mockBackend{
		fileTargets: []apitype.FileTarget{{Node: &tailcfg.Node{
			StableID: "nWin", Name: "win.tail1234.ts.net.", ComputedName: "win", Online: &on,
			Addresses: []netip.Prefix{netip.MustParsePrefix("100.64.0.2/32")},
			Hostinfo:  (&tailcfg.Hostinfo{OS: "windows"}).View(),
		}}, {Node: nil}},
		waiting: map[string][]byte{"hello.txt": []byte("hi there")},
	}
	inst, ready, err := Start(Config{Backend: mb, Version: "1.1.0"})
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer inst.Stop()
	client := &http.Client{Timeout: 5 * time.Second}
	base := "http://" + ready.Control
	do := func(method, path string, body io.Reader) (*http.Response, []byte) {
		t.Helper()
		req, _ := http.NewRequest(method, base+path, body)
		req.Header.Set("Authorization", "Bearer "+ready.Token)
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp, b
	}

	// 未带 token 拒绝
	resp, err := client.Get(base + "/files/targets")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", resp.StatusCode)
	}

	resp, b := do(http.MethodGet, "/files/targets", nil)
	if resp.StatusCode != 200 {
		t.Fatalf("targets: %d %s", resp.StatusCode, b)
	}
	var targets []FileTarget
	if err := json.Unmarshal(b, &targets); err != nil {
		t.Fatal(err)
	}
	if len(targets) != 1 || targets[0].ID != "nWin" || targets[0].Name != "win" || targets[0].IP != "100.64.0.2" || targets[0].OS != "windows" || targets[0].Online == nil || !*targets[0].Online {
		t.Fatalf("unexpected targets: %s", b)
	}

	if resp, _ := do(http.MethodPost, "/files/targets", nil); resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("POST targets: expected 405, got %d", resp.StatusCode)
	}

	q := url.Values{"target": {"nWin"}, "name": {"报告.pdf"}}
	resp, b = do(http.MethodPost, "/files/push?"+q.Encode(), strings.NewReader("pdf-bytes"))
	if resp.StatusCode != 200 {
		t.Fatalf("push: %d %s", resp.StatusCode, b)
	}
	if got := string(mb.pushed["nWin/报告.pdf"]); got != "pdf-bytes" || mb.pushedSize != int64(len("pdf-bytes")) {
		t.Fatalf("pushed %q size %d", got, mb.pushedSize)
	}

	bad := url.Values{"target": {"nWin"}, "name": {"../etc/passwd"}}
	if resp, _ := do(http.MethodPost, "/files/push?"+bad.Encode(), strings.NewReader("x")); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("bad name: expected 400, got %d", resp.StatusCode)
	}
	if resp, _ := do(http.MethodPost, "/files/push?name=a.txt", strings.NewReader("x")); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("no target: expected 400, got %d", resp.StatusCode)
	}

	resp, b = do(http.MethodGet, "/files/waiting", nil)
	if resp.StatusCode != 200 || !strings.Contains(string(b), `{"name":"hello.txt","size":8}`) {
		t.Fatalf("waiting: %d %s", resp.StatusCode, b)
	}

	resp, b = do(http.MethodGet, "/files/get?name=hello.txt", nil)
	if resp.StatusCode != 200 || string(b) != "hi there" || resp.Header.Get("Content-Length") != "8" {
		t.Fatalf("get: %d %q len=%s", resp.StatusCode, b, resp.Header.Get("Content-Length"))
	}
	if resp, _ := do(http.MethodGet, "/files/get?name=nope.txt", nil); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("get missing: expected 404, got %d", resp.StatusCode)
	}

	if resp, _ := do(http.MethodGet, "/files/delete?name=hello.txt", nil); resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("GET delete: expected 405, got %d", resp.StatusCode)
	}
	if resp, b := do(http.MethodPost, "/files/delete?name=hello.txt", nil); resp.StatusCode != 200 {
		t.Fatalf("delete: %d %s", resp.StatusCode, b)
	}
	if len(mb.waiting) != 0 {
		t.Fatalf("waiting not emptied: %v", mb.waiting)
	}
}
