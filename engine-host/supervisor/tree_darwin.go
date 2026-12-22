package main

import "syscall"

const waitFlags = syscall.WNOHANG

func (m *monitor) prepare(*syscall.SysProcAttr, bool) (string, string) {
	return "group", ""
}

// Observe without reaping. The session leader's PID stays reserved until
// after the last group signal, even if it exited before registration.
func watchExit(pid int) <-chan error {
	result := make(chan error, 1)
	kq, err := syscall.Kqueue()
	if err != nil {
		result <- err
		return result
	}
	change := []syscall.Kevent_t{{
		Ident: uint64(pid), Filter: syscall.EVFILT_PROC,
		Flags: syscall.EV_ADD | syscall.EV_ONESHOT, Fflags: syscall.NOTE_EXIT,
	}}
	if _, err := syscall.Kevent(kq, change, nil, nil); err != nil {
		syscall.Close(kq)
		if err == syscall.ESRCH {
			err = nil
		}
		result <- err
		return result
	}
	go func() {
		defer syscall.Close(kq)
		var event [1]syscall.Kevent_t
		for {
			n, err := syscall.Kevent(kq, nil, event[:], nil)
			if err == syscall.EINTR {
				continue
			}
			if err == nil && (n != 1 || event[0].Fflags&syscall.NOTE_EXIT == 0) {
				err = syscall.EIO
			}
			result <- err
			return
		}
	}()
	return result
}

// macOS has no child subreaper. Detached descendants are outside this scope.
func (m *monitor) sweep() error { return nil }
