package main

import (
	"crypto/rand"
	"fmt"
	"io"
	"os"
	"syscall"
)

type cgroup struct {
	parent, dir, events, killer *os.File
	name                        string
}

const dirFlags = syscall.O_DIRECTORY | syscall.O_RDONLY

// All traversal starts at a fixed mount and stays on cgroup2. The service
// can opt in, but cannot specify a path, a pre-existing leaf or a target PID.
func openAt(parent *os.File, name string, flags int) (*os.File, error) {
	fd, err := syscall.Openat(int(parent.Fd()), name, flags|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	var fs syscall.Statfs_t
	if syscall.Fstatfs(fd, &fs) != nil || fs.Type != 0x63677270 {
		syscall.Close(fd)
		return nil, syscall.EINVAL
	}
	return os.NewFile(uintptr(fd), name), nil
}

func ownedDir(f *os.File) bool {
	var st syscall.Stat_t
	return syscall.Fstat(int(f.Fd()), &st) == nil && privateCgroupDir(os.Geteuid(), st.Uid, st.Mode)
}

func readSmall(f *os.File) (string, error) {
	b, err := io.ReadAll(io.LimitReader(f, 65537))
	if len(b) > 65536 {
		return "", syscall.EOVERFLOW
	}
	return string(b), err
}

func delegatedParent() *os.File {
	file, err := os.Open("/proc/self/cgroup")
	if err != nil {
		return nil
	}
	raw, err := readSmall(file)
	file.Close()
	parts := unifiedPath(raw)
	if err != nil || parts == nil {
		return nil
	}
	const mount = "/sys/fs/cgroup"
	fd, err := syscall.Open(mount, dirFlags|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil
	}
	parent := os.NewFile(uintptr(fd), mount)
	for _, part := range parts {
		next, err := openAt(parent, part, dirFlags)
		parent.Close()
		if err != nil {
			return nil
		}
		parent = next
	}
	if ownedDir(parent) {
		procs, err := openAt(parent, "cgroup.procs", syscall.O_RDONLY)
		if err == nil {
			data, err := readSmall(procs)
			procs.Close()
			if err == nil && currentMember(data, os.Getpid()) {
				return parent
			}
		}
	}
	parent.Close()
	return nil
}

// Pre-open the kill and events files before clone3. Never attach an existing
// process via cgroup.procs. On a denied setup, discard only our own new leaf.
func acquireCgroup() (*cgroup, error) {
	parent := delegatedParent()
	if parent == nil {
		return nil, nil
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		parent.Close()
		return nil, nil
	}
	name := fmt.Sprintf("cosyee-%x", nonce)
	if syscall.Mkdirat(int(parent.Fd()), name, 0700) != nil {
		parent.Close()
		return nil, nil
	}
	dir, err := openAt(parent, name, dirFlags)
	if err != nil {
		// No identity proof for a removal. Surface this incomplete setup.
		parent.Close()
		return nil, err
	}
	cg := &cgroup{parent: parent, dir: dir, name: name}
	if ownedDir(dir) && cg.ready() {
		return cg, nil
	}
	return nil, cg.release()
}

func (c *cgroup) ready() bool {
	kind, err := openAt(c.dir, "cgroup.type", syscall.O_RDONLY)
	if err != nil {
		return false
	}
	data, err := readSmall(kind)
	kind.Close()
	if err != nil || data != "domain\n" {
		return false
	}
	c.killer, err = openAt(c.dir, "cgroup.kill", syscall.O_WRONLY)
	if err != nil {
		return false
	}
	c.events, err = openAt(c.dir, "cgroup.events", syscall.O_RDONLY)
	if err != nil {
		return false
	}
	empty, err := c.empty()
	return err == nil && empty
}

func (c *cgroup) checkedPath() (string, error) {
	path := fmt.Sprintf("/proc/self/fd/%d/%s", c.parent.Fd(), c.name)
	original, err := c.dir.Stat()
	current, check := os.Lstat(path)
	if err != nil || check != nil || !os.SameFile(original, current) || !ownedDir(c.dir) {
		return "", syscall.ESTALE
	}
	return path, nil
}

func (c *cgroup) kill() error {
	if _, err := c.checkedPath(); err != nil {
		return err
	}
	_, err := c.killer.WriteString("1")
	return err
}

func (c *cgroup) empty() (bool, error) {
	if _, err := c.events.Seek(0, io.SeekStart); err != nil {
		return false, err
	}
	data, err := readSmall(c.events)
	if err != nil {
		return false, err
	}
	live, err := populated(data)
	return !live, err
}

func (c *cgroup) release() error {
	if c.events != nil {
		c.events.Close()
	}
	if c.killer != nil {
		c.killer.Close()
	}
	defer c.parent.Close()
	defer c.dir.Close()
	path, err := c.checkedPath()
	if err != nil {
		return err
	}
	return syscall.Rmdir(path)
}
