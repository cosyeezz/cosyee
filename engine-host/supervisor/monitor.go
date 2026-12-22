package main

import (
	"errors"
	"io/fs"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const cleanupLimit = 3 * time.Second

type scope interface {
	kill() error
	empty() (bool, error)
	release() error
}

type monitor struct {
	pid      int // Cleared by the only waiter before a reaped PID can be reused.
	code     int
	signal   int
	group    func(int, bool) error
	scope    scope
	hard     bool
	deadline time.Time
	problem  string
}

func (m *monitor) fail(reason string) {
	if m.problem == "" {
		m.problem = reason
	}
}

// Called only after StartProcess failed. Even an unsupported clone3 must
// not trigger a retry until the private leaf has been safely released.
func (m *monitor) recoverStart(err error) (retry bool, problem string) {
	if m.scope != nil {
		if m.scope.release() != nil {
			return false, "cgroup_release"
		}
		m.scope = nil
		if errors.Is(err, syscall.ENOSYS) || errors.Is(err, syscall.EPERM) ||
			errors.Is(err, syscall.EACCES) || errors.Is(err, syscall.EINVAL) ||
			errors.Is(err, syscall.EBUSY) || errors.Is(err, syscall.EOPNOTSUPP) {
			return true, ""
		}
	}
	return false, execProblem(err)
}

func (m *monitor) exited(pid, code, signal int) {
	if pid == m.pid && pid > 1 {
		m.pid = 0
		m.code, m.signal = code, signal
	}
}

func (m *monitor) stop(now time.Time, request stop) {
	m.fail(request.problem)
	if m.hard {
		return
	}
	if request.grace > 0 && request.problem == "" && m.pid > 1 {
		if !m.deadline.IsZero() {
			return
		}
		if m.group(m.pid, false) == nil {
			m.deadline = now.Add(request.grace)
			return
		}
		m.fail("term")
	}
	m.hard = true
	m.deadline = now.Add(cleanupLimit)
	if m.scope != nil && m.scope.kill() != nil {
		m.fail("cgroup_kill")
	}
	if m.pid > 1 && m.group(m.pid, true) != nil {
		m.fail("kill")
	}
}

// Deadline expiry ends the attempt, never the proof of a successful cleanup.
func (m *monitor) finished(now time.Time, noChildren bool) bool {
	if !m.hard {
		if m.pid > 1 && (m.deadline.IsZero() || now.Before(m.deadline)) {
			return false
		}
		m.stop(now, stop{})
	}
	empty := noChildren && m.pid == 0
	if empty && m.scope != nil {
		var err error
		empty, err = m.scope.empty()
		if err != nil {
			m.fail("cgroup_events")
			empty = false
		}
	}
	if !empty && now.Before(m.deadline) {
		return false
	}
	if !empty {
		if m.problem == "" {
			m.problem = "timeout"
		} else {
			m.problem += "_timeout"
		}
	}
	if m.scope != nil && m.scope.release() != nil {
		m.fail("cgroup_release")
	}
	return true
}

// Candidate IDs come only from this supervisor's tasks. A kernel wait check,
// not the potentially stale procfs listing, authorizes each individual signal.
func killAdopted(pid, self, leader int, wait func(int) (int, error), send func(int) error) error {
	if pid <= 1 || pid > 0x7fffffff || pid == self || pid == leader {
		return nil
	}
	n, err := wait(pid)
	if err != nil || n != 0 {
		return err
	}
	return send(pid)
}

func canDelegate(requested bool, uid, effective int) bool {
	return requested && uid > 0 && uid == effective
}

func privateCgroupDir(uid int, owner, mode uint32) bool {
	return uid > 0 && owner == uint32(uid) && mode&0022 == 0
}

func currentMember(procs string, self int) bool {
	if self <= 1 {
		return false
	}
	line := strconv.Itoa(self) + "\n"
	return strings.HasPrefix(procs, line) || strings.Contains(procs, "\n"+line)
}

func unifiedPath(raw string) []string {
	path, ok := strings.CutPrefix(strings.TrimSuffix(raw, "\n"), "0::/")
	if !ok || path == "." || !fs.ValidPath(path) || strings.ContainsAny(path, "\r\n\x00") ||
		strings.Count(path, "/") >= 64 {
		return nil
	}
	return strings.Split(path, "/")
}

func populated(events string) (bool, error) {
	found, live := false, false
	for _, line := range strings.Split(events, "\n") {
		key, value, _ := strings.Cut(line, " ")
		if key != "populated" {
			continue
		}
		if found || (value != "0" && value != "1") {
			return false, errors.New("invalid populated")
		}
		found, live = true, value == "1"
	}
	if !found {
		return false, errors.New("missing populated")
	}
	return live, nil
}
