package core

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"tailscale.com/tailcfg"
)

// Taildrop 控制端点（与其他控制端点一样要求 Host 与 Bearer token）：
//
//	GET  /files/targets                 可发送的节点 [{id,name,ip,os,online}]
//	POST /files/push?target=&name=       请求体为文件原始字节；Content-Length 已知时用作文件大小
//	GET  /files/waiting                 收件箱 [{name,size}]
//	GET  /files/get?name=                取出一个收件（原始字节）
//	POST /files/delete?name=             删除一个收件（取出后由调用方删除）

// FileTarget is one entry of GET /files/targets.
type FileTarget struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	IP     string `json:"ip"`
	OS     string `json:"os"`
	Online *bool  `json:"online"`
}

// WaitingFile is one entry of GET /files/waiting.
type WaitingFile struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
}

const fileOpTimeout = 15 * time.Second

// validFileName 与 Taildrop 自己的规则一致的最小子集：不能为空、不能含路径分隔符或控制字符
func validFileName(name string) bool {
	if name == "" || name == "." || name == ".." || len(name) > 255 || !utf8.ValidString(name) {
		return false
	}
	if strings.ContainsAny(name, `/\`) {
		return false
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func (i *Instance) registerFileRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/files/targets", i.handleFileTargets)
	mux.HandleFunc("/files/push", i.handleFilePush)
	mux.HandleFunc("/files/waiting", i.handleFilesWaiting)
	mux.HandleFunc("/files/get", i.handleFileGet)
	mux.HandleFunc("/files/delete", i.handleFileDelete)
}

func requireMethod(w http.ResponseWriter, r *http.Request, method string) bool {
	if r.Method != method {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return false
	}
	return true
}

func fileNameParam(w http.ResponseWriter, r *http.Request) (string, bool) {
	name := r.URL.Query().Get("name")
	if !validFileName(name) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid file name"})
		return "", false
	}
	return name, true
}

func (i *Instance) handleFileTargets(w http.ResponseWriter, r *http.Request) {
	if !requireMethod(w, r, http.MethodGet) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), fileOpTimeout)
	defer cancel()
	fts, err := i.backend.FileTargets(ctx)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	out := make([]FileTarget, 0, len(fts))
	for _, ft := range fts {
		n := ft.Node
		if n == nil {
			continue
		}
		t := FileTarget{ID: string(n.StableID), Name: n.ComputedName, Online: n.Online}
		if t.Name == "" {
			t.Name = strings.Split(n.Name, ".")[0]
		}
		if len(n.Addresses) > 0 {
			t.IP = n.Addresses[0].Addr().String()
		}
		if n.Hostinfo.Valid() {
			t.OS = n.Hostinfo.OS()
		}
		out = append(out, t)
	}
	writeJSON(w, http.StatusOK, out)
}

func (i *Instance) handleFilePush(w http.ResponseWriter, r *http.Request) {
	if !requireMethod(w, r, http.MethodPost) {
		return
	}
	target := r.URL.Query().Get("target")
	if target == "" || len(target) > 128 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid target"})
		return
	}
	name, ok := fileNameParam(w, r)
	if !ok {
		return
	}
	// 大文件可能传很久：不加总超时，跟随请求（调用方断开即取消）
	if err := i.backend.PushFile(r.Context(), tailcfg.StableNodeID(target), r.ContentLength, name, r.Body); err != nil {
		status := http.StatusBadGateway
		if errors.Is(err, context.Canceled) {
			status = http.StatusRequestTimeout
		}
		writeJSON(w, status, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (i *Instance) handleFilesWaiting(w http.ResponseWriter, r *http.Request) {
	if !requireMethod(w, r, http.MethodGet) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), fileOpTimeout)
	defer cancel()
	wfs, err := i.backend.WaitingFiles(ctx)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	out := make([]WaitingFile, 0, len(wfs))
	for _, wf := range wfs {
		out = append(out, WaitingFile{Name: wf.Name, Size: wf.Size})
	}
	writeJSON(w, http.StatusOK, out)
}

func (i *Instance) handleFileGet(w http.ResponseWriter, r *http.Request) {
	if !requireMethod(w, r, http.MethodGet) {
		return
	}
	name, ok := fileNameParam(w, r)
	if !ok {
		return
	}
	rc, size, err := i.backend.GetWaitingFile(r.Context(), name)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": err.Error()})
		return
	}
	defer rc.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	if size >= 0 {
		w.Header().Set("Content-Length", itoa(size))
	}
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, rc)
}

func (i *Instance) handleFileDelete(w http.ResponseWriter, r *http.Request) {
	if !requireMethod(w, r, http.MethodPost) {
		return
	}
	name, ok := fileNameParam(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), fileOpTimeout)
	defer cancel()
	if err := i.backend.DeleteWaitingFile(ctx, name); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func itoa(n int64) string {
	if n == 0 {
		return "0"
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}
