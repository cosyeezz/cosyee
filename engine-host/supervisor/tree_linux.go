package main

import (
	"bufio"
	"errors"
	"io"
	"os"
	"strconv"
	"syscall"
)

const (
	waitFlags         = syscall.WNOHANG | syscall.WALL
	setChildSubreaper = 36 // PR_SET_CHILD_SUBREAPER
)

func (m *monitor) prepare(attr *syscall.SysProcAttr, delegated bool) (string, string) {
	// A namespace init may adopt unrelated orphans. We require a fresh
	// process with no other children and a readable per-thread children list.
	var fs syscall.Statfs_t
	if os.Getpid() <= 1 || syscall.Statfs("/proc/self/task", &fs) != nil || fs.Type != 0x9fa0 {
		return "", "proc"
	}
	f, err := os.Open("/proc/self/task/" + strconv.Itoa(os.Getpid()) + "/children")
	if err != nil {
		return "", "proc"
	}
	var buf [1]byte
	n, err := f.Read(buf[:])
	f.Close()
	if n != 0 || err != io.EOF {
		return "", "proc"
	}
	if _, _, errno := syscall.Syscall6(syscall.SYS_PRCTL, setChildSubreaper, 1, 0, 0, 0, 0); errno != 0 {
		return "", "subreaper"
	}
	if !canDelegate(delegated, os.Getuid(), os.Geteuid()) {
		if delegated {
			return "fallback", ""
		}
		return "subreaper", ""
	}
	cg, err := acquireCgroup()
	if err != nil {
		return "", "cgroup_release"
	}
	if cg == nil {
		return "fallback", ""
	}
	m.scope = cg
	attr.UseCgroupFD = true
	attr.CgroupFD = int(cg.dir.Fd())
	return "cgroup", ""
}

// SIGCHLD wakes the sole waiter, including for newly adopted zombies.
func watchExit(int) <-chan error { return nil }

func (m *monitor) sweep() error {
	tasks, err := os.Open("/proc/self/task")
	if err != nil {
		return err
	}
	defer tasks.Close()
	tids, err := tasks.Readdirnames(128)
	if err != nil && err != io.EOF {
		return err
	}
	// A Go thread may have forked the leader or inherited an orphan. Lists
	// can omit exiting tasks, so only ECHILD can complete the cleanup.
	var first error
	for _, tid := range tids {
		if err := m.sweepTask(tid); first == nil && err != nil && !errors.Is(err, os.ErrNotExist) {
			first = err
		}
	}
	return first
}

func (m *monitor) sweepTask(tid string) error {
	f, err := os.Open("/proc/self/task/" + tid + "/children")
	if err != nil {
		return err
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	scanner.Split(bufio.ScanWords)
	var first error
	for i := 0; i < 256 && scanner.Scan(); i++ {
		pid, err := strconv.Atoi(scanner.Text())
		if err != nil {
			return err
		}
		if err := killAdopted(pid, os.Getpid(), m.pid, waitChild, killChild); first == nil && err != nil {
			first = err
		}
	}
	if first != nil {
		return first
	}
	return scanner.Err()
}

// WNOHANG returns zero only for a waitable child still running. All waits
// and signals are serialized here. A death between this check and kill
// leaves an unreaped zombie, so its PID cannot be assigned to another job.
func waitChild(pid int) (int, error) {
	var status syscall.WaitStatus
	n, err := syscall.Wait4(pid, &status, waitFlags, nil)
	if err == syscall.ECHILD || err == syscall.EINTR {
		return -1, nil
	}
	return n, err
}

func killChild(pid int) error {
	err := syscall.Kill(pid, syscall.SIGKILL)
	if err == syscall.ESRCH {
		return nil
	}
	return err
}
