package main

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

const sampleValidNetnsWindows = `package netns

import (
	"syscall"

	"tailscale.com/net/netmon"
	"tailscale.com/types/logger"
)

func control(logf logger.Logf, netMon *netmon.Monitor) func(network, address string, c syscall.RawConn) error {
	return func(network, address string, c syscall.RawConn) error {
		return controlC(logf, netMon, network, address, c)
	}
}

func controlC(logf logger.Logf, netMon *netmon.Monitor, network, address string, c syscall.RawConn) (err error) {
	return nil
}
`

func TestRewriteControlC_OK(t *testing.T) {
	out, err := rewriteControlC("netns_windows.go", []byte(sampleValidNetnsWindows), origFuncName, renamedFuncName)
	if err != nil {
		t.Fatalf("rewriteControlC failed: %v", err)
	}
	s := string(out)
	if !strings.Contains(s, "func controlCUpstream(logf logger.Logf, netMon *netmon.Monitor, network, address string, c syscall.RawConn) (err error)") {
		t.Fatalf("expected renamed declaration in output:\n%s", s)
	}
	if !strings.Contains(s, "return controlC(logf, netMon, network, address, c)") {
		t.Fatalf("expected call site in control() to stay controlC:\n%s", s)
	}
}

func TestRewriteControlC_Errors(t *testing.T) {
	cases := []struct {
		name    string
		src     string
		wantErr string
	}{
		{
			name:    "missing_func",
			src:     `package netns; func other() {}`,
			wantErr: "not found",
		},
		{
			name:    "changed_call_site",
			src:     strings.Replace(sampleValidNetnsWindows, "return controlC(logf, netMon, network, address, c)", "return nil", 1),
			wantErr: "control no longer calls",
		},
		{
			name: "wrong_param_count",
			src: `package netns
func controlC(logf logger.Logf, network, address string, c syscall.RawConn) error { return nil }`,
			wantErr: "signature mismatch",
		},
		{
			name: "wrong_param_type",
			src: `package netns
func controlC(logf logger.Logf, netMon *netmon.Monitor, network, address string, c int) error { return nil }`,
			wantErr: "signature mismatch",
		},
		{
			name: "wrong_return_type",
			src: `package netns
func controlC(logf logger.Logf, netMon *netmon.Monitor, network, address string, c syscall.RawConn) (int, error) { return 0, nil }`,
			wantErr: "signature mismatch",
		},
		{
			name: "method_not_func",
			src: `package netns
type T struct{}
func (T) controlC(logf logger.Logf, netMon *netmon.Monitor, network, address string, c syscall.RawConn) error { return nil }`,
			wantErr: "not found",
		},
		{
			name: "duplicate_func",
			src: `package netns
func controlC(logf logger.Logf, netMon *netmon.Monitor, network, address string, c syscall.RawConn) error { return nil }
func controlC(logf logger.Logf, netMon *netmon.Monitor, network, address string, c syscall.RawConn) error { return nil }`,
			wantErr: "expected 1",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := rewriteControlC("netns_windows.go", []byte(tc.src), origFuncName, renamedFuncName)
			if err == nil {
				t.Fatalf("expected error containing %q, got nil", tc.wantErr)
			}
			if !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("error = %q, want substring %q", err.Error(), tc.wantErr)
			}
		})
	}
}

func goExe() string {
	name := "go"
	if runtime.GOOS == "windows" {
		name = "go.exe"
	}
	if goroot := runtime.GOROOT(); goroot != "" {
		candidate := filepath.Join(goroot, "bin", name)
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	return name
}

func TestGenerateOverlayAndVerify(t *testing.T) {
	goBin := goExe()
	systemDir, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve system dir: %v", err)
	}
	tmpDir := t.TempDir()
	prodOverlay := filepath.Join(tmpDir, "overlay.json")
	spec, tsDir, err := generateOverlay(goBin, systemDir, tmpDir, prodOverlay)
	if err != nil {
		t.Fatalf("generateOverlay: %v", err)
	}

	// 1. Verify production overlay vets cleanly for Windows target.
	modfile := filepath.Join(tmpDir, buildModName)
	vetCmd := exec.Command(goBin, "vet", "-modfile", modfile, "-overlay", prodOverlay, "tailscale.com/net/netmon", "tailscale.com/net/netns")
	vetCmd.Dir = systemDir
	vetCmd.Env = append(os.Environ(), "GOOS=windows", "GOARCH=amd64", "CGO_ENABLED=0")
	if out, err := vetCmd.CombinedOutput(); err != nil {
		t.Fatalf("go vet -overlay failed: %v\n%s", err, string(out))
	}

	// 2. On Windows, run unit tests + overlay-active assertion directly inside
	//    tailscale.com/net/netmon and tailscale.com/net/netns via a test overlay.
	if runtime.GOOS != "windows" {
		t.Skip("running Windows overlay execution tests requires GOOS=windows host")
	}

	physTestSrc, err := os.ReadFile(filepath.Join("testdata", "zz_cosyee_physical_windows_test.go.tmpl"))
	if err != nil {
		t.Fatalf("read physical test template: %v", err)
	}
	bypassTestSrc, err := os.ReadFile(filepath.Join("testdata", "zz_cosyee_bypass_windows_test.go.tmpl"))
	if err != nil {
		t.Fatalf("read bypass test template: %v", err)
	}

	physTestDst := filepath.Join(tmpDir, "zz_cosyee_physical_windows_test.go")
	bypassTestDst := filepath.Join(tmpDir, "zz_cosyee_bypass_windows_test.go")
	if err := os.WriteFile(physTestDst, physTestSrc, 0o644); err != nil {
		t.Fatalf("write physical test: %v", err)
	}
	if err := os.WriteFile(bypassTestDst, bypassTestSrc, 0o644); err != nil {
		t.Fatalf("write bypass test: %v", err)
	}

	testSpec := overlaySpec{Replace: make(map[string]string, len(spec.Replace)+2)}
	for k, v := range spec.Replace {
		testSpec.Replace[k] = v
	}
	testSpec.Replace[filepath.Join(tsDir, "net", "netmon", "zz_cosyee_physical_windows_test.go")] = physTestDst
	testSpec.Replace[filepath.Join(tsDir, "net", "netns", "zz_cosyee_bypass_windows_test.go")] = bypassTestDst

	testOverlayPath := filepath.Join(tmpDir, "test-overlay.json")
	data, err := json.MarshalIndent(testSpec, "", "  ")
	if err != nil {
		t.Fatalf("marshal test overlay: %v", err)
	}
	if err := os.WriteFile(testOverlayPath, data, 0o644); err != nil {
		t.Fatalf("write test overlay: %v", err)
	}

	testCmd := exec.Command(goBin, "test", "-v", "-modfile", modfile, "-overlay", testOverlayPath, "-run", "^TestCosyee", "tailscale.com/net/netmon", "tailscale.com/net/netns")
	testCmd.Dir = systemDir
	var out bytes.Buffer
	testCmd.Stdout = &out
	testCmd.Stderr = &out
	if err := testCmd.Run(); err != nil {
		t.Fatalf("go test -overlay failed: %v\n%s", err, out.String())
	}
	t.Logf("overlay tests output:\n%s", out.String())
}

func TestRewriteEndpoints(t *testing.T) {
	const src = `package magicsock
func other() { netmon.LocalAddresses() }
func (c *Conn) determineEndpoints(ctx context.Context) ([]tailcfg.Endpoint, error) {
	ips, loopback, err := netmon.LocalAddresses()
	return nil, err
}`
	got, err := rewriteEndpoints("magicsock.go", []byte(src))
	if err != nil || string(got) != strings.Replace(src, ":= netmon.LocalAddresses()", ":= netmon.CosyeeLocalAddresses()", 1) {
		t.Fatalf("rewriteEndpoints: %v\n%s", err, got)
	}
	for _, change := range [][2]string{
		{"determineEndpoints", "otherMethod"},
		{"*Conn", "*Other"},
		{"context.Context", "int"},
		{"[]tailcfg.Endpoint", "[]string"},
		{":= netmon.LocalAddresses()", ":= netmon.LocalAddresses(ctx)"},
		{"return nil", "netmon.LocalAddresses(); return nil"},
	} {
		bad := strings.Replace(src, change[0], change[1], 1)
		if _, err := rewriteEndpoints("magicsock.go", []byte(bad)); err == nil {
			t.Errorf("accepted changed hook: %v", change)
		}
	}
}
