// Package main implements the build-time Go overlay patch generator for
// Windows tailscaled/tailscale builds.
//
// It stages tailscale.com outside GOMODCACHE, verifies and renames
// net/netns/netns_windows.go's controlC declaration to controlCUpstream, and
// redirects magicsock local endpoint discovery through the Windows overlay
// patch files:
//   - net/netns/zz_cosyee_bypass_windows.go
//   - net/netmon/zz_cosyee_physical_windows.go
package main

import (
	"bytes"
	"embed"
	"encoding/json"
	"flag"
	"fmt"
	"go/ast"
	"go/format"
	"go/parser"
	"go/printer"
	"go/token"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
)

//go:embed templates/*.go.tmpl
var templatesFS embed.FS

const (
	origFuncName    = "controlC"
	renamedFuncName = "controlCUpstream"
	buildModName    = "cosyee-build.mod"
)

var (
	expectedParamTypes  = []string{"logger.Logf", "*netmon.Monitor", "string", "string", "syscall.RawConn"}
	expectedResultTypes = []string{"error"}
)

type overlaySpec struct {
	Replace map[string]string
}

func main() {
	outDir := flag.String("out", "", "output directory for patched files (required)")
	overlayPath := flag.String("overlay", "", "output path for overlay JSON (defaults to <out>/overlay.json)")
	moduleDir := flag.String("module-dir", ".", "directory containing go.mod that requires tailscale.com")
	goBin := flag.String("go", "go", "path to go binary")
	flag.Parse()

	if *outDir == "" {
		fmt.Fprintln(os.Stderr, "error: -out is required")
		os.Exit(2)
	}

	absOut, err := filepath.Abs(*outDir)
	if err != nil {
		fatalf("resolve -out: %v", err)
	}
	absOverlay := *overlayPath
	if absOverlay == "" {
		absOverlay = filepath.Join(absOut, "overlay.json")
	} else {
		absOverlay, err = filepath.Abs(absOverlay)
		if err != nil {
			fatalf("resolve -overlay: %v", err)
		}
	}

	if _, _, err := generateOverlay(*goBin, *moduleDir, absOut, absOverlay); err != nil {
		fatalf("generate overlay: %v", err)
	}
	fmt.Println(absOverlay)
}

func fatalf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "tailnet-patch: "+format+"\n", args...)
	os.Exit(1)
}

func findTailscaleModuleDir(goBin, moduleDir string) (string, error) {
	download := exec.Command(goBin, "mod", "download", "tailscale.com")
	download.Dir = moduleDir
	if out, err := download.CombinedOutput(); err != nil {
		return "", fmt.Errorf("go mod download tailscale.com: %w: %s", err, strings.TrimSpace(string(out)))
	}

	cmd := exec.Command(goBin, "list", "-m", "-f", "{{.Dir}}", "tailscale.com")
	cmd.Dir = moduleDir
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("go list -m tailscale.com failed: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	dir := strings.TrimSpace(stdout.String())
	if dir == "" {
		return "", fmt.Errorf("go list -m returned an empty directory for tailscale.com")
	}
	return dir, nil
}

func generateOverlay(goBin, moduleDir, outDir, overlayPath string) (overlaySpec, string, error) {
	tsDir, err := findTailscaleModuleDir(goBin, moduleDir)
	if err != nil {
		return overlaySpec{}, "", fmt.Errorf("locate tailscale.com module: %w", err)
	}
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return overlaySpec{}, "", fmt.Errorf("mkdir %s: %w", outDir, err)
	}
	if err := os.MkdirAll(filepath.Dir(overlayPath), 0o755); err != nil {
		return overlaySpec{}, "", fmt.Errorf("mkdir %s: %w", filepath.Dir(overlayPath), err)
	}

	upstreamNetnsWin := filepath.Join(tsDir, "net", "netns", "netns_windows.go")
	origSrc, err := os.ReadFile(upstreamNetnsWin)
	if err != nil {
		return overlaySpec{}, "", fmt.Errorf("read %s: %w", upstreamNetnsWin, err)
	}

	patchedSrc, err := rewriteControlC(upstreamNetnsWin, origSrc, origFuncName, renamedFuncName)
	if err != nil {
		return overlaySpec{}, "", fmt.Errorf("patch %s: %w", upstreamNetnsWin, err)
	}

	magicPath := filepath.Join("wgengine", "magicsock", "magicsock.go")
	magicSrc, err := os.ReadFile(filepath.Join(tsDir, magicPath))
	if err != nil {
		return overlaySpec{}, "", fmt.Errorf("read %s: %w", magicPath, err)
	}
	magicSrc, err = rewriteEndpoints(magicPath, magicSrc)
	if err != nil {
		return overlaySpec{}, "", fmt.Errorf("patch %s: %w", magicPath, err)
	}
	magicDst := filepath.Join(outDir, "magicsock.go")
	if err := os.WriteFile(magicDst, magicSrc, 0o644); err != nil {
		return overlaySpec{}, "", fmt.Errorf("write %s: %w", magicDst, err)
	}

	// Go rejects overlay entries under GOMODCACHE. Stage an unmodified
	// copy and select it with a replace in the temporary modfile.
	staged, err := os.MkdirTemp(outDir, "tailscale-source-")
	if err != nil {
		return overlaySpec{}, "", fmt.Errorf("create Tailscale staging directory: %w", err)
	}
	if err := os.CopyFS(staged, os.DirFS(tsDir)); err != nil {
		return overlaySpec{}, "", fmt.Errorf("stage tailscale.com: %w", err)
	}
	for _, ext := range []string{".mod", ".sum"} {
		data, err := os.ReadFile(filepath.Join(moduleDir, "go"+ext))
		if err != nil {
			return overlaySpec{}, "", fmt.Errorf("read go%s: %w", ext, err)
		}
		if err := os.WriteFile(filepath.Join(outDir, "cosyee-build"+ext), data, 0o644); err != nil {
			return overlaySpec{}, "", fmt.Errorf("write build%s: %w", ext, err)
		}
	}
	modfile := filepath.Join(outDir, buildModName)
	edit := exec.Command(goBin, "mod", "edit", "-modfile", modfile, "-replace", "tailscale.com="+staged)
	edit.Dir = moduleDir
	if out, err := edit.CombinedOutput(); err != nil {
		return overlaySpec{}, "", fmt.Errorf("set temporary tailscale.com replacement: %w: %s", err, strings.TrimSpace(string(out)))
	}

	patchedNetnsWin := filepath.Join(outDir, "netns_windows.go")
	if err := os.WriteFile(patchedNetnsWin, patchedSrc, 0o644); err != nil {
		return overlaySpec{}, "", fmt.Errorf("write %s: %w", patchedNetnsWin, err)
	}

	bypassSrc, err := templatesFS.ReadFile("templates/zz_cosyee_bypass_windows.go.tmpl")
	if err != nil {
		return overlaySpec{}, "", fmt.Errorf("read embedded bypass template: %w", err)
	}
	bypassDst := filepath.Join(outDir, "zz_cosyee_bypass_windows.go")
	if err := os.WriteFile(bypassDst, bypassSrc, 0o644); err != nil {
		return overlaySpec{}, "", fmt.Errorf("write %s: %w", bypassDst, err)
	}

	physicalSrc, err := templatesFS.ReadFile("templates/zz_cosyee_physical_windows.go.tmpl")
	if err != nil {
		return overlaySpec{}, "", fmt.Errorf("read embedded physical template: %w", err)
	}
	physicalDst := filepath.Join(outDir, "zz_cosyee_physical_windows.go")
	if err := os.WriteFile(physicalDst, physicalSrc, 0o644); err != nil {
		return overlaySpec{}, "", fmt.Errorf("write %s: %w", physicalDst, err)
	}

	fallbackDst := filepath.Join(outDir, "zz_cosyee_endpoints_other.go")
	fallbackSrc, err := templatesFS.ReadFile("templates/zz_cosyee_endpoints_other.go.tmpl")
	if err != nil {
		return overlaySpec{}, "", fmt.Errorf("read embedded endpoint fallback: %w", err)
	}
	if err := os.WriteFile(fallbackDst, fallbackSrc, 0o644); err != nil {
		return overlaySpec{}, "", fmt.Errorf("write %s: %w", fallbackDst, err)
	}

	spec := overlaySpec{
		Replace: map[string]string{
			filepath.Join(staged, "net", "netmon", "zz_cosyee_endpoints_other.go"):  fallbackDst,
			filepath.Join(staged, magicPath):                                        magicDst,
			filepath.Join(staged, "net", "netns", "netns_windows.go"):               patchedNetnsWin,
			filepath.Join(staged, "net", "netns", "zz_cosyee_bypass_windows.go"):    bypassDst,
			filepath.Join(staged, "net", "netmon", "zz_cosyee_physical_windows.go"): physicalDst,
		},
	}

	data, err := json.MarshalIndent(spec, "", "  ")
	if err != nil {
		return overlaySpec{}, "", fmt.Errorf("marshal overlay json: %w", err)
	}
	if err := os.WriteFile(overlayPath, data, 0o644); err != nil {
		return overlaySpec{}, "", fmt.Errorf("write %s: %w", overlayPath, err)
	}
	return spec, staged, nil
}

// rewriteControlC parses src, verifies there is a unique top-level FuncDecl
// named targetName with the expected controlC signature, renames only its
// declaration identifier to newName, and returns the formatted Go source.
func rewriteControlC(filename string, src []byte, targetName, newName string) ([]byte, error) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, filename, src, parser.ParseComments)
	if err != nil {
		return nil, fmt.Errorf("parse Go source: %w", err)
	}

	var matched []*ast.FuncDecl
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Recv != nil {
			continue
		}
		if fn.Name.Name == newName {
			return nil, fmt.Errorf("unexpected existing declaration %q in %s", newName, filename)
		}
		if fn.Name.Name == targetName {
			matched = append(matched, fn)
		}
	}

	if len(matched) == 0 {
		return nil, fmt.Errorf("function %q not found in %s", targetName, filename)
	}
	if len(matched) > 1 {
		return nil, fmt.Errorf("found %d declarations of %q in %s, expected 1", len(matched), targetName, filename)
	}

	fn := matched[0]
	if fn.Type.TypeParams != nil {
		return nil, fmt.Errorf("signature mismatch for %q: unexpected type parameters", targetName)
	}
	gotParams, err := fieldListTypes(fset, fn.Type.Params)
	if err != nil {
		return nil, fmt.Errorf("inspect params of %q: %w", targetName, err)
	}
	if !reflect.DeepEqual(gotParams, expectedParamTypes) {
		return nil, fmt.Errorf("signature mismatch for %q params: got %v, want %v", targetName, gotParams, expectedParamTypes)
	}

	gotResults, err := fieldListTypes(fset, fn.Type.Results)
	if err != nil {
		return nil, fmt.Errorf("inspect results of %q: %w", targetName, err)
	}
	if !reflect.DeepEqual(gotResults, expectedResultTypes) {
		return nil, fmt.Errorf("signature mismatch for %q results: got %v, want %v", targetName, gotResults, expectedResultTypes)
	}

	// A renamed declaration can still compile when upstream stops calling it.
	// Check the Windows socket-control entry point before creating the overlay.
	var calledByControl bool
	for _, decl := range file.Decls {
		control, ok := decl.(*ast.FuncDecl)
		if !ok || control.Recv != nil || control.Name.Name != "control" {
			continue
		}
		ast.Inspect(control.Body, func(n ast.Node) bool {
			if call, ok := n.(*ast.CallExpr); ok {
				if callee, ok := call.Fun.(*ast.Ident); ok && callee.Obj == fn.Name.Obj {
					calledByControl = true
				}
			}
			return !calledByControl
		})
	}
	if !calledByControl {
		return nil, fmt.Errorf("control no longer calls %q in %s", targetName, filename)
	}

	fn.Name.Name = newName

	var buf bytes.Buffer
	if err := printer.Fprint(&buf, fset, file); err != nil {
		return nil, fmt.Errorf("print modified AST: %w", err)
	}
	formatted, err := format.Source(buf.Bytes())
	if err != nil {
		return nil, fmt.Errorf("format modified source: %w", err)
	}
	return formatted, nil
}

func fieldListTypes(fset *token.FileSet, fl *ast.FieldList) ([]string, error) {
	if fl == nil {
		return nil, nil
	}
	var out []string
	for _, field := range fl.List {
		var buf bytes.Buffer
		if err := printer.Fprint(&buf, fset, field.Type); err != nil {
			return nil, err
		}
		typ := strings.TrimSpace(buf.String())
		n := len(field.Names)
		if n == 0 {
			n = 1
		}
		for range n {
			out = append(out, typ)
		}
	}
	return out, nil
}

// rewriteEndpoints only redirects the local endpoint lookup in (*Conn).determineEndpoints.
func rewriteEndpoints(filename string, src []byte) ([]byte, error) {
	fs := token.NewFileSet()
	file, err := parser.ParseFile(fs, filename, src, 0)
	if err != nil {
		return nil, err
	}
	var matches []*ast.Ident
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Name.Name != "determineEndpoints" || fn.Recv == nil {
			continue
		}
		recv, err := fieldListTypes(fs, fn.Recv)
		if err != nil || !reflect.DeepEqual(recv, []string{"*Conn"}) {
			continue
		}
		params, err := fieldListTypes(fs, fn.Type.Params)
		if err != nil || !reflect.DeepEqual(params, []string{"context.Context"}) {
			return nil, fmt.Errorf("unexpected determineEndpoints parameters: %v", params)
		}
		results, err := fieldListTypes(fs, fn.Type.Results)
		if err != nil || !reflect.DeepEqual(results, []string{"[]tailcfg.Endpoint", "error"}) || fn.Body == nil {
			return nil, fmt.Errorf("unexpected determineEndpoints declaration: %v", results)
		}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok || len(call.Args) != 0 {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if ok && sel.Sel.Name == "LocalAddresses" {
				if pkg, ok := sel.X.(*ast.Ident); ok && pkg.Name == "netmon" {
					matches = append(matches, sel.Sel)
				}
			}
			return true
		})
	}
	if len(matches) != 1 {
		return nil, fmt.Errorf("expected one netmon.LocalAddresses() in (*Conn).determineEndpoints, found %d", len(matches))
	}
	pos := fs.PositionFor(matches[0].Pos(), false).Offset
	return bytes.Join([][]byte{src[:pos], []byte("Cosyee"), src[pos:]}, nil), nil
}
