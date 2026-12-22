package main

import (
	"errors"
	"os"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"
)

var denied = errors.New("private error details")

type fakeScope struct {
	kills, reads, releases       int
	clear                        bool
	killErr, readErr, releaseErr error
}

func (s *fakeScope) kill() error {
	s.kills++
	return s.killErr
}

func (s *fakeScope) empty() (bool, error) {
	s.reads++
	return s.clear, s.readErr
}

func (s *fakeScope) release() error {
	s.releases++
	return s.releaseErr
}

func fakeJob(t *testing.T) (*monitor, *[]bool) {
	t.Helper()
	var calls []bool
	return &monitor{pid: 55, code: -1, group: func(pid int, hard bool) error {
		if pid != 55 {
			t.Fatal("wrong process group")
		}
		calls = append(calls, hard)
		return nil
	}}, &calls
}

func checkReport(t *testing.T, m *monitor, code int, want string) {
	t.Helper()
	var out strings.Builder
	if m.report(&out) != code || out.String() != want {
		t.Fatalf("bad terminal frame %q want %q", out.String(), want)
	}
}

func TestStartRecovery(t *testing.T) {
	for _, cause := range []error{syscall.ENOSYS, syscall.EPERM, syscall.EACCES, syscall.EINVAL, syscall.EBUSY, syscall.EOPNOTSUPP} {
		m, _ := fakeJob(t)
		s := &fakeScope{}
		m.scope = s
		err := &os.PathError{Path: "private", Err: cause}
		if retry, reason := m.recoverStart(err); !retry || reason != "" || m.scope != nil || s.releases != 1 {
			t.Fatalf("unavailable clone3 must release before fallback for %v", cause)
		}
		if retry, _ := m.recoverStart(err); retry || s.releases != 1 {
			t.Fatal("retried an unscoped launch")
		}
	}
	m, _ := fakeJob(t)
	s := &fakeScope{releaseErr: denied}
	m.scope = s
	if retry, reason := m.recoverStart(syscall.EPERM); retry || reason != "cgroup_release" || s.releases != 1 {
		t.Fatal("retried after unconfirmed rollback")
	}
	s = &fakeScope{}
	m.scope = s
	if retry, reason := m.recoverStart(os.ErrNotExist); retry || reason != "not_found" || s.releases != 1 || m.scope != nil {
		t.Fatal("unrelated exec error lost or retried")
	}
}

func TestNaturalExit(t *testing.T) {
	m, calls := fakeJob(t)
	now := time.Unix(100, 0)
	m.exited(56, 100, 0)
	if m.finished(now, false) || m.hard || !m.deadline.IsZero() {
		t.Fatal("adopted child triggered shutdown")
	}
	m.exited(55, 37, 0)
	if m.finished(now, false) || !m.hard {
		t.Fatal("natural exit skipped descendant cleanup")
	}
	m.stop(now, stop{grace: time.Second})
	m.exited(55, -1, 9)
	m.exited(0, 88, 0)
	if !m.finished(now, true) || len(*calls) != 0 {
		t.Fatal("signalled a reaped leader or failed to finish")
	}
	checkReport(t, m, 0, "EXIT 37 0\n")
}

func TestGrace(t *testing.T) {
	m, calls := fakeJob(t)
	now := time.Unix(100, 0)
	m.stop(now, stop{grace: time.Second})
	m.stop(now, stop{grace: 2 * time.Second})
	if m.finished(now.Add(time.Second-time.Nanosecond), false) || m.hard ||
		!reflect.DeepEqual(*calls, []bool{false}) {
		t.Fatal("grace ended early or TERM repeated")
	}
	if m.finished(now.Add(time.Second), false) || !m.hard || !reflect.DeepEqual(*calls, []bool{false, true}) {
		t.Fatal("grace deadline did not force the process group")
	}
	m.stop(now, stop{})
	m.exited(55, -1, 9)
	if !m.finished(now.Add(time.Second), true) || len(*calls) != 2 {
		t.Fatal("hard stop repeated or exit lost")
	}
	checkReport(t, m, 0, "EXIT -1 9\n")
}

func TestGraceEndsOnExit(t *testing.T) {
	m, calls := fakeJob(t)
	now := time.Unix(100, 0)
	m.stop(now, stop{grace: time.Second})
	m.exited(55, 0, 0)
	if !m.finished(now, true) || !reflect.DeepEqual(*calls, []bool{false}) {
		t.Fatal("grace blocked exit or targeted a retired group")
	}
	checkReport(t, m, 0, "EXIT 0 0\n")
}

func TestEOF(t *testing.T) {
	m, calls := fakeJob(t)
	now := time.Unix(100, 0)
	m.stop(now, stop{grace: 30 * time.Second})
	m.stop(now, stop{})
	if !m.hard || !reflect.DeepEqual(*calls, []bool{false, true}) {
		t.Fatal("owner EOF did not bypass pending grace")
	}
	if m.finished(now, true) || m.finished(now.Add(3*time.Second-time.Nanosecond), false) {
		t.Fatal("reported exit without leader status")
	}
	if !m.finished(now.Add(3*time.Second), false) {
		t.Fatal("cleanup has no hard deadline")
	}
	checkReport(t, m, 1, "ERROR timeout -1 0\n")
}

func TestScope(t *testing.T) {
	m, calls := fakeJob(t)
	s := &fakeScope{}
	m.scope = s
	now := time.Unix(100, 0)
	m.stop(now, stop{})
	m.stop(now, stop{})
	if s.kills != 1 || !reflect.DeepEqual(*calls, []bool{true}) {
		t.Fatal("force must kill the private scope and group exactly once")
	}
	m.exited(55, 8, 0)
	if m.finished(now, true) || s.reads != 1 || s.releases != 0 {
		t.Fatal("populated scope reported clean")
	}
	s.clear = true
	if m.finished(now, false) || s.releases != 0 {
		t.Fatal("empty scope hid a live adopted child")
	}
	if !m.finished(now, true) || s.releases != 1 {
		t.Fatal("empty scope not released")
	}
	checkReport(t, m, 0, "EXIT 8 0\n")
}

func TestCleanupErrors(t *testing.T) {
	for _, tc := range []struct {
		fail string
		cg   fakeScope
	}{
		{"cgroup_kill", fakeScope{killErr: denied, clear: true}},
		{"cgroup_events_timeout", fakeScope{readErr: denied, clear: true}},
		{"cgroup_release", fakeScope{releaseErr: denied, clear: true}},
		{"timeout", fakeScope{}},
	} {
		t.Run(tc.fail, func(t *testing.T) {
			m, _ := fakeJob(t)
			m.scope = &tc.cg
			now := time.Unix(100, 0)
			m.exited(55, 42, 0)
			done := m.finished(now, true)
			if tc.cg.kills != 1 {
				t.Fatal("natural exit skipped cgroup kill")
			}
			if done != (tc.cg.clear && tc.cg.readErr == nil) {
				t.Fatal("incorrect completion on scope error")
			}
			if !done && !m.finished(now.Add(3*time.Second), true) {
				t.Fatal("scope failure blocked cleanup")
			}
			checkReport(t, m, 1, "ERROR "+tc.fail+" 42 0\n")
		})
	}
}

func TestSignalError(t *testing.T) {
	m, _ := fakeJob(t)
	var attempts int
	m.group = func(int, bool) error { attempts++; return denied }
	now := time.Unix(100, 0)
	m.stop(now, stop{grace: time.Second})
	if !m.hard || attempts != 2 {
		t.Fatal("TERM failure must escalate")
	}
	m.exited(55, -1, 15)
	if !m.finished(now, true) {
		t.Fatal("signal error prevented reaping")
	}
	checkReport(t, m, 1, "ERROR term -1 15\n")
}

func TestHardFailure(t *testing.T) {
	m, _ := fakeJob(t)
	m.group = func(int, bool) error { return denied }
	now := time.Unix(100, 0)
	m.stop(now, stop{})
	if !m.finished(now.Add(3*time.Second), false) {
		t.Fatal("KILL failure blocked deadline")
	}
	checkReport(t, m, 1, "ERROR kill_timeout -1 0\n")
}

func TestAdoption(t *testing.T) {
	for _, id := range []int{-1, 0, 1, 20, 21, 22, 23, 24, 25, 1 << 31} {
		var calls []int
		err := killAdopted(id, 20, 21, func(pid int) (int, error) {
			calls = append(calls, pid)
			switch pid {
			case 22:
				return -1, nil // not our child
			case 23:
				return 0, denied
			case 25:
				return pid, nil // already reaped
			}
			return 0, nil
		}, func(pid int) error {
			calls = append(calls, -pid)
			return nil
		})
		if (err != nil) != (id == 23) {
			t.Fatal("lost identity-check failure")
		}
		var want []int
		switch id {
		case 22, 23, 25:
			want = []int{id}
		case 24:
			want = []int{24, -24}
		}
		if !reflect.DeepEqual(calls, want) {
			t.Fatalf("unsafe adoption for %d got %v", id, calls)
		}
	}
	if err := killAdopted(24, 20, 21, func(int) (int, error) {
		return 0, nil
	}, func(int) error { return denied }); err != denied {
		t.Fatal("lost adopted-child signal failure")
	}
}

func TestCgroupOwnership(t *testing.T) {
	if !privateCgroupDir(10, 10, 0755) || privateCgroupDir(10, 20, 0700) ||
		privateCgroupDir(0, 0, 0700) || privateCgroupDir(10, 10, 0720) || privateCgroupDir(10, 10, 0702) {
		t.Fatal("untrusted cgroup directory permissions")
	}
	if !currentMember("12\n", 12) || !currentMember("5\n12\n9\n", 12) ||
		currentMember("1\n", 1) || currentMember("112\n120\n", 12) || currentMember("12", 12) {
		t.Fatal("cgroup membership must match a complete PID line")
	}
}

func TestCgroupInput(t *testing.T) {
	if canDelegate(false, 10, 10) || canDelegate(true, 0, 0) || canDelegate(true, 10, 20) ||
		!canDelegate(true, 10, 10) {
		t.Fatal("delegation must be explicit and unprivileged")
	}
	for _, raw := range []string{"", "0::/", "0::/.", "0::/../a", "0::/a/./b", "0::/a//b",
		"1::/a", "0::/a\n1:x:/b\n", "0::/a\x00b", "0::/a\r", "0::/" + strings.Repeat("a/", 64) + "b"} {
		if unifiedPath(raw) != nil {
			t.Fatalf("accepted ambiguous cgroup %q", raw)
		}
	}
	if !reflect.DeepEqual(unifiedPath("0::/a/b\n"), []string{"a", "b"}) {
		t.Fatal("valid unified hierarchy refused")
	}
	for _, raw := range []string{"", "frozen 0", "populated", "populated -1", "populated 0\npopulated 1", "populated 0 1"} {
		if _, err := populated(raw); err == nil {
			t.Fatal("malformed cgroup.events accepted")
		}
	}
	for _, value := range []string{"0", "1"} {
		live, err := populated("frozen 0\npopulated " + value + "\n")
		if err != nil || live != (value == "1") {
			t.Fatal("incorrect cgroup population")
		}
	}
}
