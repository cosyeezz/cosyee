//go:build linux || darwin

package main

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

var payload = []byte{0, 255, '\n', 0, 27, 'x'}

// Re-exec only this test binary. The service owns the sole command writer,
// the middle process exits early, and the leaf keeps the business pipes open.
func TestMain(m *testing.M) {
	if os.Getenv("SUPERVISOR_FIXTURE") != "1" || len(os.Args) < 2 {
		os.Exit(m.Run())
	}
	if os.Args[1] == "supervisor" {
		time.AfterFunc(12*time.Second, func() { os.Exit(118) })
		os.Args = os.Args[1:]
		main()
	}
	time.AfterFunc(10*time.Second, func() { os.Exit(119) })
	os.Exit(fixtureProcess())
}

func fixtureProcess() int {
	switch os.Args[1] {
	case "fast":
		fmt.Fprintln(os.Stderr, os.Getpid())
		return 23
	case "echo":
		if _, err := io.Copy(os.Stdout, os.Stdin); err != nil {
			return 100
		}
		return 0
	case "service":
		syscall.CloseOnExec(3)
		syscall.CloseOnExec(4)
		in, out := os.NewFile(3, "input"), os.NewFile(4, "reports")
		r, w, err := os.Pipe()
		if err != nil {
			return 101
		}
		cmd := exec.Command(os.Args[0], "supervisor")
		cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
		cmd.ExtraFiles = []*os.File{r, out}
		if cmd.Start() != nil {
			return 102
		}
		r.Close()
		out.Close()
		io.Copy(w, in)
		w.Close()
		if cmd.Wait() != nil {
			return 103
		}
		return 0
	case "cli":
		group, err := syscall.Getpgid(0)
		if len(os.Args) != 5 || os.Args[3] != "" || os.Args[4] != "a *;| b" || err != nil || group != os.Getpid() {
			return 104
		}
		for _, fd := range []int{3, 4} {
			var st syscall.Stat_t
			if syscall.Fstat(fd, &st) == nil {
				switch st.Mode & syscall.S_IFMT {
				case syscall.S_IFIFO, syscall.S_IFSOCK:
					return 105
				}
			}
		}
		term := make(chan os.Signal, 1)
		signal.Notify(term, syscall.SIGTERM)
		data := make([]byte, len(payload))
		if _, err := io.ReadFull(os.Stdin, data); err != nil {
			return 106
		}
		os.Stdout.Write(data)
		fmt.Fprintln(os.Stderr, os.Getpid())
		mode := os.Args[2]
		if mode == "peer" {
			os.Stdin.Read(data[:1])
			os.Stdout.Write(data[:1])
			return 0
		}
		cmd := exec.Command(os.Args[0], "middle", mode)
		cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
		if mode == "chain" {
			// Both generations escape. The leaf can only be reaped after its
			// still-live parent dies and the next adoption pass runs.
			cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
			if cmd.Start() != nil {
				return 107
			}
			cmd.Process.Release()
		} else if cmd.Run() != nil {
			return 107
		}
		fmt.Fprintln(os.Stderr, "adopt")
		switch mode {
		case "natural", "chain":
			os.Stdin.Read(data[:1])
			return 37
		case "term":
			<-term
			return 42
		}
		select {}
	case "middle":
		cmd := exec.Command(os.Args[0], "leaf", os.Args[2])
		cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: os.Args[2] == "detached" || os.Args[2] == "chain"}
		if cmd.Start() != nil {
			return 108
		}
		if os.Args[2] == "chain" {
			cmd.Wait()
			return 0
		}
		cmd.Process.Release()
		return 0
	case "leaf":
		signal.Ignore(syscall.SIGTERM)
		fmt.Fprintln(os.Stdout, "held")
		if os.Args[2] == "detached" {
			var data [1]byte
			if _, err := io.ReadFull(os.Stdin, data[:]); err == nil && data[0] == 'q' {
				fmt.Fprintln(os.Stdout, "escaped")
			}
			return 0
		}
		select {}
	}
	return 109
}

type fixture struct {
	cmd             *exec.Cmd
	input, control  *os.File
	stdout, reports *bufio.Reader
}

func testPipe(t *testing.T) (*os.File, *os.File) {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close(); w.Close() })
	return r, w
}

// A Node extra stdio pipe can be a Unix-domain stream socket.
func controlPair(t *testing.T, socket bool) (*os.File, *os.File) {
	t.Helper()
	if !socket {
		return testPipe(t)
	}
	pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	syscall.CloseOnExec(pair[0])
	syscall.CloseOnExec(pair[1])
	if err := syscall.SetNonblock(pair[0], true); err != nil {
		syscall.Close(pair[0])
		syscall.Close(pair[1])
		t.Fatal(err)
	}
	r, w := os.NewFile(uintptr(pair[0]), "reader"), os.NewFile(uintptr(pair[1]), "writer")
	t.Cleanup(func() { r.Close(); w.Close() })
	return r, w
}

func readLine(t *testing.T, r *bufio.Reader) string {
	t.Helper()
	s, err := r.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func send(t *testing.T, w *os.File, data []byte) {
	t.Helper()
	if _, err := w.Write(data); err != nil {
		t.Fatal(err)
	}
}

func fixtureEnv(dir string) []string {
	env := []string{"SUPERVISOR_FIXTURE=1", "COSYEE_PORT=0"}
	for _, key := range []string{"HOME", "TMPDIR", "TEMP", "TMP", "COSYEE_HOME", "GOPATH", "GOCACHE"} {
		env = append(env, key+"="+dir)
	}
	return env
}

func startFixture(t *testing.T, mode string, service bool) *fixture {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	role := "supervisor"
	if service {
		role = "service"
	}
	cmd := exec.Command(exe, role)
	cmd.Dir = t.TempDir()
	cmd.Env = fixtureEnv(cmd.Dir)
	stdin, input := testPipe(t)
	output, stdout := testPipe(t)
	diagnostics, stderr := testPipe(t)
	commands, control := controlPair(t, mode == "ignore")
	events, reports := controlPair(t, mode == "ignore")
	cmd.Stdin, cmd.Stdout, cmd.Stderr = stdin, stdout, stderr
	cmd.ExtraFiles = []*os.File{commands, reports}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	for _, f := range []*os.File{stdin, stdout, stderr, commands, reports} {
		f.Close()
	}
	t.Cleanup(func() {
		control.Close()
		input.Close()
		err := cmd.Wait()
		if service {
			if cmd.ProcessState == nil || cmd.ProcessState.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
				t.Error("fixture service did not die by SIGKILL")
			}
		} else if err != nil {
			t.Errorf("supervisor failed: %v", err)
		}
	})
	for _, f := range []*os.File{output, diagnostics, events} {
		if err := f.SetReadDeadline(time.Now().Add(6 * time.Second)); err != nil {
			t.Fatal(err)
		}
	}
	job := &fixture{cmd, input, control, bufio.NewReader(output), bufio.NewReader(events)}
	send(t, control, launchFrame(exe, "cli", mode, "", "a *;| b"))
	send(t, input, payload)
	diag := bufio.NewReader(diagnostics)
	start := readLine(t, job.reports)
	pid := strings.TrimSuffix(readLine(t, diag), "\n")
	kind := "subreaper"
	if runtime.GOOS == "darwin" {
		kind = "group"
	}
	if start != "START "+pid+" "+kind+"\n" {
		t.Fatalf("wrong CLI identity or mode %q", start)
	}
	echo := make([]byte, len(payload))
	if _, err := io.ReadFull(job.stdout, echo); err != nil || !bytes.Equal(echo, payload) {
		t.Fatal("binary stdin/stdout changed")
	}
	if mode != "peer" && (readLine(t, job.stdout) != "held\n" || readLine(t, diag) != "adopt\n") {
		t.Fatal("grandchild did not reach ready state")
	}
	return job
}

func (f *fixture) expect(t *testing.T, want string, escaped bool) {
	t.Helper()
	if got := readLine(t, f.reports); got != want {
		t.Fatalf("terminal status got %q want %q", got, want)
	}
	if _, err := f.reports.ReadByte(); err != io.EOF {
		t.Fatal("control descriptor leaked or extra terminal frame")
	}
	if escaped {
		send(t, f.input, []byte{'q'})
		if readLine(t, f.stdout) != "escaped\n" {
			t.Fatal("expected the documented macOS detached-session boundary")
		}
	}
	if _, err := f.stdout.ReadByte(); err != io.EOF {
		t.Fatal("a descendant still holds stdout")
	}
}

// A very short-lived child may have exited before exit monitoring is armed.
// Pre-launch failures must not leak the supplied path to either channel.
func TestNativeLaunch(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"fast", "flags", "launch", "not_found"} {
		t.Run(name, func(t *testing.T) {
			cmd := exec.Command(exe, "supervisor")
			cmd.Dir = t.TempDir()
			cmd.Env = fixtureEnv(cmd.Dir)
			in, control := testPipe(t)
			events, out := testPipe(t)
			cmd.ExtraFiles = []*os.File{in, out}
			var stdout, stderr bytes.Buffer
			cmd.Stdout, cmd.Stderr = &stdout, &stderr
			if name == "flags" {
				cmd.Args = append(cmd.Args, "--delegated=/outside")
			}
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			in.Close()
			out.Close()
			switch name {
			case "fast":
				send(t, control, launchFrame(exe, "fast"))
			case "launch":
				send(t, control, []byte{0, 0, 0, 2, 'x'})
				control.Close()
			case "not_found":
				send(t, control, launchFrame(cmd.Dir+"/private", "private"))
			}
			waitErr := cmd.Wait()
			report, err := io.ReadAll(io.LimitReader(events, 256))
			if err != nil || stdout.Len() != 0 || cmd.ProcessState == nil {
				t.Fatal("invalid startup channels")
			}
			if name != "fast" {
				if waitErr == nil || cmd.ProcessState.ExitCode() != 1 || stderr.Len() != 0 ||
					string(report) != "ERROR "+name+" -1 0\n" {
					t.Fatal("incorrect or unredacted startup failure")
				}
				return
			}
			mode := "subreaper"
			if runtime.GOOS == "darwin" {
				mode = "group"
			}
			pid := strings.TrimSuffix(stderr.String(), "\n")
			if waitErr != nil || pid == "" || string(report) != "START "+pid+" "+mode+"\nEXIT 23 0\n" {
				t.Fatal("lost fast child status or real PID")
			}
		})
	}
}

func TestNativeTree(t *testing.T) {
	for _, tc := range []struct {
		mode, action, want string
	}{
		{"natural", "exit", "EXIT 37 0\n"},
		{"term", "term", "EXIT 42 0\n"},
		{"ignore", "timeout", "EXIT -1 9\n"},
		{"ignore", "eof", "EXIT -1 9\n"},
		{"ignore", "kill-service", "EXIT -1 9\n"},
		{"detached", "force", "EXIT -1 9\n"},
		{"detached", "kill-service-detached", "EXIT -1 9\n"},
		{"chain", "adopt-twice", "EXIT 37 0\n"},
	} {
		if tc.mode == "chain" && runtime.GOOS != "linux" {
			continue
		}
		t.Run(tc.action, func(t *testing.T) {
			peer := startFixture(t, "peer", false)
			job := startFixture(t, tc.mode, strings.HasPrefix(tc.action, "kill-service"))
			start := time.Now()
			switch tc.action {
			case "exit", "adopt-twice":
				send(t, job.input, []byte{'x'})
			case "term":
				send(t, job.control, stopFrame(2000))
			case "timeout":
				send(t, job.control, stopFrame(150))
			case "eof":
				send(t, job.control, stopFrame(30000))
				job.control.Close()
			case "kill-service", "kill-service-detached":
				// This unreaped handle belongs to our purpose-built test service.
				if err := job.cmd.Process.Kill(); err != nil {
					t.Fatal(err)
				}
			case "force":
				send(t, job.control, stopFrame(0))
			}
			job.expect(t, tc.want, runtime.GOOS == "darwin" && tc.mode == "detached")
			if tc.action == "timeout" && time.Since(start) < 145*time.Millisecond {
				t.Fatal("TERM grace was skipped")
			}
			send(t, peer.input, []byte{'p'})
			if ack, err := peer.stdout.ReadByte(); err != nil || ack != 'p' {
				t.Fatal("sibling lost")
			}
			peer.expect(t, "EXIT 0 0\n", false)
		})
	}
}

// Same isolated executable, environment and 4 KiB echo, including startup
// and teardown. Allocations are those of the test driver, not child RSS.
func BenchmarkNativeRoundTrip(b *testing.B) {
	exe, err := os.Executable()
	if err != nil {
		b.Fatal(err)
	}
	dir := b.TempDir()
	env := fixtureEnv(dir)
	data := bytes.Repeat([]byte{0, 1, 2, 255}, 1024)
	for _, role := range []string{"echo", "supervisor"} {
		b.Run(role, func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				cmd := exec.Command(exe, role)
				var out bytes.Buffer
				cmd.Dir, cmd.Env = dir, env
				cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
				cmd.Stdin, cmd.Stdout = bytes.NewReader(data), &out
				if role == "supervisor" {
					runSupervised(b, cmd, exe)
				} else if err := cmd.Run(); err != nil {
					b.Fatal(err)
				}
				if !bytes.Equal(out.Bytes(), data) {
					b.Fatal("echo mismatch")
				}
			}
		})
	}
}

func runSupervised(b *testing.B, cmd *exec.Cmd, exe string) {
	r, w, err := os.Pipe()
	if err != nil {
		b.Fatal(err)
	}
	defer r.Close()
	defer w.Close()
	events, out, err := os.Pipe()
	if err != nil {
		b.Fatal(err)
	}
	defer events.Close()
	defer out.Close()
	cmd.ExtraFiles = []*os.File{r, out}
	if err := cmd.Start(); err != nil {
		b.Fatal(err)
	}
	r.Close()
	out.Close()
	_, err = w.Write(launchFrame(exe, "echo"))
	if waitErr := cmd.Wait(); waitErr != nil || err != nil {
		b.Fatal("supervised echo failed")
	}
	report, err := io.ReadAll(io.LimitReader(events, 256))
	if err != nil || !bytes.HasSuffix(report, []byte("\nEXIT 0 0\n")) {
		b.Fatal("missing clean exit")
	}
}
