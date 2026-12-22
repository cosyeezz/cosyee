//go:build linux || darwin

package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"syscall"
	"time"
)

// The two small reports fit in a fresh pipe. A broken or full channel must
// never block the only process able to finish cleanup.
type output struct{}

func (output) Write(p []byte) (int, error) {
	n, err := syscall.Write(4, p)
	if err != nil {
		return 0, err
	}
	if n != len(p) {
		return n, io.ErrShortWrite
	}
	return n, nil
}

func pipe(f *os.File) bool {
	info, err := f.Stat()
	return err == nil && info.Mode()&(os.ModeNamedPipe|os.ModeSocket) != 0
}

func main() {
	in, out := os.NewFile(3, "commands"), os.NewFile(4, "events")
	if !pipe(in) || !pipe(out) || syscall.SetNonblock(4, true) != nil {
		os.Exit(1)
	}
	syscall.CloseOnExec(3)
	syscall.CloseOnExec(4)
	code := run(in, output{}, os.Args[1:])
	runtime.KeepAlive(out)
	os.Exit(code)
}

func run(in io.Reader, out io.Writer, flags []string) int {
	failure := func(reason string) int {
		fmt.Fprintf(out, "ERROR %s -1 0\n", reason)
		return 1
	}
	delegated, valid := parseFlags(flags, runtime.GOOS == "linux")
	if !valid {
		return failure("flags")
	}
	// Register before launch, including for children which exit during exec.
	children := make(chan os.Signal, 1)
	shutdown := make(chan os.Signal, 1)
	signal.Notify(children, syscall.SIGCHLD)
	signal.Notify(shutdown, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP, syscall.SIGQUIT)

	launch := make(chan []string, 1)
	go func() { launch <- readLaunch(in) }()
	var argv []string
	select {
	case argv = <-launch:
		if argv == nil {
			return failure("launch")
		}
	case <-shutdown:
		return failure("cancel")
	case <-time.After(5 * time.Second):
		return failure("launch_timeout")
	}
	path, err := exec.LookPath(argv[0])
	if err != nil {
		return failure(execProblem(err))
	}
	attr := &os.ProcAttr{
		Files: []*os.File{os.Stdin, os.Stdout, os.Stderr},
		Sys:   &syscall.SysProcAttr{Setsid: true},
	}
	m := &monitor{code: -1, group: signalGroup}
	mode, reason := m.prepare(attr.Sys, delegated)
	if reason != "" {
		return failure(reason)
	}
	process, err := os.StartProcess(path, argv, attr)
	if err != nil {
		retry, problem := m.recoverStart(err)
		if !retry {
			return failure(problem)
		}
		mode = "fallback"
		attr.Sys = &syscall.SysProcAttr{Setsid: true}
		process, err = os.StartProcess(path, argv, attr)
		if err != nil {
			return failure(execProblem(err))
		}
	}
	// Wait4 below is the sole waiter. No copying goroutine or pipe EOF is
	// involved in observing the real CLI exit.
	defer process.Release()
	m.pid = process.Pid
	os.Stdin.Close()
	os.Stdout.Close()
	os.Stderr.Close()
	watch := watchExit(m.pid)
	requests := make(chan stop, 2)
	go readStops(in, requests)
	if _, err := fmt.Fprintf(out, "START %d %s\n", m.pid, mode); err != nil {
		m.stop(time.Now(), stop{problem: "channel"})
	}
	for {
		var empty, more bool
		// On macOS the exit notification must precede the final group signal
		// and wait. Linux can also collect already-adopted children while idle.
		if runtime.GOOS == "linux" || m.hard {
			empty, more = m.reap()
		}
		if m.finished(time.Now(), empty) {
			return m.report(out)
		}
		if m.hard && !empty && m.sweep() != nil {
			m.fail("adoption")
		}
		var wake <-chan time.Time
		switch {
		case more:
			wake = time.After(time.Millisecond)
		case m.hard:
			wake = time.After(min(10*time.Millisecond, time.Until(m.deadline)))
		case !m.deadline.IsZero():
			wake = time.After(time.Until(m.deadline))
		}
		select {
		case r := <-requests:
			m.stop(time.Now(), r)
		case <-shutdown:
			m.stop(time.Now(), stop{grace: time.Second})
		case err := <-watch:
			if err != nil {
				m.fail("watch")
			}
			m.stop(time.Now(), stop{})
		case <-children:
		case <-wake:
		}
	}
}

func signalGroup(pid int, hard bool) error {
	if pid <= 1 || pid > 0x7fffffff {
		return syscall.EINVAL
	}
	sig := syscall.SIGTERM
	if hard {
		sig = syscall.SIGKILL
	}
	err := syscall.Kill(-pid, sig)
	if err == syscall.ESRCH {
		return nil
	}
	return err
}

// Bound each pass so a stream of dying children cannot starve stop or timeout.
func (m *monitor) reap() (empty, more bool) {
	for i := 0; i < 256; i++ {
		var status syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &status, waitFlags, nil)
		switch {
		case err == syscall.EINTR:
			continue
		case err == syscall.ECHILD:
			if m.pid != 0 {
				m.pid = 0
				m.fail("wait")
			}
			return true, false
		case err != nil:
			m.stop(time.Now(), stop{problem: "wait"})
			return false, false
		case pid == 0:
			return false, false
		case status.Exited():
			m.exited(pid, status.ExitStatus(), 0)
		case status.Signaled():
			m.exited(pid, -1, int(status.Signal()))
		}
	}
	return false, true
}
