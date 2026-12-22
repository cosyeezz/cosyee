package main

import (
	"bytes"
	"encoding/binary"
	"io"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"testing"
	"testing/iotest"
	"time"
)

func launchFrame(argv ...string) []byte {
	data := strings.Join(argv, "\x00")
	return append(binary.BigEndian.AppendUint32(nil, uint32(len(data))), data...)
}

func stopFrame(grace uint32) []byte {
	return binary.BigEndian.AppendUint32([]byte{'S'}, grace)
}

func TestFlags(t *testing.T) {
	for _, linux := range []bool{true, false} {
		if delegated, ok := parseFlags(nil, linux); !ok || delegated {
			t.Fatal("default launch must not request delegation")
		}
		if delegated, ok := parseFlags([]string{"--delegated"}, linux); ok != linux || delegated != linux {
			t.Fatal("delegation must be Linux only")
		}
		for _, flags := range [][]string{{"42"}, {"--delegated=/outside"}, {"--delegated", "42"}, {"--delegated", "--delegated"}} {
			if delegated, ok := parseFlags(flags, linux); ok || delegated {
				t.Fatal("unexpected PID, path or extra flag accepted")
			}
		}
	}
}

func TestLaunch(t *testing.T) {
	args := []string{"executable with spaces", "", "带空格 1", "$*;|", ""}
	got := readLaunch(iotest.OneByteReader(bytes.NewReader(launchFrame(args...))))
	if !reflect.DeepEqual(got, args) {
		t.Fatal("arguments were interpreted or empty fields lost")
	}
	for _, frame := range [][]byte{
		nil, {0, 0}, launchFrame(), launchFrame("", "x"), launchFrame("x")[:4],
		launchFrame("ab")[:5],
		launchFrame(strings.Repeat("x", 32769))[:32772],
		launchFrame(strings.Repeat("x", maxLaunch+1)),
		launchFrame("x" + strings.Repeat("\x00", maxArgc)),
	} {
		if readLaunch(bytes.NewReader(frame)) != nil {
			t.Fatal("malformed or oversized launch accepted")
		}
	}
	for _, data := range []string{"x", strings.Repeat("x", maxLaunch), "x" + strings.Repeat("\x00", maxArgc-1)} {
		if readLaunch(bytes.NewReader(launchFrame(data))) == nil {
			t.Fatal("legal boundary frame rejected")
		}
	}
}

func TestLaunchLeavesStopFrame(t *testing.T) {
	for _, n := range []int{32768, 32769, maxLaunch} {
		arg := strings.Repeat("x", n-4)
		stream := bytes.NewReader(append(launchFrame("cli", arg), stopFrame(15)...))
		got := readLaunch(stream)
		if len(got) != 2 || got[0] != "cli" || got[1] != arg || stream.Len() != 5 {
			t.Fatal("launch payload truncated or consumed next frame")
		}
	}
}

func TestRedaction(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want string
	}{
		{&os.PathError{Path: "private", Err: os.ErrNotExist}, "not_found"},
		{&os.PathError{Path: "private", Err: os.ErrPermission}, "permission"},
		{&exec.Error{Name: "private", Err: exec.ErrNotFound}, "not_found"},
		{&exec.Error{Name: "private", Err: exec.ErrDot}, "relative_path"},
		{denied, "exec"},
	} {
		if got := execProblem(tc.err); got != tc.want {
			t.Fatal("unsafe or incorrect launch diagnostic")
		}
	}
}

func TestControl(t *testing.T) {
	for _, tc := range []struct {
		name string
		data []byte
		want []stop
	}{
		{"eof", nil, []stop{{}}},
		{"force", stopFrame(0), []stop{{}, {}}},
		{"grace", stopFrame(125), []stop{{grace: 125 * time.Millisecond}, {}}},
		{"limit", stopFrame(maxGrace), []stop{{grace: 30 * time.Second}, {}}},
		{"excess", stopFrame(maxGrace + 1), []stop{{problem: "control"}}},
		{"pid", []byte("P1234"), []stop{{problem: "control"}}},
		{"opcode", []byte{'P', 0, 0, 0, 42}, []stop{{problem: "control"}}},
		{"partial", stopFrame(25)[:4], []stop{{problem: "control"}}},
		{"duplicate", append(stopFrame(10), 'S'), []stop{{grace: 10 * time.Millisecond}, {problem: "control"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out := make(chan stop, 3)
			readStops(iotest.OneByteReader(bytes.NewReader(tc.data)), out)
			close(out)
			var got []stop
			for msg := range out {
				got = append(got, msg)
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("control events got %v want %v", got, tc.want)
			}
		})
	}
	out := make(chan stop, 1)
	readStops(iotest.ErrReader(io.ErrUnexpectedEOF), out)
	if len(out) != 1 || (<-out).problem != "control" {
		t.Fatal("input failure treated as clean EOF")
	}
}

func TestReportWriteFailure(t *testing.T) {
	m, _ := fakeJob(t)
	m.exited(55, 0, 0)
	r, w := io.Pipe()
	r.Close()
	defer w.Close()
	if m.report(w) == 0 {
		t.Fatal("lost exit frame reported success")
	}
}

func TestMalformedStop(t *testing.T) {
	m, calls := fakeJob(t)
	out := make(chan stop, 2)
	readStops(bytes.NewReader(append(stopFrame(1000), 'P')), out)
	if len(out) != 2 {
		t.Fatal("unexpected control data was ignored")
	}
	now := time.Unix(100, 0)
	m.stop(now, <-out)
	m.stop(now, <-out)
	if !m.hard || !reflect.DeepEqual(*calls, []bool{false, true}) {
		t.Fatal("unexpected control data did not cancel grace")
	}
	m.exited(55, -1, 9)
	if !m.finished(now, true) {
		t.Fatal("control failure prevented cleanup")
	}
	checkReport(t, m, 1, "ERROR control -1 9\n")
}

func BenchmarkLaunch(b *testing.B) {
	for _, tc := range []struct {
		name string
		data []byte
		argc int
	}{
		{"typical", launchFrame("cli", "run", strings.Repeat("a", 1024)), 3},
		{"maxBytes", launchFrame(strings.Repeat("a", maxLaunch)), 1},
		{"maxArgs", launchFrame("x" + strings.Repeat("\x00x", maxArgc-1)), maxArgc},
	} {
		b.Run(tc.name, func(b *testing.B) {
			b.ReportAllocs()
			b.SetBytes(int64(len(tc.data)))
			for i := 0; i < b.N; i++ {
				if len(readLaunch(bytes.NewReader(tc.data))) != tc.argc {
					b.Fatal("bad launch")
				}
			}
		})
	}
}
