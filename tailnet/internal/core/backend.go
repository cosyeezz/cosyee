package core

import (
	"context"
	"fmt"
	"io"
	"net"
	"os"

	"tailscale.com/client/local"
	"tailscale.com/client/tailscale/apitype"
	_ "tailscale.com/feature/taildrop" // Taildrop：收件暂存在 tsnet 的 Dir/files 下
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
)

// IPNWatcher abstracts *local.IPNBusWatcher for unit testing.
type IPNWatcher interface {
	Next() (ipn.Notify, error)
	Close() error
}

// Backend abstracts tsnet.Server + local.Client for unit testing.
type Backend interface {
	Start() error
	Close() error
	Dial(ctx context.Context, network, address string) (net.Conn, error)
	Status(ctx context.Context) (*ipnstate.Status, error)
	StatusWithPeers(ctx context.Context) (*ipnstate.Status, error)
	StartLoginInteractive(ctx context.Context) error
	Logout(ctx context.Context) error
	WatchIPNBus(ctx context.Context, mask ipn.NotifyWatchOpt) (IPNWatcher, error)

	// Taildrop
	FileTargets(ctx context.Context) ([]apitype.FileTarget, error)
	PushFile(ctx context.Context, target tailcfg.StableNodeID, size int64, name string, r io.Reader) error
	WaitingFiles(ctx context.Context) ([]apitype.WaitingFile, error)
	GetWaitingFile(ctx context.Context, name string) (io.ReadCloser, int64, error)
	DeleteWaitingFile(ctx context.Context, name string) error
}

type tsnetBackend struct {
	srv *tsnet.Server
	lc  *local.Client
}

func newTSNetBackend(stateDir, hostname string, logf func(string, ...any)) Backend {
	// Disable uploading logs to Tailscale logtail servers.
	_ = os.Setenv("TS_NO_LOGS_NO_SUPPORT", "true")

	srv := &tsnet.Server{
		Dir:      stateDir,
		Hostname: hostname,
		Logf:     logf,
		UserLogf: logf,
	}
	return &tsnetBackend{srv: srv}
}

func (b *tsnetBackend) Start() error {
	if err := b.srv.Start(); err != nil {
		return err
	}
	lc, err := b.srv.LocalClient()
	if err != nil {
		_ = b.srv.Close()
		return fmt.Errorf("local client: %w", err)
	}
	b.lc = lc
	return nil
}

func (b *tsnetBackend) Close() error {
	return b.srv.Close()
}

func (b *tsnetBackend) Dial(ctx context.Context, network, address string) (net.Conn, error) {
	return b.srv.Dial(ctx, network, address)
}

func (b *tsnetBackend) Status(ctx context.Context) (*ipnstate.Status, error) {
	if b.lc == nil {
		return nil, fmt.Errorf("backend not started")
	}
	return b.lc.StatusWithoutPeers(ctx)
}

func (b *tsnetBackend) StatusWithPeers(ctx context.Context) (*ipnstate.Status, error) {
	if b.lc == nil {
		return nil, fmt.Errorf("backend not started")
	}
	return b.lc.Status(ctx)
}

func (b *tsnetBackend) StartLoginInteractive(ctx context.Context) error {
	if b.lc == nil {
		return fmt.Errorf("backend not started")
	}
	return b.lc.StartLoginInteractive(ctx)
}

func (b *tsnetBackend) Logout(ctx context.Context) error {
	if b.lc == nil {
		return fmt.Errorf("backend not started")
	}
	return b.lc.Logout(ctx)
}

func (b *tsnetBackend) WatchIPNBus(ctx context.Context, mask ipn.NotifyWatchOpt) (IPNWatcher, error) {
	if b.lc == nil {
		return nil, fmt.Errorf("backend not started")
	}
	return b.lc.WatchIPNBus(ctx, mask)
}

func (b *tsnetBackend) FileTargets(ctx context.Context) ([]apitype.FileTarget, error) {
	if b.lc == nil {
		return nil, fmt.Errorf("backend not started")
	}
	return b.lc.FileTargets(ctx)
}

func (b *tsnetBackend) PushFile(ctx context.Context, target tailcfg.StableNodeID, size int64, name string, r io.Reader) error {
	if b.lc == nil {
		return fmt.Errorf("backend not started")
	}
	return b.lc.PushFile(ctx, target, size, name, r)
}

func (b *tsnetBackend) WaitingFiles(ctx context.Context) ([]apitype.WaitingFile, error) {
	if b.lc == nil {
		return nil, fmt.Errorf("backend not started")
	}
	return b.lc.WaitingFiles(ctx)
}

func (b *tsnetBackend) GetWaitingFile(ctx context.Context, name string) (io.ReadCloser, int64, error) {
	if b.lc == nil {
		return nil, 0, fmt.Errorf("backend not started")
	}
	return b.lc.GetWaitingFile(ctx, name)
}

func (b *tsnetBackend) DeleteWaitingFile(ctx context.Context, name string) error {
	if b.lc == nil {
		return fmt.Errorf("backend not started")
	}
	return b.lc.DeleteWaitingFile(ctx, name)
}

// InjectNetworkEvent triggers tsnet's underlying netmon.Monitor to re-evaluate network state.
func (b *tsnetBackend) InjectNetworkEvent() {
	if b.srv == nil {
		return
	}
	sys := b.srv.Sys()
	if sys == nil {
		return
	}
	if mon, ok := sys.NetMon.GetOK(); ok && mon != nil {
		mon.InjectEvent()
	}
}
