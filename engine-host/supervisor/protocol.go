package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"
)

const (
	maxLaunch = 1 << 20
	maxArgc   = 4096
	maxGrace  = 30_000
)

func parseFlags(flags []string, linux bool) (delegated, valid bool) {
	if len(flags) == 0 {
		return false, true
	}
	if linux && len(flags) == 1 && flags[0] == "--delegated" {
		return true, true
	}
	return false, false
}

// fd 3 carries a single length-prefixed argv, then at most one stop frame.
// Keep argv out of the supervisor's command line and all status messages.
func readLaunch(r io.Reader) []string {
	var size [4]byte
	if _, err := io.ReadFull(r, size[:]); err != nil {
		return nil
	}
	n := binary.BigEndian.Uint32(size[:])
	if n == 0 || n > maxLaunch {
		return nil
	}
	var args string
	if n <= 32<<10 {
		data := make([]byte, n)
		if _, err := io.ReadFull(r, data); err != nil {
			return nil
		}
		args = string(data)
	} else {
		// CopyN uses a bounded scratch buffer. Avoid a second full-size
		// allocation when a large argv frame is converted to a string.
		var body strings.Builder
		body.Grow(int(n))
		if _, err := io.CopyN(&body, r, int64(n)); err != nil {
			return nil
		}
		args = body.String()
	}
	if args[0] == 0 {
		return nil
	}
	if strings.Count(args, "\x00") >= maxArgc {
		return nil
	}
	return strings.Split(args, "\x00")
}

// PathError and exec.Error both include potentially sensitive names.
func execProblem(err error) string {
	switch {
	case errors.Is(err, os.ErrNotExist), errors.Is(err, exec.ErrNotFound):
		return "not_found"
	case errors.Is(err, os.ErrPermission):
		return "permission"
	case errors.Is(err, exec.ErrDot):
		return "relative_path"
	default:
		return "exec"
	}
}

type stop struct {
	grace   time.Duration
	problem string
}

func readStops(r io.Reader, events chan<- stop) {
	var frame [5]byte
	_, err := io.ReadFull(r, frame[:1])
	if err == io.EOF {
		events <- stop{}
		return
	}
	if err != nil || frame[0] != 'S' {
		events <- stop{problem: "control"}
		return
	}
	_, err = io.ReadFull(r, frame[1:])
	ms := binary.BigEndian.Uint32(frame[1:])
	if err != nil || ms > maxGrace {
		events <- stop{problem: "control"}
		return
	}
	events <- stop{grace: time.Duration(ms) * time.Millisecond}
	// EOF must still interrupt a pending grace period.
	if _, err := io.ReadFull(r, frame[:1]); err == io.EOF {
		events <- stop{}
	} else {
		events <- stop{problem: "control"}
	}
}

// A failed cleanup must preserve a known exit status without claiming success.
func (m *monitor) report(w io.Writer) int {
	if m.problem != "" {
		fmt.Fprintf(w, "ERROR %s %d %d\n", m.problem, m.code, m.signal)
		return 1
	}
	if _, err := fmt.Fprintf(w, "EXIT %d %d\n", m.code, m.signal); err != nil {
		return 1
	}
	return 0
}
